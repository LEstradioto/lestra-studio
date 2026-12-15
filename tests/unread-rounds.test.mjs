import test from "node:test";
import { configureLegacyDecisions } from "./legacy-decisions.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, listBundles, loadBundle, saveBundleDecision, setBundleLifecycle } from "../packages/core/bundles.mjs";
import { listReels, upsertReel, updateReelStatus } from "../packages/core/reels.mjs";
import { listTexts, upsertText } from "../packages/core/texts.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-round-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data");
  createProject({ id: "demo" }, root);
  const src = fs.mkdirSync(path.join(tmp, "source"), { recursive: true });
  const spec = { id: "landing", items: [
    { id: "hero", afterImage: "hero.png", variants: [{ id: "B", afterImage: "alt.png" }] },
    { id: "nav", afterImage: "nav.png", previewHtml: "nav.html" },
  ] };
  const writeSpec = () => fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify(spec));
  writeSpec();
  for (const file of ["hero.png", "nav.png", "alt.png", "nav.html"]) fs.writeFileSync(path.join(src, file), file);
  const push = (opts = {}) => importBundle("demo", src, opts, root);
  return { root, tmp, src, spec, writeSpec, push };
}

function bytes(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

test("bundle retries preserve reviewer sidecars and only changed content starts another round", t => {
  configureLegacyDecisions(t);
  const { src, push, root } = fixture(t);
  const first = push({ sourceThreadId: "owner" });
  assert.deepEqual(first.items.map(i => [i.round, i.unread, i.agentUpdatedAt]), [[1, false, null], [1, false, null]]);
  assert.equal(first.counts.unread, 0);
  saveBundleDecision("demo", "landing", "hero", { status: "needs_changes", comment: "Move the CTA" }, root);
  setBundleLifecycle("demo", "landing", { state: "submitted" }, root);
  const sidecars = ["decisions.json", "legacy-decisions.json", "_lifecycle.json"];
  const before = sidecars.map(f => bytes(first.dir, f));
  for (const f of sidecars) fs.writeFileSync(path.join(src, f), "{}");
  fs.writeFileSync(path.join(src, "hero.png"), "second");
  const second = push({ note: "Adjusted spacing" });
  assert.deepEqual(sidecars.map(f => bytes(second.dir, f)), before);
  assert.equal(bytes(second.dir, "review-bundle.json"), bytes(src, "review-bundle.json"));
  assert.equal(second.counts.unread, 1);
  const [hero, nav] = second.items;
  assert.deepEqual([hero.round, hero.unread, hero.agentNote, hero.previousRound], [2, true, "Adjusted spacing", 1]);
  assert.equal(hero.comment, "Move the CTA");
  assert.equal(hero.decision, "needs_changes");
  assert.equal(hero.previousRoundImage, "prev-rounds/hero-r1.png");
  assert.equal(bytes(second.dir, hero.previousRoundImage), "hero.png");
  assert.deepEqual(nav, first.items[1]);
  assert.deepEqual(push({ note: "retry" }).items, second.items);
  assert.deepEqual(listBundles("demo", root)[0].items, second.items);
  const tracked = JSON.parse(bytes(second.dir, "_rounds.json")).items;
  assert.match(tracked.hero.hash, /^[a-f0-9]{64}$/);
  assert.equal(tracked.hero.lastSeenAt, hero.lastSeenAt);

  // The same input directory may also be the active bundle.
  fs.writeFileSync(path.join(second.dir, "hero.png"), "third");
  const inPlaceSpec = JSON.parse(bytes(second.dir, "review-bundle.json"));
  inPlaceSpec.items.push({ id: "new-inline", afterImage: "hero.png" });
  fs.writeFileSync(path.join(second.dir, "review-bundle.json"), JSON.stringify(inPlaceSpec));
  const inPlace = importBundle("demo", second.dir, {}, root);
  assert.deepEqual([inPlace.items[2].round, inPlace.items[2].unread, inPlace.items[2].previousRoundImage], [2, true, null]);
  const third = inPlace.items[0];
  assert.deepEqual([third.round, third.previousRound, bytes(second.dir, third.previousRoundImage)], [3, 2, "second"]);
  assert.deepEqual(fs.readdirSync(path.join(second.dir, "prev-rounds")), ["hero-r2.png"]);
});

test("legacy bundles baseline old bytes, fingerprint variants, local HTML and absent references", t => {
  const { src, push, spec, writeSpec } = fixture(t);
  const { dir } = push();
  fs.unlinkSync(path.join(dir, "_rounds.json"));
  fs.rmSync(path.join(dir, "_round-images"), { recursive: true });
  assert.deepEqual(push().items.map(i => i.round), [1, 1]);
  fs.unlinkSync(path.join(dir, "_rounds.json"));
  fs.rmSync(path.join(dir, "_round-images"), { recursive: true });
  fs.writeFileSync(path.join(src, "alt.png"), "changed variant");
  fs.writeFileSync(path.join(src, "nav.html"), "changed preview");
  spec.items[0].agentNote = "Variant changed";
  spec.items.push({ id: "new/card", previewHtml: "missing.html" });
  writeSpec();
  const updated = push({ note: "default" });
  assert.deepEqual(updated.items.map(i => [i.round, i.agentNote, i.unread]), [
    [2, "Variant changed", true], [2, "default", true], [2, "default", true],
  ]);
  assert.equal(updated.items[2].previousRoundImage, null);
  assert.equal(bytes(dir, updated.items[0].previousRoundImage), "hero.png");
  spec.items[2].previewHtml = "other.html";
  spec.items[1].title = "Metadata only";
  writeSpec();
  assert.deepEqual(push().items.map(i => i.round), [2, 2, 3]);
});

test("archive only local regular images, including in legacy bundles", t => {
  const { root, tmp, src, spec, writeSpec, push } = fixture(t);
  const { dir } = push();
  fs.unlinkSync(path.join(dir, "_rounds.json"));
  fs.rmSync(path.join(dir, "_round-images"), { recursive: true });
  fs.unlinkSync(path.join(dir, "hero.png"));
  fs.symlinkSync(path.join(src, "nav.png"), path.join(dir, "hero.png"));
  spec.items[1].afterImage = "../outside.png";
  fs.writeFileSync(path.join(tmp, "outside.png"), "external bytes");
  fs.writeFileSync(path.join(path.dirname(dir), "outside.png"), "external bytes");
  fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify(spec));
  spec.items[1].afterImage = "nav.png";
  writeSpec();
  const updated = push();
  for (const item of updated.items) {
    assert.equal(item.unread, true);
    assert.equal(item.previousRoundImage, null);
  }
  assert.equal(listBundles("demo", root)[0].counts.unread, 2);
});

