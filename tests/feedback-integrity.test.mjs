import assert from "node:assert/strict";
import test from "node:test";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createStudioServer } from "../packages/server/server.mjs";
import { createProject } from "../packages/core/projects.mjs";
import { addAnnotation, deleteAnnotation, listAnnotations, resolveAnnotation } from "../packages/core/annotations.mjs";
import { importBundle, saveBundleDecision } from "../packages/core/bundles.mjs";
import { listReels, updateReelStatus, upsertReel } from "../packages/core/reels.mjs";
import { updateTextDecision, upsertText } from "../packages/core/texts.mjs";
import { createRecording, getRecordingMeta, saveRecordingMedia, updateRecording } from "../packages/core/recordings.mjs";
import { settleProject } from "../packages/core/settle.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-feedback-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "projects");
  const project = createProject({ id: "demo" }, root);
  const settingsPath = path.join(tmp, "settings.json");
  const feedback = (id = "demo") => JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", "feedback", id, "--json"], {
    env: { ...process.env, STUDIO_DATA_DIR: root, STUDIO_LOCAL_CONFIG_PATH: settingsPath },
  }));
  const { server, buildFullState } = createStudioServer({
    projectsDir: root, config: { portfolioPath: path.join(tmp, "portfolio.json") }, settingsPath,
  });
  return { tmp, root, project, feedback, server, buildFullState };
}

test("reel approval binds to the script and file bytes, including in-place media replacements", t => {
  const { root, project, feedback } = fixture(t);
  const video = path.join(project.dataDir, "renders", "draft.mp4");
  fs.writeFileSync(video, "video-one");
  for (const status of ["approved_draft", "ready_for_final", "final"]) {
    const spec = { id: status, script: "First", draftVideo: "draft.mp4" };
    upsertReel("demo", spec, root);
    const approved = updateReelStatus("demo", status, { status }, root);
    assert.equal(approved.approvedHash, approved.contentHash);
    assert.equal(upsertReel("demo", spec, root).status, status);
    if (status === "ready_for_final") fs.writeFileSync(video, "video-two");
    else spec.script = "Second";
    const stale = upsertReel("demo", { ...spec, status }, root);
    assert.deepEqual([stale.status, stale.approvedHash, stale.staleDecision], ["draft", null, status]);
    assert.equal(upsertReel("demo", { ...spec, status }, root).status, "draft");
    const row = feedback().reels.find(r => r.id === status);
    assert.deepEqual([row.round, row.unread, row.staleDecision], [2, true, status]);
    assert.equal(updateReelStatus("demo", status, { status }, root).staleDecision, null);
  }
});

test("changed text reopens final decisions and resolved lifecycle without losing the prior verdict", t => {
  const { root, feedback } = fixture(t);
  for (const decision of ["approved", "rejected", "needs_changes"]) {
    const spec = { title: decision, body: "First", lifecycleState: "resolved" };
    const { id } = upsertText("demo", spec, root);
    const reviewed = updateTextDecision("demo", id, { decision }, root);
    assert.equal(reviewed.decisionHash, reviewed.contentHash);
    assert.equal(upsertText("demo", spec, root).decision, decision);
    const doc = upsertText("demo", { ...spec, body: "New copy" }, root);
    assert.equal(doc.lifecycleState, "open");
    if (decision === "needs_changes") assert.equal(doc.decision, decision);
    else {
      assert.equal(doc.decisionHash, null);
      assert.equal(upsertText("demo", { ...spec, decision, body: doc.body }, root).decision, "pending");
      const row = feedback().texts.find(t => t.id === id);
      assert.deepEqual([row.round, row.unread, row.staleDecision, row.decision], [2, true, decision, "pending"]);
    }
  }
});

