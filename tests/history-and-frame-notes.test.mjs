import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  addAnnotation, annotationsFramesDir, deleteAnnotation, listAnnotations, resolveAnnotationFrameFile, saveAnnotationFrame,
} from "../packages/core/annotations.mjs";
import { importBundle } from "../packages/core/bundles.mjs";
import { getProjectHistory, listProjectActivity, recordProjectActivity, restoreHistoryItem } from "../packages/core/history.mjs";
import { createProject, projectDataDir } from "../packages/core/projects.mjs";
import { createRecording, getRecording, unarchiveRecording, updateRecording } from "../packages/core/recordings.mjs";
import { listReels, unarchiveReel, upsertReel } from "../packages/core/reels.mjs";
import { settleProject } from "../packages/core/settle.mjs";
import { listTexts, unarchiveText, upsertText } from "../packages/core/texts.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

const png = Buffer.from("89504e470d0a1a0a", "hex");
const jpeg = Buffer.from("ffd8ffe00010", "hex");
const url = (bytes, type = "png") => `data:image/${type};base64,${bytes.toString("base64")}`;
const max = 4 * 1024 * 1024;

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-history-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data");
  createProject({ id: "demo", repoPath: tmp, dataDir: ".studio" }, root);
  const data = projectDataDir("demo", root);
  function cli(...args) {
    return execFileSync(process.execPath, ["bin/studio.mjs", ...args], {
      encoding: "utf8", env: { ...process.env, STUDIO_DATA_DIR: root },
    });
  }
  return { tmp, root, data, cli };
}