test("a retry recovers the prior bundle after an interrupted directory swap", t => {
  const { push, src, root } = fixture(t);
  const { dir } = push();
  saveBundleDecision("demo", "landing", "hero", { comment: "Keep this" }, root);
  const work = path.join(path.dirname(dir), ".landing.import");
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "bundle-id"), "landing");
  fs.renameSync(dir, path.join(work, "previous"));
  fs.writeFileSync(path.join(src, "hero.png"), "new bytes");
  const [hero] = push().items;
  assert.deepEqual([hero.round, hero.comment, bytes(dir, hero.previousRoundImage)], [2, "Keep this", "hero.png"]);
  assert.equal(fs.existsSync(work), false);
});

test("legacy reel and text catalogs baseline at r1 and preserve round metadata on retries", t => {
  const { root } = fixture(t);
  const dir = path.join(root, "demo");
  const reel = { id: "clip", title: "Clip", script: "Draft", draftVideo: "draft.mp4", finalVideo: "final.mp4" };
  const doc = { id: "copy", title: "Copy", body: "Original" };
  for (const [name, entry] of [["reels", reel], ["texts", doc]]) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, "catalog.json"), JSON.stringify({ items: [entry] }));
  }
  for (const file of [reel.draftVideo, reel.finalVideo]) fs.writeFileSync(path.join(dir, "renders", file), "one");
  assert.equal(listReels("demo", root)[0].unread, false);
  assert.equal(listTexts("demo", root)[0].round, 1);
  assert.equal(upsertReel("demo", reel, root).round, 1);
  assert.equal(upsertText("demo", doc, root).round, 1);

  const retry = { id: "clip", agentNote: "Changed video" };
  for (const [i, name] of [reel.draftVideo, reel.finalVideo].entries()) {
    fs.writeFileSync(path.join(dir, "renders", name), "two");
    const changed = upsertReel("demo", retry, root);
    assert.deepEqual([changed.round, changed.unread, changed.agentNote], [2 + i, true, "Changed video"]);
    assert.match(changed.contentHash, /^[a-f0-9]{64}$/);
    const same = upsertReel("demo", { id: "clip", tag: "new", agentNote: "Ignore" }, root);
    assert.deepEqual([same.round, same.agentNote, same.agentUpdatedAt], [changed.round, changed.agentNote, changed.agentUpdatedAt]);
  }
  const decided = updateReelStatus("demo", "clip", { status: "approved_draft" }, root);
  assert.deepEqual([decided.round, decided.unread], [3, false]);
  assert.equal(upsertReel("demo", { id: "clip", script: "New" }, root).round, 4);
  assert.equal(upsertReel("demo", { id: "clip", title: "New title" }, root).round, 5);
  const changed = upsertText("demo", { ...doc, body: "New", agentNote: "Edited copy" }, root);
  assert.deepEqual([changed.round, changed.unread, changed.agentNote], [2, true, "Edited copy"]);
  assert.equal(upsertText("demo", { ...changed, subtitle: "new" }, root).round, 2);
  assert.equal(upsertText("demo", { ...changed, title: "New title" }, root).round, 3);
});

