import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, loadBundle, saveBundleDecision, setBundleItemSeen } from "../packages/core/bundles.mjs";
import { settleProject } from "../packages/core/settle.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function write(dir, name, value) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value));
  return file;
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-regression-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, "data"), src = path.join(temp, "input");
  createProject({ id: "demo" }, root);
  write(src, "a.png", png(4));
  write(src, "b.png", png(4));
  const item = { id: "card", beforeImage: "a.png", afterImage: "b.png", eval: { diffPct: 0 } };
  const spec = { schemaVersion: 2, id: "check", kind: "regression", items: [item] };
  const push = opts => {
    write(src, "review-bundle.json", spec);
    return importBundle("demo", src, opts, root);
  };
  const decide = (patch, id = item.id) => saveBundleDecision("demo", spec.id, id, patch, root);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", ...args, "--project", "demo"], {
    env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8",
  }));
  const feedback = () => cli("feedback", "--json").bundles[0];
  return { root, src, spec, item, push, decide, cli, feedback };
}

for (const part of ["beforeImage", "afterImage", "ariaFindings", "captureStatus"]) {
  test(`changing ${part} invalidates only the old approval and blocks settlement`, t => {
    const { root, src, spec, item, push, decide, feedback } = fixture(t);
    const first = push();
    const old = first.items[0];
    assert.match(old.pairHash, /^[a-f0-9]{64}$/);
    decide({ status: "approved", expectedRound: 1, expectedPairHash: old.pairHash });
    const sidecar = () => fs.readFileSync(path.join(first.dir, "decisions.json"));
    const saved = sidecar();
    spec.runId = "retry";
    item.title = "Changed metadata";
    item.agentNote = "Retry";
    const retry = push().items[0];
    assert.deepEqual([retry.round, retry.decision, retry.decisionHash], [1, "approved", old.pairHash]);
    if (part === "ariaFindings") item.eval.ariaFindings = [{ severity: "high", before: "Search", after: "" }];
    else if (part === "captureStatus") item.eval.captureStatus = "retried";
    else write(src, item[part], png(4, 1));
    const next = push();
    assert.deepEqual(sidecar(), saved);
    const changed = next.items[0];
    assert.notEqual(changed.pairHash, old.pairHash);
    assert.deepEqual([changed.round, changed.decision, changed.unread, next.counts.stale], [2, "pending", true, 1]);
    assert.deepEqual(changed.staleDecision, {
      status: "approved", variant: "A", comment: "", updatedAt: retry.updatedAt, round: 1, decisionHash: old.pairHash,
    });
    setBundleItemSeen("demo", "check", "card", false, root);
    assert.equal(settleProject("demo", {}, root).bundlesArchived, 0);
    const result = feedback();
    assert.deepEqual(result.eligibleBaselinePromotions, []);
    assert.equal(result.decided[0].decisionValid, false);
    assert.deepEqual(result.decided[0].staleDecision, changed.staleDecision);
    decide({ status: "approved", expectedRound: 2, expectedPairHash: changed.pairHash });
    assert.equal(settleProject("demo", {}, root).bundlesArchived, 1);
  });
}

test("legacy rejection uses its timestamp, and autosaving a comment cannot revive it", t => {
  const { src, push, decide } = fixture(t);
  write(src, "decisions.json", { decisions: { card: { status: "rejected", comment: "Adjust" } } });
  assert.equal(push().items[0].decision, "rejected");
  write(src, "b.png", png(4, 1));
  const changed = push().items[0];
  assert.deepEqual([changed.staleDecision.status, changed.comment, changed.decision], ["rejected", "Adjust", "pending"]);
  const afterComment = decide({ comment: "Edited" }).items[0];
  assert.equal(afterComment.decision, "pending");
  assert.equal(afterComment.comment, "Edited");
  assert.equal(afterComment.staleDecision.status, "rejected");
  assert.equal(afterComment.unread, true);
});