async function serve(t, root, create = createStudioServer) {
  const { server } = create({ projectsDir: root, config: { port: 0, pollIntervalMs: 60000 } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function api(route, body, method = body ? "POST" : "GET", expected = 200, headers = {}) {
    const res = await fetch(base + "/api/projects/demo" + route, {
      method, headers: { Origin: base, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, expected, route + " " + (result.error || ""));
    return result;
  }
  return { base, api };
}

test("frames preserve bounded stroke summaries and survive edits, replacement and deletion", t => {
  const { root, data, cli } = fixture(t);
  const dir = annotationsFramesDir("demo", root);
  assert.equal(dir, path.join(data, "annotations-frames"));
  const stroke = { tool: "pen", color: "#eee", pointsCount: 7, bbox: { x: 10, y: 20, w: 40, h: 30 } };
  const note = addAnnotation("demo", {
    id: "note", timeSec: 65.82, text: "   ", frameDataUrl: url(png),
    frameStrokes: Array(70).fill({ ...stroke, points: [1, 2], extra: "drop" }),
  }, root);
  assert.equal(note.text, "Frame anotado @01:05");
  assert.equal(note.frameFile, "note.png");
  assert.deepEqual(note.frameStrokes, Array(64).fill(stroke));
  const file = resolveAnnotationFrameFile("demo", note.frameFile, root);
  assert.deepEqual(fs.readFileSync(file), png);
  assert.equal(fs.readFileSync(path.join(data, "annotations.jsonl"), "utf8").includes("base64"), false);
  const edited = addAnnotation("demo", { id: "note", text: "Edit" }, root);
  assert.deepEqual(edited.frameStrokes, note.frameStrokes);
  assert.equal(edited.frameFile, note.frameFile);
  const replacement = addAnnotation("demo", { id: "note", frameDataUrl: url(jpeg, "jpeg") }, root);
  assert.equal(replacement.frameFile, "note.jpg");
  assert.equal(replacement.frameStrokes, null);
  assert.deepEqual(fs.readdirSync(dir), ["note.jpg"]);
  const feedback = () => JSON.parse(cli("feedback", "demo", "--json")).openAnnotations[0];
  assert.equal(feedback().frameImagePath, path.join(dir, "note.jpg"));
  fs.unlinkSync(path.join(dir, "note.jpg"));
  assert.equal(feedback().frameImagePath, null);
  assert.equal(saveAnnotationFrame("demo", "note", jpeg, root), "note.jpg");
  deleteAnnotation("demo", "note", root);
  assert.deepEqual(fs.readdirSync(dir), ["note.jpg"], "Undo retains the image");
  assert.equal(addAnnotation("demo", { frameDataUrl: url(png) }, root).text, "Frame anotado");
  const plain = addAnnotation("demo", { text: "plain" }, root);
  assert.equal(plain.frameFile, null);
  assert.equal(plain.frameStrokes, null);
  assert.throws(() => addAnnotation("demo", { text: " " }, root), /Annotation text is required/);
});

test("invalid frame uploads never write notes, follow symlinks or escape the frame directory", t => {
  const { root, data, tmp } = fixture(t);
  const dir = annotationsFramesDir("demo", root);
  const save = value => saveAnnotationFrame("demo", "test", value, root);
  for (const value of [url(Buffer.from("png")), url(jpeg), url(png, "gif"), url(png) + "!", "bad", {}, Buffer.alloc(max + 1)]) {
    assert.throws(() => save(value), { statusCode: 400 });
  }
  for (const id of ["../test", "a/b", "a\\b", "."]) {
    assert.throws(() => saveAnnotationFrame("demo", id, png, root), { statusCode: 400 });
    assert.equal(resolveAnnotationFrameFile("demo", id + ".png", root), null);
  }
  const outside = path.join(tmp, "test.png");
  fs.writeFileSync(outside, "keep");
  fs.symlinkSync(tmp, dir);
  assert.throws(() => save(png), { statusCode: 400 });
  assert.equal(resolveAnnotationFrameFile("demo", "test.png", root), null);
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  fs.symlinkSync(outside, path.join(dir, "test.png"));
  assert.throws(() => addAnnotation("demo", { id: "test", frameDataUrl: url(png) }, root), { statusCode: 400 });
  assert.equal(resolveAnnotationFrameFile("demo", "test.png", root), null);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(data, "annotations.jsonl")), false);
});

test("frame HTTP accepts 4 MiB, serves GET/HEAD/ranges and returns JSON errors without mutating a note", async t => {
  const { root } = fixture(t);
  const { base, api } = await serve(t, root);
  const bytes = Buffer.alloc(max);
  png.copy(bytes);
  const { annotation, state } = await api("/annotations", { frameDataUrl: url(bytes), timeSec: 0 }, "POST", 201);
  assert.equal(annotation.text, "Frame anotado @00:00");
  assert.deepEqual(state.projects[0].annotations, [annotation]);
  for (const frameDataUrl of [url(Buffer.concat([bytes, Buffer.of(1)])), url(Buffer.from("invalid")), 123]) {
    const result = await api("/annotations", { id: annotation.id, text: "replace", frameDataUrl }, "POST", 400);
    assert.match(result.error, /frame|4 MiB/i);
  }
  assert.deepEqual(listAnnotations("demo", {}, root), [annotation]);
  const media = base + "/media/demo/annotations-frames/";
  const file = media + annotation.frameFile;
  const head = await fetch(file, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "image/png");
  assert.equal(Number(head.headers.get("content-length")), max);
  assert.equal(await head.text(), "");
  const range = await fetch(file, { headers: { Range: "bytes=0-7" } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), png);
  assert.deepEqual(Buffer.from(await (await fetch(file)).arrayBuffer()), bytes);
  for (const name of ["missing.png", "..%2F" + annotation.frameFile, "..%5Ctest.png", "x%00.png"]) {
    assert.equal((await fetch(media + name)).status, 404);
  }
  await api("/annotations/" + annotation.id, undefined, "DELETE");
  assert.equal((await fetch(file)).status, 404);
});

test("history includes unsettled items and restores full catalog snapshots and recording packets", t => {
  const { root, data, cli } = fixture(t);
  const populate = () => {
    upsertReel("demo", { id: "r", title: "Clip", script: "Script", status: "discarded" }, root);
    upsertText("demo", { id: "t", title: "Intro", body: "Copy", lifecycleState: "resolved" }, root);
    const { id } = createRecording("demo", { targetType: "reel", targetId: "r", scope: "telemetry_only" }, root);
    updateRecording("demo", id, { status: "resolved" }, root);
    return id;
  };
  const history = () => getProjectHistory("demo", root);
  const first = populate();
  const pending = history().archived;
  assert.equal(pending.reels[0].archivedReason, "discarded");
  assert.equal(pending.texts[0].id, "t");
  assert.equal(pending.recordings[0].canRestore, true);
  assert.equal(unarchiveReel("demo", "r", root).status, "draft");
  assert.equal(unarchiveText("demo", "t", root).lifecycleState, "open");
  assert.equal(unarchiveRecording("demo", first, root).resolvedAt, null);
  const empty = { reels: [], texts: [], recordings: [], bundles: [] };
  assert.deepEqual(history().archived, empty);
  const second = populate();
  settleProject("demo", {}, root);
  assert.deepEqual(listReels("demo", root), []);
  assert.deepEqual(listTexts("demo", root), []);
  assert.deepEqual(JSON.parse(cli("history", "demo", "--json")), history());
  assert.match(cli("history", "demo"), /Clip/);
  assert.equal(getRecording("demo", second, root).agentPacket.status, "resolved");
  for (const [kind, id, mode, targetId] of [["reel", "r", "reels", "r"], ["text", "t", "texts", "t"], ["recording", second, "reels", "r"]]) {
    assert.deepEqual(restoreHistoryItem("demo", { kind, id }, root), { kind, id, mode, targetId });
  }
  assert.deepEqual(history().archived, empty);
  assert.equal(listReels("demo", root)[0].script, "Script");
  assert.equal(listTexts("demo", root)[0].body, "Copy");
  assert.equal(getRecording("demo", second, root).agentPacket.status, "open");
  assert.deepEqual(history().activity.map(a => a.kind), Array(3).fill("history_restored"));
  for (const folder of ["texts", "reels", "recordings"]) {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, folder, "archive.json"))).items, []);
  }
  for (const kind of ["reel", "text", "recording", "annotation", "bundle"]) {
    assert.throws(() => restoreHistoryItem("demo", { kind, id: "missing" }, root), { statusCode: 404 });
  }
  for (const body of [null, {}, { kind: "other", id: "r" }, { kind: "reel", id: " " }]) {
    assert.throws(() => restoreHistoryItem("demo", body, root), { statusCode: 400 });
  }
});

