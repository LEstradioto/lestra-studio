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

const empty = { eliminated: [], favorite: null, blind: true, noneChosen: false };

function fixture(t, kind = "arena", schemaVersion = 2) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-arena-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data");
  const src = path.join(tmp, "source");
  fs.mkdirSync(src);
  createProject({ id: "demo" }, root);
  const spec = {
    id: "run", schemaVersion, kind,
    items: [
      { id: "hero", variants: ["red", "green", "blue"].map(id => ({ id, afterImage: id + ".png" })) },
      { id: "nav", variants: [{ id: "only" }] },
      { id: "card", afterImage: "card.png" },
    ],
    chromeGroups: [{ id: "header", verified: true, itemIds: ["hero"] }],
  };
  const push = () => {
    fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify(spec));
    return importBundle("demo", src, {}, root);
  };
  const { dir } = push();
  const load = () => loadBundle("demo", "run", root);
  const save = (patch, id = "hero") => saveBundleDecision("demo", "run", id, patch, root).items.find(i => i.id === id);
  const read = (name = "decisions.json") => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const snapshot = () => ["decisions.json", "_rounds.json"].map(name => {
    const file = path.join(dir, name);
    return [fs.statSync(file).ino, fs.readFileSync(file, "utf8")];
  });
  const feedback = () => JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", "feedback", "demo", "--json"], {
    env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8",
  })).bundles[0];
  return { root, dir, src, spec, push, load, save, read, snapshot, feedback };
}

async function httpFixture(t) {
  const f = fixture(t);
  const { server } = createStudioServer({ projectsDir: f.root, config: { portfolioPath: path.join(f.root, "registry") } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = async (patch, status = 200) => {
    const response = await fetch(origin + "/api/projects/demo/bundles/run/decision", {
      method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ itemId: "hero", ...patch }),
    });
    const body = await response.json();
    assert.equal(response.status, status, body.error);
    assert.equal(body.ok, status === 200);
    if (!body.ok) assert.ok(body.error);
    return body;
  };
  return { ...f, origin, post };
}

test("only Arena and multi-variant items expose triage, with no sidecar defaults", t => {
  const { save, load, spec, push, read, feedback } = fixture(t, "design");
  assert.deepEqual(load().items.map(i => i.arena), [{ ...empty, blind: false }, null, null]);
  save({ status: "approved" }, "nav");
  save({ comment: "Check" }, "card");
  save({ status: "pending" });
  for (const entry of Object.values(read().decisions)) assert.ok(!("arena" in entry));
  assert.ok(feedback().decided.every(i => !("arena" in i)));
  spec.kind = "arena";
  assert.deepEqual(push().items.map(i => i.arena), [empty, empty, empty]);
  save({ arena: { favorite: "blue" } });
  assert.ok(!("blind" in read().decisions.hero.arena));
  save({ arena: { favorite: null } });
  assert.ok(!("arena" in read().decisions.hero));
  save({ arena: { blind: true } });
  spec.kind = "design";
  assert.equal(push().items[0].arena.blind, true);
});

test("HTTP persists triage and broadcasts the same full snapshot on every change", async t => {
  const { origin, post, load, read } = await httpFixture(t);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = await fetch(origin + "/api/events", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  async function nextDecision() {
    let frames = "";
    while (!frames.includes('"reason":"bundle_decision"') || !frames.endsWith("\n\n")) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      frames += value;
    }
    const snapshot = frames.split("\n\n").findLast(frame => frame.startsWith("event: snapshot\n"));
    return JSON.parse(snapshot.split("\ndata: ")[1]);
  }
  const first = load().items[0];
  const expected = { ...empty, eliminated: ["red"], favorite: "blue", blind: false };
  const patches = [
    [{ arena: { eliminated: ["red", "red"], favorite: "blue", blind: false } }, expected],
    [{ status: "rejected", expectedPairHash: first.pairHash, expectedRound: first.round, arena: { noneChosen: true } },
      { ...expected, favorite: null, noneChosen: true }],
  ];
  for (const [patch, arena] of patches) {
    const { state } = await post(patch);
    assert.deepEqual(await nextDecision(), state);
    const item = state.projects[0].bundles[0].items[0];
    assert.equal(item.decision, patch.status ?? "pending");
    assert.deepEqual(item.arena, arena);
    assert.deepEqual(load().items[0].arena, arena);
    assert.deepEqual(read().decisions.hero.arena, arena);
  }
  abort.abort();
});