test("stale client autosave with old status is rejected with 409 and comment-only keeps stale context", t => {
  const { root, src, push, decide, feedback } = fixture(t);
  const first = push();
  decide({ status: "approved", expectedRound: 1, expectedPairHash: first.items[0].pairHash });
  write(src, "b.png", png(4, 1));
  const next = push();
  assert.equal(next.items[0].decision, "pending");
  assert.equal(next.items[0].staleDecision.status, "approved");

  // Repro: stale client tab holding r1 sends { status: "approved", comment } without expectedPairHash.
  assert.throws(
    () => decide({ status: "approved", comment: "Typing while r2 arrived" }),
    err => err.statusCode === 409 && err.code === "STALE_ITEM",
  );
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 0);
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);

  // Comment-only autosave persists the note without re-affirming the stale approval or clearing unread/staleDecision.
  const commented = decide({ comment: "Typing while r2 arrived" }).items[0];
  assert.equal(commented.decision, "pending");
  assert.equal(commented.comment, "Typing while r2 arrived");
  assert.equal(commented.unread, true);
  assert.equal(commented.staleDecision.status, "approved");
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 0);
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

test("design bundles stay excluded from eligibleBaselinePromotions", t => {
  const { spec, push, decide, feedback } = fixture(t);
  spec.kind = "design";
  const b = push();
  decide({ status: "approved", expectedRound: 1, expectedPairHash: b.items[0].pairHash });
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

test("HTTP conflicts leave decisions and read state intact", async t => {
  const { root, spec, push } = fixture(t);
  spec.items.push({ id: "broken", baselineState: "capture_error" }, { id: "absent", baselineState: "missing" });
  const bundle = push();
  assert.equal(bundle.counts.captureError, 2);
  const { server } = createStudioServer({ projectsDir: root, config: { portfolioPath: path.join(root, "registry") } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const state = await (await fetch(origin + "/api/state")).json();
  assert.equal(state.projects[0].counts.pendingDesign, 2);
  assert.equal(state.hq.companies[0].counts.designPending, 2);
  assert.match(state.hq.companies[0].nextDeepLink, /item=broken/);
  const post = patch => fetch(origin + "/api/projects/demo/bundles/check/decision", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ itemId: "card", status: "approved", ...patch }),
  });
  const read = () => ["_rounds.json", "decisions.json"].map(name => fs.readFileSync(path.join(bundle.dir, name)));
  const saved = read();
  for (const patch of [{ expectedPairHash: "old" }, { expectedRound: 2 }, { itemId: "broken" }, { itemId: "absent" }]) {
    const response = await post(patch);
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.ok(body.error);
    assert.equal(body.code, patch.itemId ? "INVALID_CAPTURE" : "STALE_ITEM");
    assert.deepEqual(read(), saved);
  }
  const ok = await post({ expectedPairHash: bundle.items[0].pairHash, expectedRound: 1 });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).state.projects[0].bundles[0].counts.approved, 1);
});

test("only regression hides clean zero-diff cases, retaining all actionable signals", t => {
  const { spec, item, push, decide, root } = fixture(t);
  delete spec.kind;
  assert.equal(push().items[0].unchanged, false);
  spec.source = "vrt";
  spec.items.push(...[
    { ariaFindings: [{ severity: "warning" }] }, { domFindings: [{ severity: "medium" }] },
    { rubrics: { contrast: false } }, { rubrics: [{ score: 0.5 }] }, { status: "review" },
    { status: "pass", scores: { verdict: "warning" } }, { diffPct: null }, { diffPct: "" },
  ].map((extra, i) => ({ ...item, id: "signal-" + i, eval: { diffPct: 0, ...extra } })));
  spec.items.push({ ...item, id: "new", beforeImage: null }, { ...item, id: "variant", beforeImage: null, variants: [{}] });
  const b = push();
  assert.equal(b.kind, "regression");
  assert.deepEqual(b.items.slice(-2).map(i => i.baselineState), ["new", "existing"]);
  assert.deepEqual([b.counts.pending, b.counts.unchanged], [10, 1]);
  assert.equal(decide({ comment: "Look" }).counts.unchanged, 0);
  spec.items = [item];
  item.eval = { scores: { pixelDiffPct: 0 }, ariaFindings: [{ severity: "info" }] };
  push();
  assert.equal(decide({ status: "pending", comment: "" }).counts.pending, 0);
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 1);
});