test("history deduplicates archived IDs, recovers pending transactions and flags unavailable recordings", t => {
  const { root, data } = fixture(t);
  const dir = path.join(data, "reels");
  const archive = { items: [
    { id: "clip", archivedAt: "2026-01-01", title: "Old" },
    { id: "clip", archivedAt: "2026-04-01", title: "Current" },
  ] };
  const pending = path.join(dir, ".archive-pending.json");
  fs.writeFileSync(pending, JSON.stringify({ archive, catalog: { items: [] } }));
  fs.mkdirSync(path.join(data, "recordings"));
  fs.writeFileSync(path.join(data, "recordings", "archive.json"), JSON.stringify({ items: [{ id: "rec-gone" }] }));
  fs.mkdirSync(path.join(data, "texts"));
  fs.writeFileSync(path.join(data, "texts", "_archive.json"), JSON.stringify({ items: [{ id: "legacy", lifecycle: "resolved" }] }));
  const { archived } = getProjectHistory("demo", root);
  assert.deepEqual(archived.reels.map(r => r.title), ["Current"]);
  assert.equal(archived.recordings[0].canRestore, false);
  assert.throws(() => restoreHistoryItem("demo", { kind: "recording", id: "rec-gone" }, root), { statusCode: 404 });
  assert.equal(getProjectHistory("demo", root).archived.recordings[0].id, "rec-gone");
  assert.equal(unarchiveReel("demo", "clip", root).title, "Current");
  assert.equal(fs.existsSync(pending), false);
  const [prior] = getProjectHistory("demo", root).archived.reels;
  assert.equal(prior.title, "Old");
  assert.equal(prior.canRestore, false);
  assert.throws(() => unarchiveReel("demo", "clip", root), { statusCode: 409 });
  assert.equal(listReels("demo", root)[0].title, "Current");
  assert.equal(unarchiveText("demo", "legacy", root).lifecycle, "open");
  assert.deepEqual(getProjectHistory("demo", root).archived.texts, []);
});

test("activity is newest first, capped on disk and best effort on write failure", async t => {
  const { root, data } = fixture(t);
  for (let i = 0; i < 202; i++) recordProjectActivity("demo", { kind: "decision", label: String(i) }, root);
  const recent = listProjectActivity("demo", {}, root);
  assert.equal(recent.length, 80);
  assert.equal(recent[0].label, "201");
  assert.match(recent[0].id, /^act-/);
  assert.ok(Date.parse(recent[0].ts));
  assert.deepEqual(listProjectActivity("demo", { limit: 0 }, root), []);
  const all = listProjectActivity("demo", { limit: 500 }, root);
  assert.equal(all.length, 200);
  assert.equal(all.at(-1).label, "2");
  const file = path.join(data, "activity.jsonl");
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 200);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const { api } = await serve(t, root);
  const result = await api("/annotations", { text: "still saved" }, "POST", 201);
  assert.equal(result.state.projects[0].annotations[0].text, "still saved");
  assert.deepEqual((await api("/history")).activity, []);
});