test("a favorite, elimination, approval and reopening reconcile the current triage", t => {
  const { save, read } = fixture(t);
  save({ status: "rejected", arena: { eliminated: ["green", "blue"], noneChosen: true } });
  const favorite = save({ arena: { favorite: "green" } });
  assert.deepEqual(favorite.arena, { ...empty, eliminated: ["blue"], favorite: "green" });
  assert.equal(favorite.decision, "rejected");
  assert.deepEqual(save({ arena: { eliminated: ["green"] } }).arena, { ...empty, eliminated: ["green"] });
  assert.deepEqual(save({ arena: { eliminated: ["green"], favorite: "green" } }).arena, { ...empty, favorite: "green" });
  save({ arena: { noneChosen: true, eliminated: ["blue", "green"] } });
  const approved = save({ status: "approved", variant: "blue" });
  assert.deepEqual(approved.arena, { ...empty, eliminated: ["green"] });
  assert.equal(approved.selectedVariant, "blue");
  assert.deepEqual(save({ comment: "Keep it" }).arena, approved.arena);
  assert.equal(save({ status: "pending", arena: { noneChosen: true } }).arena.noneChosen, true);
  assert.deepEqual(save({ status: "pending" }).arena, approved.arena);
  save({ arena: { eliminated: [] } });
  assert.ok(!("arena" in read().decisions.hero));
});

test("invalid patches reject unknown IDs, references and malformed values without writing", async t => {
  const { spec, push, post, save, snapshot } = await httpFixture(t);
  spec.items[0].variants.push({ id: "before" }, { id: "anchor" }, { id: "__before__" });
  push();
  save({ arena: { favorite: "red" } });
  const before = snapshot();
  const invalid = [
    null, false, [], "blue", { blind: null }, { blind: 1 }, { noneChosen: "false" }, { noneChosen: null },
    { eliminated: "red" }, { eliminated: null }, { eliminated: [1] }, { favorite: ["red"] },
    ...["before", "anchor", "__before__", "missing"].flatMap(id => [{ favorite: id }, { eliminated: ["red", id] }]),
  ];
  for (const arena of invalid) {
    const result = await post({ status: "approved", arena }, 400);
    assert.equal(result.code, "INVALID_ARENA");
  }
  assert.throws(() => save({ arena: new Date() }), { statusCode: 400, code: "INVALID_ARENA" });
  assert.deepEqual(snapshot(), before);
});

