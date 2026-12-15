import test from "node:test";
import { configureLegacyDecisions } from "./legacy-decisions.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, loadBundle, saveBundleDecision, saveBundleGroupDecision } from "../packages/core/bundles.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function fixture(t, { legacy = false, invalid = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-batch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "data");
  const src = path.join(dir, "input");
  fs.mkdirSync(src);
  createProject({ id: "demo" }, root);
  const spec = {
    id: "run", schemaVersion: legacy ? 1 : 2, kind: "regression",
    items: [
      { id: "a", afterImage: "a.png", variants: [{ id: "blue" }, { id: "red" }] },
      { id: "b", afterImage: "b.png", baselineState: invalid ? "capture_error" : "existing" },
      { id: "c", afterImage: "c.png", baselineState: invalid ? "missing" : "existing" },
    ],
    chromeGroups: [
      { id: "nav", label: "Header", verified: true, viewport: "desktop", browser: "webkit",
        itemIds: ["a", "b", "c"], pairHash: "internal", excludedIds: ["other"] },
      { id: "hint", verified: false, itemIds: ["a"] },
      { id: "unknown", itemIds: ["a"] },
    ],
  };
  const push = () => {
    fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify(spec));
    return importBundle("demo", src, {}, root);
  };
  push();
  for (const item of spec.items) fs.writeFileSync(path.join(src, item.afterImage), item.id);
  const bundle = push();
  assert.equal(bundle.counts.unread, 3);
  const apply = {
    groupId: "nav", status: "approved",
    expectedHashes: Object.fromEntries(bundle.items.map(i => [i.id, i.pairHash])),
    expectedRounds: Object.fromEntries(bundle.items.map(i => [i.id, i.round])),
  };
  const save = payload => saveBundleGroupDecision("demo", "run", payload, root);
  const decide = (id, patch) => saveBundleDecision("demo", "run", id, patch, root);
  const load = () => loadBundle("demo", "run", root);
  const feedback = () => JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", "feedback", "demo", "--json"], {
    env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8",
  })).bundles[0];
  const read = name => JSON.parse(fs.readFileSync(path.join(bundle.dir, name), "utf8"));
  const snapshot = () => ["decisions.json", "_rounds.json"].map(name => {
    const file = path.join(bundle.dir, name);
    return [fs.statSync(file).ino, fs.readFileSync(file, "utf8")];
  });
  return { root, src, spec, push, apply, save, decide, load, feedback, read, snapshot };
}

function undo({ appliedAt, previousDecisions }) {
  return {
    mode: "restore", appliedAt,
    entries: previousDecisions.map(({ pairHash, round, ...prev }) => ({
      ...prev, expectedPairHash: pairHash, expectedRound: round,
    })),
  };
}