test("settle and HQ respect all open notes, including reopened notes and already resolved items", t => {
  const { root, tmp, buildFullState, feedback } = fixture(t);
  const src = fs.mkdirSync(path.join(tmp, "bundle"), { recursive: true });
  fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({ id: "review", items: [{ id: "hero" }] }));
  importBundle("demo", src, {}, root);
  saveBundleDecision("demo", "review", "hero", { status: "approved" }, root);
  upsertText("demo", { title: "Doc", body: "Content", lifecycleState: "resolved" }, root);
  upsertReel("demo", { id: "clip", status: "final" }, root);
  const targets = [
    { targetType: "bundle_item", targetId: "hero", bundleId: "review" },
    { targetType: "text_doc", targetId: "doc" },
    { targetType: "reel", targetId: "clip" },
  ];
  for (const target of targets) {
    const { id } = addAnnotation("demo", { ...target, text: "Note" }, root);
    resolveAnnotation("demo", id, {}, root);
    assert.equal(addAnnotation("demo", { id, text: "Edited" }, root).status, "open");
    assert.equal(resolveAnnotation("demo", id, { status: "resolved", text: "Done" }, root).status, "resolved");
    const reopened = resolveAnnotation("demo", id, { text: "Not quite" }, root);
    assert.deepEqual([reopened.status, reopened.resolvedAt], ["open", null]);
  }
  const state = buildFullState();
  const counts = state.hq.companies[0].counts;
  assert.deepEqual([counts.designAdjust, counts.reelsAdjust, counts.textsAdjust, counts.totalOpen], [1, 1, 1, 3]);
  assert.equal(feedback().feedbackRevision, state.projects[0].feedbackRevision);
  for (const dryRun of [true, false]) {
    assert.deepEqual(settleProject("demo", { dryRun }, root).remainingOpen, { openAnnotations: 3, reels: 1, texts: 1, bundles: 1 });
  }
  for (const note of listAnnotations("demo", {}, root)) resolveAnnotation("demo", note.id, {}, root);
  assert.deepEqual(settleProject("demo", {}, root).remainingOpen, { openAnnotations: 0, reels: 0, texts: 0, bundles: 0 });
  assert.equal(buildFullState().hq.totalPending, 0);
});

test("the revision is stable on repeated reads and increases across edits, deletion, decisions and recordings", t => {
  const { root, feedback, buildFullState } = fixture(t);
  let previous = feedback().feedbackRevision;
  function changed() {
    const revision = buildFullState().projects[0].feedbackRevision;
    assert.ok(revision > previous);
    assert.equal(revision, feedback().feedbackRevision);
    previous = revision;
  }
  const { id } = addAnnotation("demo", { text: "Hello" }, root);
  changed();
  resolveAnnotation("demo", id, { text: "Updated" }, root);
  changed();
  deleteAnnotation("demo", id, root);
  changed();
  upsertText("demo", { title: "Doc", body: "Content" }, root);
  changed();
  updateTextDecision("demo", "doc", { decision: "approved" }, root);
  changed();
  createRecording("demo", {}, root);
  changed();
});

test("concurrent annotation writers keep every row", async t => {
  const { root } = fixture(t);
  const code = `
    import { addAnnotation } from "./packages/core/annotations.mjs";
    for (let i = 0; i < 12; i++) addAnnotation("demo", { text: process.pid + "-" + i }, process.argv[1]);
  `;
  await Promise.all(Array.from({ length: 5 }, () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, root])));
  assert.equal(new Set(listAnnotations("demo", {}, root).map(a => a.text)).size, 60);
});

test("sibling acknowledgment is idempotent, per-project, and cannot resolve unrelated recordings", async t => {
  const { root, feedback, server } = fixture(t);
  for (const id of ["second", "other"]) createProject({ id }, root);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const create = () => createRecording("demo", {
    initialContext: { projectId: "demo" },
    events: [{ type: "context_change", tMs: 100, context: { projectId: "second", mode: "design" } }],
  }, root).id;
  const patch = async (project, id, extra) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${project}/recordings/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "resolved", ...extra }),
    });
    return response.json();
  };
  const id = create();
  assert.equal(feedback("second").recordings[0].ownerProjectId, "demo");
  assert.equal((await patch("other", id)).error, "Recording not found");
  for (let i = 0; i < 2; i++) {
    const { recording } = await patch("second", id);
    assert.deepEqual(recording.acknowledgedByProjects, ["second"]);
    assert.equal(recording.status, "open");
  }
  assert.deepEqual(feedback("second").recordings, []);
  assert.deepEqual(feedback().recordings[0].acknowledgedByProjects, ["second"]);
  assert.equal(settleProject("demo", {}, root).recordingsArchived, 0);
  assert.equal((await patch("demo", id)).recording.status, "resolved");
  assert.equal(settleProject("demo", {}, root).recordingsArchived, 1);
  const next = create();
  assert.equal((await patch("demo", next)).recording.status, "open");
  assert.deepEqual(feedback().recordings, []);
  assert.equal(feedback("second").recordings.length, 1);
  assert.equal((await patch("second", next)).recording.status, "resolved");
  assert.equal((await patch("demo", create(), { allProjects: true })).recording.status, "resolved");
});