test("kind override is staged, feedback promotes only read, hash-bound approvals outside cross-browser runs", t => {
  const { src, root, spec, cli, decide, feedback } = fixture(t);
  spec.kind = "design";
  spec.runId = "run-1";
  spec.run = { axis: "baseline", producer: "visual-engine", ignored: "private" };
  const file = write(src, "review-bundle.json", spec);
  const submit = () => cli("import-bundle", "--dir", src, "--kind", "regression");
  submit();
  assert.equal(JSON.parse(fs.readFileSync(file)).kind, "design");
  const current = decide({ status: "approved" }).items[0];
  const b = feedback();
  assert.deepEqual([b.kind, b.runId, b.run], ["regression", "run-1", { axis: "baseline", producer: "visual-engine" }]);
  assert.deepEqual(b.eligibleBaselinePromotions, b.decided);
  const [p] = b.eligibleBaselinePromotions;
  assert.deepEqual([p.pairHash, p.decisionHash, p.decisionValid, p.round, p.baselinePromotionEligible],
    [current.pairHash, current.pairHash, true, 1, true]);
  assert.deepEqual([p.beforeImage, p.afterImage, p.baselineState], ["a.png", "b.png", "existing"]);
  setBundleItemSeen("demo", "check", "card", true, root);
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 0);
  setBundleItemSeen("demo", "check", "card", false, root);
  spec.run.axis = "cross_browser";
  write(src, "review-bundle.json", spec);
  submit();
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

// Small independent PNG writer for disposable RGB and RGBA screenshots.
function png(width, header = 0, body = 0, channels = 3) {
  function chunk(type, payload) {
    const data = Buffer.concat([Buffer.from(type), payload]);
    let crc = -1;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const block = Buffer.alloc(data.length + 8);
    block.writeUInt32BE(payload.length);
    data.copy(block, 4);
    block.writeUInt32BE(~crc >>> 0, block.length - 4);
    return block;
  }
  const info = Buffer.alloc(13);
  info.writeUInt32BE(width);
  info.writeUInt32BE(4, 4);
  info[8] = 8;
  info[9] = ({ 1: 0, 3: 2, 4: 6 })[channels];
  const raw = Buffer.alloc((1 + width * channels) * 4);
  raw[1] = header;
  raw[raw.length - 1] = body;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", info),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("upgrading a legacy round hash preserves an identical pair and its legacy approval", t => {
  const { src, push, feedback } = fixture(t);
  write(src, "a.png", png(4));
  write(src, "b.png", png(4, 1));
  write(src, "decisions.json", { card: "approved" });
  const { dir } = push();
  write(dir, "_rounds.json", { items: { card: { round: 1, hash: "old-candidate-only-digest" } } });
  const { items: [card] } = push();
  assert.deepEqual([card.round, card.unread, card.decision], [1, false, "approved"]);
  assert.deepEqual(feedback().eligibleBaselinePromotions, []);
});

test("a mixed regression settles after the actionable items are approved", t => {
  const { root, spec, item, push, decide } = fixture(t);
  spec.items = Array.from({ length: 8 }, (_, i) => ({ ...item, id: String(i), eval: { diffPct: i < 5 ? 0 : 1 } }));
  const { counts } = push();
  assert.deepEqual([counts.pending, counts.unchanged], [3, 5]);
  for (const id of ["5", "6", "7"]) decide({ status: "approved" }, id);
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 1);
});