test("restore enforces same-origin JSON and broadcasts the exact restored snapshot", async t => {
  const { root } = fixture(t);
  const { base, api } = await serve(t, root);
  const { annotation } = await api("/annotations", { text: "Edit", targetType: "text_doc", targetId: "intro" }, "POST", 201);
  await api("/annotations/" + annotation.id, { status: "resolved", promoteToTaste: true }, "PATCH");
  const before = await api("/history");
  assert.equal(before.ok, true);
  assert.deepEqual(before.activity.map(row => row.kind), ["rule_promoted", "annotation_resolved", "annotation_added"]);
  const row = before.activity[1];
  assert.equal(row.canRestore, true);
  const restore = { kind: row.restoreKind, id: row.restoreId };
  await api("/history/restore", restore, "POST", 403, { Origin: "https://hostile.invalid" });
  await api("/history/restore", restore, "POST", 415, { "Content-Type": "text/plain" });
  await api("/history/restore", { kind: "invalid", id: "intro" }, "POST", 400);
  assert.equal(listAnnotations("demo", {}, root)[0].status, "resolved");
  assert.deepEqual((await api("/history")).activity, before.activity);
  const stream = await fetch(base + "/api/events", { signal: AbortSignal.timeout(5000) });
  const { restored, state } = await api("/history/restore", restore);
  assert.deepEqual(restored, { kind: "annotation", id: annotation.id, mode: "texts", targetId: "intro" });
  assert.equal(state.projects[0].annotations[0].status, "open");
  let frames = "";
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    frames += chunk;
    if (frames.includes('"reason":"history_restored"')) break;
  }
  assert.match(frames, /"reason":"history_restored"/);
  const snapshot = frames.split("event: snapshot\ndata: ").at(-1).split("\n")[0];
  assert.deepEqual(JSON.parse(snapshot), state);
  assert.equal((await api("/history")).activity[0].kind, "history_restored");
});

test("HTTP history tracks project mutations, skips previews and restores a design bundle without exposing its path", async t => {
  const { root, tmp } = fixture(t);
  const input = fs.mkdirSync(path.join(tmp, "source"), { recursive: true });
  fs.writeFileSync(path.join(input, "review-bundle.json"), JSON.stringify({
    id: "run", title: "Homepage", schemaVersion: 2, kind: "regression",
    items: [{ id: "a" }, { id: "b" }],
    chromeGroups: [{ id: "nav", verified: true, itemIds: ["a", "b"] }],
  }));
  const bundle = importBundle("demo", input, {}, root);
  const { api } = await serve(t, root);
  await api("/bundles/run/decision", { itemId: "a", status: "approved" });
  await api("/bundles/run/group-decision", {
    groupId: "nav", status: "approved", expectedHashes: Object.fromEntries(bundle.items.map(i => [i.id, i.pairHash])),
  });
  await api("/bundles/run/archive", { reason: "done" });
  const archived = (await api("/history")).archived.bundles[0];
  assert.equal(archived.dir, undefined);
  assert.equal(archived.kind, "regression");
  assert.equal(archived.itemCount, 2);
  assert.equal(archived.reason, "done");
  await api("/bundles/run/unarchive", {});
  await api("/bundles/run/archive", {});
  const restored = await api("/history/restore", { kind: "bundle", id: "run" });
  assert.equal(restored.restored.mode, "design");
  assert.equal(restored.state.projects[0].bundles[0].id, "run");
  await api("/reels", { id: "clip", title: "Intro" }, "POST", 201);
  await api("/reels/clip", { status: "discarded" }, "PATCH");
  const { recording } = await api("/recordings", { scope: "telemetry_only" }, "POST", 201);
  await api("/recordings/" + recording.id, { status: "resolved" }, "PATCH");
  await api("/recordings/" + recording.id, undefined, "DELETE");
  const { annotation } = await api("/annotations", { text: "note" }, "POST", 201);
  await api("/annotations/" + annotation.id, undefined, "DELETE");
  await api("/texts", { id: "doc", title: "Page", body: "Original" }, "POST", 201);
  const { undoId } = await api("/reframe/apply", { targetId: "doc", quote: "Original", replacement: "Updated" });
  await api("/reframe/undo", { undoId });
  await api("/settle", { dryRun: true });
  await api("/settle", {});
  const { activity } = await api("/history");
  assert.deepEqual(activity.reverse().map(row => row.kind), [
    "decision", "group_decision", "bundle_archived", "bundle_unarchived", "bundle_archived", "history_restored",
    "reel_status", "recording_created", "recording_resolved", "recording_deleted", "annotation_added",
    "annotation_deleted", "reframe_applied", "reframe_undone", "settle",
  ]);
  assert.equal(activity[0].itemId, "a");
  assert.equal(activity[6].restoreId, "clip");
  assert.equal(activity.at(-1).meta.reelsArchived, 1);
});