test("triage on r2 preserves stale approval and unread until an explicit, current decision", async t => {
  const { save, src, push, post, load, snapshot, read } = await httpFixture(t);
  const first = save({ status: "approved", variant: "green" });
  fs.writeFileSync(path.join(src, "green.png"), "replacement");
  const changed = push().items[0];
  assert.equal(changed.round, 2);
  assert.equal(changed.staleDecision.status, "approved");
  const rounds = read("_rounds.json");
  for (const arena of [{ blind: false }, { favorite: "red" }, { eliminated: ["green"] }]) {
    await post({ arena, expectedPairHash: changed.pairHash, expectedRound: 2 });
    const item = load().items[0];
    assert.deepEqual(item.staleDecision, changed.staleDecision);
    assert.equal(item.decisionHash, first.pairHash);
    assert.equal(item.decision, "pending");
    assert.equal(item.unread, true);
    assert.deepEqual(read("_rounds.json"), rounds);
  }
  const before = snapshot();
  const reject = { status: "rejected", arena: { noneChosen: true } };
  for (const extra of [{}, { expectedPairHash: first.pairHash }, { expectedPairHash: changed.pairHash, expectedRound: 1 }]) {
    assert.equal((await post({ ...reject, ...extra }, 409)).code, "STALE_ITEM");
  }
  assert.equal((await post({ ...reject, status: ["approved"] }, 400)).code, "INVALID_DECISION");
  assert.deepEqual(snapshot(), before);
  await post({ ...reject, expectedPairHash: changed.pairHash, expectedRound: 2 });
  const current = load().items[0];
  assert.deepEqual([current.decision, current.decisionHash, current.staleDecision, current.unread],
    ["rejected", changed.pairHash, null, false]);
  assert.deepEqual(current.arena, { ...empty, blind: false, eliminated: ["green"], noneChosen: true });
});

test("v1 timestamp-less stale decisions stay stale and removed variants disappear on reimport", t => {
  configureLegacyDecisions(t);
  const { dir, spec, save, push, read } = fixture(t, "arena", 1);
  fs.writeFileSync(path.join(dir, "decisions.json"), JSON.stringify({ hero: "approved" }));
  spec.items[0].variants.push({ id: "yellow", afterImage: "yellow.png" });
  const r2 = push().items[0];
  assert.equal(r2.staleDecision.status, "approved");
  const item = save({ arena: { favorite: "yellow", eliminated: ["blue", "green"] } });
  assert.deepEqual(item.staleDecision, r2.staleDecision);
  assert.equal(item.updatedAt, null);
  assert.equal(item.unread, true);
  assert.deepEqual(read("legacy-decisions.json"), read());
  spec.items[0].variants.splice(2);
  assert.deepEqual(push().items[0].arena, { ...empty, eliminated: ["green"] });
  save({ comment: "After reimport" });
  assert.deepEqual(read().decisions.hero.arena, { favorite: null, eliminated: ["green"], noneChosen: false });
});

test("feedback reports pending triage, ignores blind-only saves and never promotes Arena approvals", t => {
  const { save, feedback } = fixture(t);
  save({ arena: { favorite: "blue" } });
  save({ arena: { eliminated: ["only"] } }, "nav");
  save({ arena: { blind: false } }, "card");
  const pending = feedback().decided;
  assert.deepEqual(pending.map(i => [i.id, i.decision, i.arena]), [
    ["hero", "pending", { ...empty, favorite: "blue" }],
    ["nav", "pending", { ...empty, eliminated: ["only"] }],
  ]);
  save({ arena: { noneChosen: true } }, "card");
  save({ status: "approved", variant: "blue" });
  const cli = feedback();
  assert.equal(cli.decided[0].decisionValid, true);
  assert.equal(cli.decided[0].baselinePromotionEligible, false);
  assert.deepEqual(cli.decided[2].arena, { ...empty, blind: false, noneChosen: true });
  assert.deepEqual(cli.eligibleBaselinePromotions, []);
});

test("verified group approval and undo preserve individual triage", t => {
  const { save, root, read } = fixture(t, "design");
  const first = save({ arena: { eliminated: ["red", "blue"], noneChosen: true } });
  const before = read().decisions;
  const group = patch => saveBundleGroupDecision("demo", "run", patch, root);
  const result = group({ groupId: "header", status: "approved", expectedHashes: { hero: first.pairHash } });
  assert.deepEqual(result.bundle.items[0].arena, { ...empty, blind: false, eliminated: ["blue"] });
  group({ mode: "restore", appliedAt: result.appliedAt, entries: result.previousDecisions.map(entry => ({
    ...entry, expectedPairHash: entry.pairHash, expectedRound: entry.round,
  })) });
  assert.deepEqual(read().decisions, before);
});