async function httpFixture(t, options) {
  const f = fixture(t, options);
  const { server } = createStudioServer({ projectsDir: f.root, config: { portfolioPath: path.join(f.root, "registry") } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = async (payload, expectedStatus = 200) => {
    const response = await fetch(origin + "/api/projects/demo/bundles/run/group-decision", {
      method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(payload),
    });
    const body = await response.json();
    assert.equal(response.status, expectedStatus, body.error);
    assert.equal(body.ok, expectedStatus === 200);
    if (!body.ok) assert.ok(body.error);
    return body;
  };
  const conflict = async (payload, code, details = {}) => {
    const before = f.snapshot();
    const body = await post(payload, 409);
    assert.equal(body.code, code);
    for (const [key, value] of Object.entries(details)) assert.deepEqual(body[key], value);
    assert.deepEqual(f.snapshot(), before);
  };
  return { ...f, origin, post, conflict };
}

test("HTTP approval binds and reads only selected members, broadcasts a snapshot and promotes only those baselines", async t => {
  const { origin, post, apply, feedback } = await httpFixture(t);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(origin + "/api/events", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  delete apply.expectedHashes.c;
  const result = await post({ ...apply, excludeIds: ["c"] });
  assert.deepEqual([result.groupId, result.status, result.appliedIds, result.excludedIds], ["nav", "approved", ["a", "b"], ["c"]]);
  assert.ok(!("bundle" in result));
  const { items, counts } = result.state.projects[0].bundles[0];
  assert.deepEqual([counts.approved, counts.unread], [2, 1]);
  for (const item of items.slice(0, 2)) {
    assert.equal(item.decision, "approved");
    assert.equal(item.decisionHash, apply.expectedHashes[item.id]);
    assert.equal(item.decisionRound, 2);
    assert.equal(item.updatedAt, result.appliedAt);
    assert.equal(item.unread, false);
    assert.ok(item.lastSeenAt);
  }
  assert.equal(items[0].selectedVariant, "blue");
  assert.deepEqual([items[2].decision, items[2].decisionHash, items[2].unread], ["pending", null, true]);
  let frames = "";
  while (!frames.includes('"reason":"bundle_group_decision"') || !frames.endsWith("\n\n")) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    frames += value;
  }
  const snapshot = frames.split("\n\n").findLast(frame => frame.startsWith("event: snapshot\n"));
  assert.deepEqual(JSON.parse(snapshot.split("\ndata: ")[1]), result.state);
  abort.abort();
  const cli = feedback();
  assert.deepEqual(cli.eligibleBaselinePromotions.map(i => i.id), ["a", "b"]);
  assert.deepEqual(cli.verifiedGroups, [
    { id: "nav", label: "Header", viewport: "desktop", browser: "webkit", itemIds: ["a", "b", "c"], verified: true },
  ]);
  const restored = await post(undo(result));
  assert.deepEqual(restored.restoredIds, ["a", "b"]);
  assert.equal(restored.state.projects[0].bundles[0].counts.pending, 3);
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

test("needs_changes preserves individual notes, deduplicates membership and ignores unknown IDs", t => {
  const { spec, push, apply, save, decide } = fixture(t);
  spec.chromeGroups[0].itemIds.push("b", "gone", "a");
  push();
  decide("a", { comment: "First" });
  decide("b", { comment: "Second" });
  const result = save({ ...apply, status: "needs_changes", excludeIds: ["c", "c"] });
  assert.deepEqual(result.appliedIds, ["a", "b"]);
  assert.deepEqual(result.excludedIds, ["c"]);
  assert.deepEqual(result.bundle.items.map(i => [i.decision, i.comment, i.unread]), [
    ["needs_changes", "First", false], ["needs_changes", "Second", false], ["pending", "", true],
  ]);
});

test("unverified, missing, stale, empty and malformed batches leave both files intact", async t => {
  const { post, apply, conflict, snapshot } = await httpFixture(t);
  for (const groupId of ["hint", "unknown", "absent", undefined]) {
    await conflict({ ...apply, groupId }, "UNVERIFIED_GROUP");
  }
  await conflict({ ...apply, expectedHashes: { ...apply.expectedHashes, b: "old" } }, "STALE_ITEM", { staleItemIds: ["b"] });
  await conflict({ ...apply, expectedHashes: undefined }, "STALE_ITEM", { staleItemIds: ["a", "b", "c"] });
  await conflict({ ...apply, expectedRounds: { a: 1, c: 1 } }, "STALE_ITEM", { staleItemIds: ["a", "c"] });
  const before = snapshot();
  for (const patch of [{ excludeIds: ["a", "b", "c"] }, { excludeIds: "a" }, { status: "ok" }, { mode: "restore", entries: [] }]) {
    await post({ ...apply, ...patch }, 400);
  }
  assert.deepEqual(snapshot(), before);
});

test("approval rejects all invalid captures before any writes, while requesting changes stays available", async t => {
  const { conflict, post, apply } = await httpFixture(t, { invalid: true });
  await conflict(apply, "INVALID_CAPTURE", { invalidItemIds: ["b", "c"] });
  const result = await post({ ...apply, status: "needs_changes", comment: "Recapture" });
  assert.equal(result.state.projects[0].bundles[0].counts.needsChanges, 3);
});

test("undo restores the prior decision exactly and removes new entries from both mirrored files", t => {
  configureLegacyDecisions(t);
  const { decide, save, apply, read } = fixture(t, { legacy: true });
  decide("a", { status: "rejected", comment: "Prior note", variant: "red" });
  const prior = read("decisions.json").decisions;
  const result = save({ ...apply, status: "needs_changes", comment: "Batch note" });
  assert.deepEqual(result.previousDecisions[0], {
    itemId: "a", hadEntry: true, ...prior.a, pairHash: apply.expectedHashes.a, round: 2,
  });
  assert.deepEqual(result.previousDecisions[1], {
    itemId: "b", hadEntry: false, status: "pending", variant: "A", comment: "",
    decisionHash: null, decisionRound: null, updatedAt: null, pairHash: apply.expectedHashes.b, round: 2,
  });
  assert.ok(result.bundle.items.every(i => i.comment === "Batch note"));
  const rounds = read("_rounds.json");
  const restored = save(undo(result));
  assert.deepEqual(restored.restoredIds, ["a", "b", "c"]);
  assert.deepEqual(restored.bundle.items.map(i => i.decision), ["rejected", "pending", "pending"]);
  assert.deepEqual(read("decisions.json").decisions, prior);
  assert.deepEqual(read("legacy-decisions.json").decisions, prior);
  assert.deepEqual(read("_rounds.json"), rounds);
});

test("undo rejects a newer edit on one device without rolling back any other member", async t => {
  const { conflict, apply, decide, post, load } = await httpFixture(t);
  const result = await post(apply);
  t.mock.method(Date, "now", () => Date.parse(result.appliedAt));
  const edited = decide("b", { comment: "Newer device note" });
  assert.ok(edited.items[1].updatedAt > result.appliedAt);
  await conflict(undo(result), "CONCURRENT_CHANGE", { changedItemIds: ["b"] });
  assert.deepEqual(load().items, edited.items);
});

test("undo keeps an older approval stale even when the batch temporarily replaced it", t => {
  const { apply, decide, push, src, save, feedback } = fixture(t);
  decide("a", { status: "approved", comment: "Old round" });
  fs.writeFileSync(path.join(src, "a.png"), "replacement");
  const changed = push().items[0];
  assert.equal(changed.staleDecision.status, "approved");
  const result = save({
    groupId: "nav", status: "pending", comment: "", excludeIds: ["b", "c"],
    expectedHashes: { a: changed.pairHash },
  });
  assert.equal(result.previousDecisions[0].decisionHash, apply.expectedHashes.a);
  assert.equal(result.bundle.items[0].comment, "");
  const restore = undo(result);
  delete restore.entries[0].expectedRound;
  const restored = save(restore).bundle.items[0];
  assert.deepEqual(restored.staleDecision, changed.staleDecision);
  assert.equal(restored.decision, "pending");
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

test("undo preserves staleness for timestamp-less legacy decisions and guards restore against bypasses", async t => {
  const { src, push, save, load, feedback } = fixture(t);
  fs.writeFileSync(path.join(load().dir, "decisions.json"), JSON.stringify({ decisions: { a: { status: "approved" } } }));
  fs.writeFileSync(path.join(src, "a.png"), "replacement-r2");
  const before = push().items[0];
  assert.equal(before.decision, "pending");
  assert.equal(before.staleDecision.status, "approved");

  const applied = save({
    groupId: "nav", status: "needs_changes", comment: "Batch adjust", excludeIds: ["b", "c"],
    expectedHashes: { a: before.pairHash },
  });
  const restored = save(undo(applied)).bundle.items[0];
  assert.equal(restored.decision, "pending");
  assert.equal(restored.staleDecision.status, "approved");
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);

  // Missing appliedAt is rejected with 400
  const missingTs = undo(applied);
  delete missingTs.appliedAt;
  assert.throws(() => save(missingTs), err => err.statusCode === 400);

  // Restoring approved onto an invalid capture is rejected with 409 INVALID_CAPTURE
  const { conflict, apply } = await httpFixture(t, { invalid: true });
  await conflict({
    mode: "restore",
    appliedAt: new Date().toISOString(),
    entries: [{ itemId: "b", status: "approved", expectedPairHash: apply.expectedHashes.b }],
  }, "INVALID_CAPTURE", { invalidItemIds: ["b"] });
  assert.equal(load().items[0].decision, "pending");
});

test("undo requires each original comparison and rejects missing members and changed rounds", async t => {
  const { conflict, post, apply, src, spec, push } = await httpFixture(t);
  const result = await post(apply);
  const stale = undo(result);
  stale.entries[1].expectedRound--;
  delete stale.entries[2].expectedPairHash;
  await conflict(stale, "STALE_ITEM", { staleItemIds: ["b", "c"] });
  fs.writeFileSync(path.join(src, "b.png"), "new capture");
  spec.items.pop();
  push();
  await conflict(undo(result), "STALE_ITEM", { staleItemIds: ["b", "c"] });
});