test("CLI forwards import and reel notes to the changed item", t => {
  const { src, tmp, root, push } = fixture(t);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", ...args], {
    env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8",
  }));
  push();
  fs.writeFileSync(path.join(src, "hero.png"), "updated");
  cli("import-bundle", "--project", "demo", "--dir", src, "--note", "New CTA");
  assert.equal(loadBundle("demo", "landing", root).items[0].agentNote, "New CTA");
  const file = path.join(tmp, "reel.json");
  upsertReel("demo", { id: "clip" }, root);
  fs.writeFileSync(file, JSON.stringify({ id: "clip", script: "Updated" }));
  const { reel } = cli("push-reel", "--project", "demo", "--file", file, "--note", "New script");
  assert.deepEqual([reel.round, reel.agentNote], [2, "New script"]);
});

test("seen, decisions, media and HQ agree over HTTP and SSE", async t => {
  const { root, tmp, src, push } = fixture(t);
  push();
  fs.writeFileSync(path.join(src, "hero.png"), "updated");
  const bundle = push();
  const reel = upsertReel("demo", { id: "clip", title: "Clip" }, root);
  const doc = upsertText("demo", { id: "copy", title: "Copy", body: "hello" }, root);
  upsertReel("demo", { id: reel.id, script: "Revised" }, root);
  upsertText("demo", { ...doc, body: "Changed" }, root);
  const { server } = createStudioServer({ projectsDir: root, config: { portfolioPath: path.join(tmp, "registry") } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = async url => (await fetch(origin + url)).json();
  const post = (url, body, host = origin) => fetch(origin + "/api/projects/demo" + url, {
    method: "POST", headers: { "content-type": "application/json", origin: host }, body: JSON.stringify(body),
  });
  const initial = await get("/api/state");
  const counts = initial.projects[0].counts;
  assert.deepEqual([counts.unreadDesign, counts.unreadReels, counts.unreadTexts, counts.unreadTotal], [1, 1, 1, 3]);
  assert.equal(initial.hq.companies[0].unreadCount, 3);
  assert.equal((await get("/api/hq")).totals.unread, 3);
  const hero = { targetType: "bundle_item", targetId: "hero", bundleId: "landing" };
  assert.equal((await post("/seen", hero, "https://foreign.example")).status, 403);
  assert.equal((await get("/api/state")).revision, initial.revision);

  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(origin + "/api/events", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const seen = async body => {
    const response = await post("/seen", body);
    assert.equal(response.status, 200);
    const { ok, state } = await response.json();
    assert.equal(ok, true);
    return state;
  };
  const read = await seen(hero);
  assert.equal(read.projects[0].bundles[0].items[0].unread, false);
  assert.equal(read.projects[0].counts.unreadTotal, 2);
  assert.notEqual(read.revision, initial.revision);
  let frames = "";
  while (!frames.includes('"reason":"item_seen_updated"') || !frames.endsWith("\n\n")) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    frames += value;
  }
  const snapshots = frames.split("\n\n").filter(frame => frame.startsWith("event: snapshot\n"));
  assert.deepEqual(JSON.parse(snapshots.at(-1).split("\ndata: ")[1]), read);
  abort.abort();
  assert.equal((await seen({ ...hero, unread: true })).projects[0].bundles[0].items[0].unread, true);
  const decision = await post("/bundles/landing/decision", { itemId: "hero", status: "approved" });
  assert.equal(decision.status, 200);
  const decided = (await decision.json()).state;
  assert.equal(decided.projects[0].bundles[0].items[0].unread, false);
  assert.equal(decided.hq.totals.unread, 2);
  for (const [targetType, targetId] of [["reel", reel.id], ["text_doc", doc.id]]) {
    await seen({ targetType, targetId });
    await seen({ targetType, targetId, unread: true });
    await seen({ targetType, targetId });
  }
  assert.equal((await get("/api/hq")).totals.unread, 0);
  const manual = await seen({ ...hero, targetId: "nav", unread: true });
  const nav = manual.projects[0].bundles[0].items[1];
  assert.deepEqual([nav.round, nav.lastSeenAt, nav.unread], [1, null, true]);
  assert.equal((await post("/seen", { ...hero, targetId: "absent" })).status, 404);
  assert.equal((await post("/seen", { ...hero, bundleId: null })).status, 400);

  const prefix = origin + "/media/demo/bundles/landing/";
  const media = await fetch(prefix + bundle.items[0].previousRoundImage);
  assert.equal(media.status, 200);
  assert.equal(await media.text(), "hero.png");
  fs.symlinkSync(path.join(src, "hero.png"), path.join(bundle.dir, "prev-rounds", "link.png"));
  fs.symlinkSync(src, path.join(bundle.dir, "external"));
  for (const rel of ["prev-rounds/link.png", "external/hero.png", "..%2F..%2Fproject.json"]) {
    assert.equal((await fetch(prefix + rel)).status, 404);
  }
});