test("only a ready and nonempty optimized file permits raw recording cleanup", t => {
  const { root, project } = fixture(t);
  for (const variant of ["pending", "failed", "missing", "empty", "ready"]) {
    const { id } = createRecording("demo", {}, root);
    saveRecordingMedia("demo", id, Buffer.from("original"), { mime: "video/mp4" }, root);
    const dir = path.join(project.dataDir, "recordings", id);
    const file = path.join(dir, "agent-video.mp4");
    fs.writeFileSync(file, variant === "empty" ? "" : "compact");
    updateRecording("demo", id, {
      status: "resolved", optimizationStatus: ["pending", "failed"].includes(variant) ? variant : "ready",
      optimizedFile: "agent-video.mp4",
    }, root);
    if (variant === "missing") fs.unlinkSync(file);
    const raw = path.join(dir, "raw.mp4");
    for (const dryRun of [true, false]) {
      const result = settleProject("demo", { dryRun }, root);
      assert.equal(result.rawCleanedBytes, variant === "ready" ? 8 : 0);
      assert.equal(result.recordingsArchived, 1);
      if (dryRun || variant !== "ready") assert.equal(fs.readFileSync(raw, "utf8"), "original");
      else assert.equal(fs.existsSync(raw), false);
    }
    assert.equal(getRecordingMeta("demo", id, root).rawFile, variant === "ready" ? null : "raw.mp4");
  }
});

for (const [collection, field, verdict, pending] of [
  ["reels", "status", "ready_for_final", "draft"],
  ["texts", "decision", "approved", "pending"],
]) {
  test(`${collection} reject stale decisions and Undo under the catalog lock`, async t => {
    const { root, project, server, buildFullState } = fixture(t);
    const upsert = collection === "reels" ? upsertReel : upsertText;
    const spec = { id: "intro", title: "Intro", body: "One", script: "One" };
    const first = upsert("demo", spec, root);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/api/projects/demo/${collection}/intro`;
    const patch = body => fetch(url, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const reviewed = { expectedHash: first.contentHash, expectedRound: 1 };
    const approved = await patch({ ...reviewed, [field]: verdict });
    assert.equal(approved.status, 200);
    const second = upsert("demo", { ...spec, body: "Two", script: "Two" }, root);
    assert.equal(second.round, 2);
    const file = path.join(project.dataDir, collection, "catalog.json");
    const before = fs.readFileSync(file, "utf8");
    for (const guard of [
      reviewed, { expectedHash: first.contentHash }, { expectedRound: 1 },
      { expectedUpdatedAt: "outdated" }, { expectedDecision: verdict },
    ]) {
      const stale = await patch({ ...guard, [field]: verdict });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).code, "STALE_CONTENT");
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }
    const item = buildFullState().projects[0][collection][0];
    assert.equal(item[field], pending);
    assert.equal(item.staleDecision, verdict);
    assert.equal(item.contentHash, second.contentHash);
    assert.equal(item.approvedHash ?? item.decisionHash ?? null, null);
    assert.equal(item.unread, true);
    const third = upsert("demo", spec, root);
    assert.equal(third.contentHash, first.contentHash);
    assert.equal((await patch({ ...reviewed, [field]: verdict })).status, 409);
  });
}

test("a stale reel tab cannot approve replacement video bytes before the next import", t => {
  const { root, project } = fixture(t);
  const file = path.join(project.dataDir, "renders", "draft.mp4");
  fs.writeFileSync(file, "original");
  const reel = upsertReel("demo", { id: "clip", draftVideo: "draft.mp4" }, root);
  fs.writeFileSync(file, "replacement");
  assert.throws(() => updateReelStatus("demo", reel.id, {
    expectedHash: reel.contentHash, expectedRound: reel.round, status: "approved_draft",
  }, root), { code: "STALE_CONTENT", statusCode: 409 });

  // After refreshing state, listReels returns the live byte hash so the reviewer can decide without a permanent 409 loop
  const refreshed = listReels("demo", root).find(r => r.id === reel.id);
  assert.notEqual(refreshed.contentHash, reel.contentHash);
  const approved = updateReelStatus("demo", reel.id, {
    expectedHash: refreshed.contentHash, expectedRound: refreshed.round, status: "approved_draft",
  }, root);
  assert.equal(approved.status, "approved_draft");
  assert.equal(approved.approvedHash, refreshed.contentHash);

  // Legacy catalog.json entries whose stored contentHash predates video byte hashing can still be discarded cleanly
  const catalogPath = path.join(project.dataDir, "reels", "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  catalog.items[0].contentHash = "legacy-pre-byte-hash";
  catalog.items[0].approvedHash = null;
  fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2));
  const liveAfterLegacy = listReels("demo", root).find(r => r.id === reel.id);
  assert.equal(liveAfterLegacy.contentHash, refreshed.contentHash);
  const discarded = updateReelStatus("demo", reel.id, {
    expectedHash: liveAfterLegacy.contentHash, expectedRound: liveAfterLegacy.round, status: "discarded",
  }, root);
  assert.equal(discarded.status, "discarded");
});