test("health and status detect changed core/server files and Git-only updates without changing boot versions", async t => {
  const { tmp, root } = fixture(t);
  const repo = path.join(tmp, "studio");
  const packages = path.join(repo, "packages");
  for (const name of ["server", "core"]) {
    fs.cpSync(path.resolve("packages", name), path.join(packages, name), { recursive: true });
  }
  const serverFile = path.join(packages, "server/server.mjs");
  const { createStudioServer: create } = await import(pathToFileURL(serverFile));
  const routes = ["/api/health", "/api/system/status"];
  const info = base => Promise.all(routes.map(async route => (await fetch(base + route)).json()));
  const { base } = await serve(t, root, create);
  const [health, status] = await info(base);
  assert.equal(health.bootSha, null);
  assert.match(health.bootBackendVersion, /^[0-9a-f]{12}$/);
  assert.equal(status.backendVersion, health.bootBackendVersion);
  assert.equal(health.backendStale, false);
  assert.equal(status.backendStale, false);
  let previous = health.backendVersion;
  for (const file of [path.join(packages, "core/history.mjs"), serverFile]) {
    fs.appendFileSync(file, "\n");
    const changed = await info(base);
    for (const row of changed) {
      assert.equal(row.bootBackendVersion, health.bootBackendVersion);
      assert.notEqual(row.backendVersion, previous);
      assert.equal(row.backendStale, true);
    }
    previous = changed[0].backendVersion;
  }

  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "initial");
  const bootSha = git("rev-parse", "--short", "HEAD");
  const running = await serve(t, root, create);
  for (const row of await info(running.base)) {
    assert.equal(row.bootSha, bootSha);
    assert.equal(row.backendStale, false);
  }
  git("commit", "--allow-empty", "-qm", "update");
  for (const row of await info(running.base)) {
    assert.equal(row.bootSha, bootSha);
    assert.equal(row.backendVersion, row.bootBackendVersion);
    assert.equal(row.backendStale, true);
  }
});

test("text decisions and presentation styles persist via PATCH, surface in feedback, and rejected texts restore from history", async t => {
  const { root, cli } = fixture(t);
  const { api } = await serve(t, root);

  const created = await api("/texts", {
    id: "issue-42",
    title: "Issue #42 — Pricing mismatch",
    kind: "issue",
    body: "## Summary\n\n| Plan | Price |\n|---|---|\n| Pro | **$48** |",
  }, "POST", 201);
  assert.equal(created.text.style, "github", "issue kind defaults to github presentation style");
  assert.equal(created.text.decision, "pending");

  const approved = await api("/texts/issue-42", { decision: "approved" }, "PATCH", 200);
  assert.equal(approved.text.decision, "approved");

  const fb = JSON.parse(cli("feedback", "demo", "--json"));
  assert.equal(fb.texts.length, 1);
  assert.equal(fb.texts[0].id, "issue-42");
  assert.equal(fb.texts[0].decision, "approved");
  assert.equal(fb.texts[0].style, "github");

  const rejected = await api("/texts/issue-42", { decision: "rejected", style: "spec" }, "PATCH", 200);
  assert.equal(rejected.text.decision, "rejected");
  assert.equal(rejected.text.style, "spec");

  const hist = await api("/history", undefined, "GET", 200);
  assert.equal(hist.archived.texts.some((x) => x.id === "issue-42" && x.archivedReason === "rejected"), true);

  await api("/history/restore", { kind: "text", id: "issue-42" }, "POST", 200);
  const after = JSON.parse(cli("feedback", "demo", "--json"));
  assert.equal(after.texts[0].decision, "pending");
});
