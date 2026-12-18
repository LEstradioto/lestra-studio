import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, loadBundle, saveBundleBatchDecision, saveBundleDecision } from "../packages/core/bundles.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { compareVisualPair } from "../packages/visual-engine/src/compare.mjs";
import { importLegacyBaselines } from "../packages/visual-engine/src/baselines.mjs";
import { encodePng } from "../packages/visual-engine/src/png.mjs";
import {
  captureScenarioEntry, loadVisualConfig, runVisualSuite, computeSsim, computePerceptualHash,
  comparePerceptualHash, evaluateSmartPass,
} from "../packages/visual-engine/src/index.mjs";

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-metrics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir, name, data) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
  return file;
}

function cli(root, ...args) {
  return JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", ...args, "--json"], {
    env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8",
  }));
}

function fixture(t) {
  const dir = workspace(t), root = path.join(dir, "data"), src = path.join(dir, "input");
  createProject({ id: "demo" }, root);
  const spec = { id: "run", kind: "regression", items: [
    { id: "a", afterImage: "a.png" }, { id: "b", afterImage: "b.png" },
    { id: "error", baselineState: "capture_error" }, { id: "missing", baselineState: "missing" },
  ] };
  write(src, "a.png", "original");
  write(src, "b.png", "original");
  const push = () => {
    write(src, "review-bundle.json", spec);
    return importBundle("demo", src, {}, root);
  };
  const bundle = push();
  const apply = {
    status: "approved", batchKind: "new_baselines", itemIds: ["a", "b"],
    expectedHashes: Object.fromEntries(bundle.items.map(i => [i.id, i.pairHash])),
    comment: "checked", agentVerdict: "approve", assessmentId: "new_baselines",
  };
  return {
    root, src, spec, push, bundle, apply,
    save: payload => saveBundleBatchDecision("demo", "run", payload, root),
    load: () => loadBundle("demo", "run", root),
    feedback: () => cli(root, "feedback", "--project", "demo"),
  };
}

test("adding routes starts round one and only changed pairs get a previous image", t => {
  const { src, spec, push } = fixture(t);
  write(src, "a.png", "changed");
  for (let i = 0; i < 488; i++) spec.items.push({ id: "route-" + i, afterImage: "b.png" });
  const { dir, items, counts } = push();
  assert.equal(counts.unread, 1);
  assert.deepEqual([items[0].round, items[0].unread, items[0].previousRound], [2, true, 1]);
  assert.equal(fs.readFileSync(path.join(dir, items[0].previousRoundImage), "utf8"), "original");
  for (const i of items.slice(4)) {
    assert.deepEqual([i.round, i.unread, i.previousRound, i.previousRoundImage], [1, false, null, null]);
  }
});

test("batch rejects missing, invalid, duplicate or stale targets atomically in both modes", t => {
  const { save, apply, bundle, load } = fixture(t);
  const snapshot = () => ["decisions.json", "_rounds.json"].map(name => fs.readFileSync(path.join(bundle.dir, name)));
  const before = snapshot();
  for (const [data, code, statusCode] of [
    [{ itemIds: [] }, "EMPTY_BATCH", 400],
    [{ itemIds: ["a", "absent"] }, "ITEM_NOT_FOUND", 404],
    [{ itemIds: ["a", "a"] }, "INVALID_BATCH", 400],
    [{ expectedHashes: { a: apply.expectedHashes.a } }, "STALE_DECISION", 409],
    [{ itemIds: ["a", "missing"] }, "INVALID_CAPTURE", 400],
    [{ restoreEntries: [{ itemId: "error", status: "approved", expectedHash: apply.expectedHashes.error }], appliedAt: new Date().toISOString() }, "INVALID_CAPTURE", 400],
    [{ restoreEntries: [{ itemId: "a", status: "pending", expectedHash: apply.expectedHashes.a }] }, "INVALID_BATCH", 400],
  ]) {
    assert.throws(() => save({ ...apply, ...data }), { code, statusCode });
    assert.deepEqual(snapshot(), before);
  }
  const { previousStates, appliedAt } = save(apply);
  assert.ok(appliedAt);
  const approved = snapshot();
  write(bundle.dir, "b.png", "drift");
  for (const payload of [apply, { restoreEntries: previousStates, appliedAt }]) {
    assert.throws(() => save(payload), { code: "STALE_DECISION", staleItemIds: ["b"], statusCode: 409 });
    assert.deepEqual(snapshot(), approved);
  }
  assert.equal(load().items[1].decision, "pending");
  const fresh = { ...apply.expectedHashes, b: load().items[1].pairHash };
  const next = save({ ...apply, expectedHashes: fresh, status: "rejected" });
  assert.equal(next.previousStates[1].status, "approved");
  assert.equal(next.previousStates[1].decisionHash, apply.expectedHashes.b);
  save({ restoreEntries: next.previousStates, appliedAt: next.appliedAt });
  assert.equal(load().items[1].decision, "pending");
  assert.equal(load().items[1].staleDecision?.status, "approved");
});

test("batch concurrency guard and lossless undo preserve staleDecision, arena and unread", t => {
  const { root, src, spec, push, save, load } = fixture(t);
  spec.items = [
    { id: "a", afterImage: "a.png", variants: [{ id: "A", afterImage: "a.png" }, { id: "B", afterImage: "b.png" }] },
    { id: "b", afterImage: "b.png" },
  ];
  push();
  const baseRound = load().items[0].round;
  saveBundleDecision("demo", "run", "a", { status: "rejected", comment: "round1-reject", arena: { eliminated: ["A"] } }, root);
  // Advance round on a & b so a has staleDecision (rejected, baseRound) + unread: true, while b has no decision entry + unread: true
  write(src, "a.png", "a-round-next");
  write(src, "b.png", "b-round-next");
  push();
  const before = load();
  assert.equal(before.items[0].staleDecision?.status, "rejected");
  assert.equal(before.items[0].staleDecision?.round, baseRound);
  assert.equal(before.items[0].unread, true);
  assert.equal(before.items[1].unread, true);
  assert.deepEqual(before.items[0].arena?.eliminated, ["A"]);

  const hashes = Object.fromEntries(before.items.map(i => [i.id, i.pairHash]));
  const expectedUpdatedAt = Object.fromEntries(before.items.map(i => [i.id, i.updatedAt ?? null]));

  // Concurrent edit while batch apply is in flight must reject atomically with 409 CONCURRENT_CHANGE.
  saveBundleDecision("demo", "run", "b", { status: "rejected", comment: "concurrent-b" }, root);
  assert.throws(
    () => save({ itemIds: ["a", "b"], expectedHashes: hashes, expectedUpdatedAt, status: "approved" }),
    { code: "CONCURRENT_CHANGE", changedItemIds: ["b"], statusCode: 409 }
  );
  assert.equal(load().items[1].decision, "rejected");
  assert.equal(load().items[1].comment, "concurrent-b");

  // Apply cleanly on both items, then verify concurrent edit blocks Undo without losing the newer rejection.
  const freshAfter = load();
  const applied = save({
    itemIds: ["a", "b"],
    expectedHashes: hashes,
    expectedUpdatedAt: Object.fromEntries(freshAfter.items.map(i => [i.id, i.updatedAt ?? null])),
    status: "approved",
  });
  assert.equal(load().items[0].decision, "approved");
  assert.equal(load().items[0].unread, false);

  saveBundleDecision("demo", "run", "b", { status: "rejected", comment: "logo is broken" }, root);
  assert.throws(
    () => save({ restoreEntries: applied.previousStates, appliedAt: applied.appliedAt }),
    { code: "CONCURRENT_CHANGE", changedItemIds: ["b"], statusCode: 409 }
  );
  assert.equal(load().items[1].decision, "rejected");
  assert.equal(load().items[1].comment, "logo is broken");

  // Clean undo on item a restores staleDecision, decisionRound, arena.eliminated and unread=true.
  const singleApplied = save({
    itemIds: ["a"],
    expectedHashes: { a: hashes.a },
    status: "approved",
  });
  const restored = save({ restoreEntries: [applied.previousStates[0]], appliedAt: singleApplied.appliedAt });
  assert.equal(restored.state.items[0].staleDecision?.status, "rejected");
  assert.equal(restored.state.items[0].staleDecision?.round, baseRound);
  assert.equal(restored.state.items[0].unread, true);
  assert.deepEqual(restored.state.items[0].arena?.eliminated, ["A"]);
});

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

test("batch HTTP guard, validation, SSE, hash binding, Undo and CLI feedback", async t => {
  const { root, apply, feedback, load } = fixture(t);
  saveBundleDecision("demo", "run", "a", { status: "needs_changes", comment: "original" }, root);
  const { server } = createStudioServer({ projectsDir: root, config: { portfolioPath: path.join(root, "registry") } });
  const origin = await listen(t, server);
  async function post(payload, status = 200, headers = {}) {
    const res = await fetch(origin + "/api/projects/demo/bundles/run/batch-decision", {
      method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(payload),
    });
    const result = await res.json();
    assert.equal(res.status, status, result.error);
    return result;
  }
  await post(apply, 403, { origin: "https://example.org" });
  await post(apply, 415, { "content-type": "text/plain" });
  const bad = await post({ ...apply, itemIds: ["a", "error", "missing"] }, 400);
  assert.equal(bad.code, "INVALID_CAPTURE");
  assert.deepEqual(bad.invalidItemIds, ["error", "missing"]);
  const stale = await post({ ...apply, expectedHashes: { a: apply.expectedHashes.a } }, 409);
  assert.equal(stale.code, "STALE_DECISION");
  assert.deepEqual(stale.staleItemIds, ["b"]);
  const signal = AbortSignal.timeout(10000);
  const stream = await fetch(origin + "/api/events", { signal });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const result = await post(apply);
  assert.deepEqual(result.updatedIds, apply.itemIds);
  assert.equal(result.previousStates[0].comment, "original");
  const approved = result.state.projects[0].bundles[0].items.slice(0, 2);
  for (const item of approved) {
    assert.equal(item.decisionHash, apply.expectedHashes[item.id]);
    assert.equal(item.decision, "approved");
  }
  let events = "";
  while (!events.includes('"reason":"bundle_batch_decision"')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    events += value;
  }
  await reader.cancel();
  const first = feedback();
  assert.equal(first.batchDecisions[0].alignedWithAgent, true);
  assert.deepEqual(first.batchDecisions, first.bundles[0].batchDecisions);
  const restore = { restoreEntries: result.previousStates, appliedAt: result.appliedAt };
  const drift = structuredClone(restore);
  drift.restoreEntries[1].expectedHash = "stale";
  assert.equal((await post(drift, 409)).code, "STALE_DECISION");
  assert.equal(load().counts.approved, 2);
  await post(restore);
  assert.deepEqual(load().items.slice(0, 2).map(i => [i.decision, i.comment]), [["needs_changes", "original"], ["pending", ""]]);
  await post({ ...apply, status: "rejected" });
  saveBundleDecision("demo", "run", "a", { comment: "later" }, root);
  const last = feedback();
  assert.ok(last.feedbackRevision > first.feedbackRevision);
  assert.deepEqual(last.batchDecisions.map(e => e.alignedWithAgent), [true, null, false]);
});

test("batch history caps events and target IDs while retaining counts", t => {
  const { spec, push, save, feedback } = fixture(t);
  spec.items = Array.from({ length: 51 }, (_, i) => ({ id: String(i), afterImage: "a.png" }));
  const { dir, items } = push();
  write(dir, "decisions.json", { decisions: {}, batchHistory: Array.from({ length: 50 }, (_, i) => ({ count: i })) });
  save({ itemIds: items.map(i => i.id), expectedHashes: Object.fromEntries(items.map(i => [i.id, i.pairHash])), status: "pending" });
  const events = feedback().batchDecisions;
  assert.equal(events.length, 50);
  assert.equal(events[0].count, 1);
  assert.deepEqual([events[49].count, events[49].truncated, events[49].itemIds.length], [51, true, 50]);
});

test("import-bundle merges agent recommendations safely without changing source", t => {
  const { root, src, spec, push, load } = fixture(t);
  const rec = { id: "new_baselines", kind: "new_baselines", verdict: "approve", label: "New", rationale: "Clean", itemIds: ["a"] };
  spec.agentAssessment = { summary: "Initial", recommendations: [rec, null, { ...rec, itemIds: 1 }] };
  assert.deepEqual(push().agentAssessment.recommendations, [rec]);
  const file = write(root, "assessment.json", { recommendations: [{ ...rec, verdict: "caution" }] });
  cli(root, "import-bundle", "--project", "demo", "--dir", src, "--assessment-file", file, "--assessment", "Check fonts");
  assert.deepEqual(load().agentAssessment, {
    summary: "Check fonts", source: "agent", recommendations: [{ ...rec, verdict: "caution", source: "agent" }],
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(src, "review-bundle.json"))), spec);
});

function image(width = 64, height = 64) {
  return { width, height, rgba: new Uint8Array(width * height * 4).fill(255) };
}

test("windowed SSIM and low-frequency hash distinguish structure and penalize dimensions", () => {
  const a = image(), b = image();
  for (let i = 0; i < 32 * 64; i++) b.rgba.fill(0, i * 4, i * 4 + 3);
  assert.equal(computeSsim(a, a), 1);
  assert.ok(computeSsim(a, b) < 0.9);
  assert.equal(computeSsim(a, image(64, 32)), 0.5);
  const hash = computePerceptualHash(a);
  assert.match(hash, /^[a-f0-9]{16}$/);
  assert.deepEqual(comparePerceptualHash(hash, hash), { distance: 0, similarity: 1 });
  assert.ok(comparePerceptualHash(hash, computePerceptualHash(b)).similarity < 1);
  assert.equal(comparePerceptualHash("0000000000000000", "ffffffffffffffff").distance, 64);
});

test("default anti-alias tolerance only suppresses intermediate edge shades and honors zero", () => {
  const beforePng = image(), afterPng = image();
  for (const img of [beforePng, afterPng]) img.rgba.set([0, 0, 0, 255, 100, 100, 100]);
  afterPng.rgba.fill(140, 4, 7);
  const result = compareVisualPair({ beforePng, afterPng });
  assert.equal(result.antiAliasTolerance, 0.12);
  assert.equal(result.rawDiffPixels, 0);
  assert.equal(result.smartPass, false);
  const exact = compareVisualPair({ beforePng, afterPng, antiAliasTolerance: 0 });
  assert.equal(exact.rawDiffPixels, 1);
  assert.equal(exact.totalPixels, 4096);
  assert.equal(exact.smartPass, true);
  assert.ok(exact.confidence > 0 && exact.confidence <= 1);
  assert.equal(exact.ssim, computeSsim(beforePng, afterPng));
  assert.equal(exact.phashSimilarity, comparePerceptualHash(exact.beforeHash, exact.afterHash).similarity);
});

test("Smart Pass blocks DOM style changes, runtime errors and localized contrast clusters", () => {
  const base = {
    rawDiffPct: 1.2, rawDiffPixels: 40, alignedDiffPct: 0.36, sameDimensions: true,
    ssim: 0.995, phashSimilarity: 0.98, nonEdgeDiffPixels: 4, strongNonEdgeDiffPixels: 0, maxTileStrongPixels: 2,
  };
  assert.equal(evaluateSmartPass(base).verdict, "likely_pass");
  assert.equal(evaluateSmartPass(base).smartPass, true);
  for (const change of [
    { rawDiffPct: 0 }, { rawDiffPct: 3.51 }, { ssim: 0.991 }, { phashSimilarity: 0.959 },
    { alignedDiffPct: null, ssim: null }, { sameDimensions: false },
    { stable: false }, { pageErrorsCount: 1 }, { consoleErrorsCount: 1 },
    { maxTileStrongPixels: 17 }, { strongNonEdgeDiffPixels: 2 }, { nonEdgeDiffPixels: 20 },
    ...["text_changed", "added", "removed", "layout_shift", "style_changed"].map(type => ({ domFindings: [{ type, severity: "medium" }] })),
    ...["medium", "high"].map(severity => ({ ariaFindings: [{ severity }] })),
  ]) assert.equal(evaluateSmartPass({ ...base, ...change }).smartPass, false, JSON.stringify(change));

  // Low-contrast muted digit swaps (e.g. #9ca3af on white or #d1d5db on white) must also never Smart Pass.
  for (const [bg, fg] of [[[255, 255, 255], [156, 163, 175]], [[255, 255, 255], [209, 213, 219]], [[17, 24, 39], [75, 85, 99]]]) {
    const aMuted = image(128, 128), bMuted = image(128, 128);
    for (let i = 0; i < aMuted.rgba.length; i += 4) {
      aMuted.rgba.set([...bg, 255], i);
      bMuted.rgba.set([...bg, 255], i);
    }
    for (let y = 20; y < 22; y++) {
      for (let x = 20; x < 22; x++) {
        bMuted.rgba.set([...fg, 255], (y * 128 + x) * 4);
      }
    }
    const mutedCmp = compareVisualPair({ beforePng: aMuted, afterPng: bMuted });
    assert.equal(mutedCmp.smartPass, false, `muted contrast ${fg.join(",")} on ${bg.join(",")} must not Smart Pass`);
  }

  // A small 12px-digit-sized high-contrast change (only 6 pixels, <0.05% diff) must never Smart Pass.
  const beforeDigit = image(128, 128), afterDigit = image(128, 128);
  for (let y = 20; y < 23; y++) {
    for (let x = 20; x < 22; x++) {
      afterDigit.rgba.set([10, 10, 10, 255], (y * 128 + x) * 4);
    }
  }
  const digitCmp = compareVisualPair({ beforePng: beforeDigit, afterPng: afterDigit });
  assert.ok(digitCmp.rawDiffPixels === 6 && digitCmp.strongNonEdgeDiffPixels >= 2);
  assert.equal(digitCmp.smartPass, false);

  // A small solid high-contrast red block (<0.35% of image area) must never Smart Pass.
  const beforePng = image(128, 128), afterPng = image(128, 128);
  for (let y = 16; y < 24; y++) {
    for (let x = 16; x < 24; x++) {
      const k = (y * 128 + x) * 4;
      afterPng.rgba.set([220, 20, 20, 255], k);
    }
  }
  const blockCmp = compareVisualPair({ beforePng, afterPng });
  assert.ok(blockCmp.rawDiffPct < 0.5);
  assert.equal(blockCmp.smartPass, false);
});

test("legacy migration prefers exact IDs, matches normalized routes, skips symlinks and respects dry run", t => {
  const dir = workspace(t), from = path.join(dir, "from"), dest = path.join(dir, "dest");
  const configPath = write(dir, "visual.json", { scenarios: [
    { id: "home", path: "/" }, { id: "thanks", path: "/contracts/thanks" },
    { id: "pay", path: "/pricing" }, { id: "private", path: "/private" }, { id: "FAQ", path: "/help" },
  ] });
  const png = encodePng(2, 2, image(2, 2).rgba);
  const stem = "Route_-contracts-thanks_chromium_desktop";
  for (const name of ["Route_-_chromium_desktop", stem, "pay_chromium_desktop", "FaQ-Chromium-Desktop"]) {
    write(from, name + ".png", png);
  }
  write(from, "Route_-pricing_chromium_desktop.png", "lower priority");
  for (const ext of [".aria.json", ".dom.json"]) write(from, stem + ext, { ok: true });
  const external = write(dir, "elsewhere.png", "outside");
  for (const file of ["private_chromium_desktop.png", "pay_chromium_desktop.dom.json"]) {
    fs.symlinkSync(external, path.join(from, file));
  }
  const args = ["vrt", "import-baselines", "--from", from, "--config", configPath, "--baselines", dest];
  const preview = cli(dir, ...args, "--dry-run");
  assert.deepEqual([preview.totalScenarios, preview.matchedCount, preview.unmatchedCount], [5, 4, 1]);
  assert.equal(fs.existsSync(dest), false);
  const opts = { cwd: dir, fromDir: "from", configPath: "visual.json", baselinesDir: "dest" };
  const result = importLegacyBaselines(opts);
  assert.deepEqual(result.matched, preview.matched);
  assert.deepEqual(result.unmatched, ["private_chromium_desktop"]);
  assert.deepEqual(fs.readFileSync(path.join(dest, "pay_chromium_desktop.png")), png);
  assert.equal(fs.existsSync(path.join(dest, "pay_chromium_desktop.dom.json")), false);
  for (const ext of [".aria.json", ".dom.json"]) {
    assert.equal(JSON.parse(fs.readFileSync(path.join(dest, "thanks_chromium_desktop" + ext))).ok, true);
  }
  const target = write(dest, "home_chromium_desktop.png", "keep");
  const staleAria = write(dest, "home_chromium_desktop.aria.json", { stale: true });
  assert.equal(importLegacyBaselines(opts).skippedCount, 4);
  assert.equal(fs.readFileSync(target, "utf8"), "keep");
  cli(dir, ...args, "--overwrite");
  assert.deepEqual(fs.readFileSync(target), png);
  assert.equal(fs.existsSync(staleAria), false, "overwrite clears stale sidecars when source has none");

  // Non-PNG files and ambiguous route collisions (/a/b vs /a-b) are rejected cleanly.
  const collisionCfg = write(dir, "collision.json", { scenarios: [
    { id: "ab-slash", path: "/a/b" }, { id: "ab-dash", path: "/a-b" }, { id: "bad-png", path: "/bad" },
  ] });
  write(from, "Route_-a-b_chromium_desktop.png", png);
  write(from, "bad-png_chromium_desktop.png", "not-a-png");
  const collisionRes = importLegacyBaselines({ cwd: dir, fromDir: "from", configPath: collisionCfg, baselinesDir: "dest-col" });
  assert.equal(collisionRes.matchedCount, 0);
  assert.equal(collisionRes.ambiguous.length, 2);
  assert.deepEqual(collisionRes.unmatched, ["ab-slash_chromium_desktop", "ab-dash_chromium_desktop", "bad-png_chromium_desktop"]);

  fs.unlinkSync(target);
  fs.symlinkSync(external, target);
  assert.throws(() => importLegacyBaselines({ ...opts, overwrite: true }), /symlink/);
  assert.equal(fs.readFileSync(external, "utf8"), "outside");
});

test("font waits and reducedMotion inherit defaults, respect overrides and validate values", () => {
  const config = { baseUrl: "http://localhost", scenarios: [{ id: "a", path: "/" }] };
  const [entry] = loadVisualConfig(config).entries;
  assert.deepEqual([entry.waitUntil, entry.fontWaitMs, entry.reducedMotion], ["load", 4000, "reduce"]);
  config.scenarios.push({
    id: "b", path: "/b", waitUntil: "domcontentloaded", fontWaitMs: 0, antiAliasTolerance: 0, reducedMotion: "reduce",
  });
  const [a, b] = loadVisualConfig({ ...config, waitUntil: "networkidle", fontWaitMs: 1e8, reducedMotion: "no-preference" }).entries;
  assert.deepEqual([a.waitUntil, a.fontWaitMs, a.reducedMotion, b.waitUntil, b.fontWaitMs, b.antiAliasTolerance, b.reducedMotion],
    ["networkidle", 30000, "no-preference", "domcontentloaded", 0, 0, "reduce"]);
  assert.throws(() => loadVisualConfig({ ...config, waitUntil: "commit" }), /waitUntil/);
  assert.throws(() => loadVisualConfig({ ...config, reducedMotion: "auto" }), /reducedMotion/);
});

test("Chromium blockUrls neutralizes blocked resources without console errors and respects reducedMotion", async t => {
  const { chromium } = await import("playwright");
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    const appErr = req.url === "/app-error" ? '<script>console.error("real app error")</script>' : "";
    res.end(`<!doctype html><head>
      <style>
        .box { height: 60px; background: #1e293b; color: #fff; }
        @media (prefers-reduced-motion: reduce) { .box { height: 240px; } }
      </style>
      <link rel="stylesheet" href="https://blocked.example.test/ping.css">
      <script src="https://blocked.example.test/tracker.js"></script>
    </head><body>
      <main class="box">Carousel</main>
      <img src="https://blocked.example.test/pixel.gif" width="1" height="1" alt="">
      <script>fetch("https://blocked.example.test/beacon").catch(() => {});</script>
      ${appErr}
    </body>`);
  });
  const origin = await listen(t, server);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const cleanNoPref = await captureScenarioEntry(
    { id: "no-pref", url: origin + "/", blockUrls: ["blocked.example.test"], reducedMotion: "no-preference" },
    { browser, sampleDelayMs: 5 }
  );
  assert.equal(cleanNoPref.ok, true, cleanNoPref.error);
  assert.deepEqual(cleanNoPref.consoleErrors, []);
  assert.deepEqual(cleanNoPref.pageErrors, []);
  assert.equal(cleanNoPref.domSnapshot.elements.find(el => el.tag === "main").box.height, 60);

  const reduced = await captureScenarioEntry(
    { id: "reduced", url: origin + "/", blockUrls: ["blocked.example.test"], reducedMotion: "reduce" },
    { browser, sampleDelayMs: 5 }
  );
  assert.equal(reduced.ok, true, reduced.error);
  assert.deepEqual(reduced.consoleErrors, []);
  assert.equal(reduced.domSnapshot.elements.find(el => el.tag === "main").box.height, 240);

  const withAppError = await captureScenarioEntry(
    { id: "app-err", url: origin + "/app-error", blockUrls: ["blocked.example.test"] },
    { browser, sampleDelayMs: 5 }
  );
  assert.equal(withAppError.consoleErrors.length, 1);
  assert.match(withAppError.consoleErrors[0], /real app error/);
});

test("Chromium waits for async stylesheet, then waits for a second font triggered during waitMs", async t => {
  const { chromium } = await import("playwright");
  const fonts = path.resolve("node_modules/playwright-core/lib/vite/traceViewer");
  const font = fs.readFileSync(path.join(fonts, fs.readdirSync(fonts).find(f => f.endsWith(".ttf"))));
  const server = http.createServer((req, res) => {
    if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      return setTimeout(() => res.end('@font-face{font-family:initialFace;src:url(/first.ttf)}main{font-family:initialFace}'), 180);
    }
    if (req.url.endsWith(".ttf")) {
      res.setHeader("Content-Type", "font/ttf");
      return setTimeout(() => res.end(font), 250);
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><link rel="icon" href="data:,">
      <main>Waiting &#xea60;</main><script>
        window.addEventListener("load", () => {
          document.head.insertAdjacentHTML("beforeend", '<link rel="preload" as="style" href="/style.css" onload="this.rel=\\'stylesheet\\'">');
          document.fonts.addEventListener("loadingdone", () => {
            setTimeout(async () => {
              const face = new FontFace("secondFace", "url(/second.ttf)");
              document.fonts.add(face);
              await face.load();
              document.querySelector("main").textContent = "Both fonts loaded";
            }, 50);
          }, { once: true });
        });
      </script>`);
  });
  const origin = await listen(t, server);
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const cap = await captureScenarioEntry({ id: "fonts", url: origin, waitMs: 120 }, { browser, sampleDelayMs: 5 });
  assert.equal(cap.ok, true, cap.error);
  assert.equal(cap.stable, true);
  assert.deepEqual(cap.pageErrors, []);
  assert.equal(cap.domSnapshot.elements.find(el => el.tag === "main").text, "Both fonts loaded");
});

test("runner persists metrics and recommends only clean new captures and Smart Pass pairs", async t => {
  const dir = workspace(t), baselinesDir = path.join(dir, "baselines");
  const rootDir = path.join(dir, "data");
  createProject({ id: "demo" }, rootDir);
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<link rel="icon" href="data:,"><main>Test</main>' +
      (req.url === "/errors" ? '<script>console.error("synthetic")</script>' : ""));
  });
  const baseUrl = await listen(t, server);
  const config = { baseUrl, antiAliasTolerance: 0, scenarios: [
    { id: "clean", path: "/" }, { id: "errors", path: "/errors" },
  ] };
  const opts = { config, rootDir, projectId: "demo", bundleId: "run", baselinesDir, importToStudio: true, sampleDelayMs: 5 };
  const first = (await runVisualSuite(opts)).bundle;
  const [clean, errors] = first.items;
  assert.equal(errors.eval.consoleErrorsCount, 1);
  assert.equal(first.agentAssessment.source, "engine");
  assert.deepEqual(first.agentAssessment.recommendations[0].itemIds, [clean.id]);
  for (const ext of [".dom.json", ".aria.json"]) {
    write(baselinesDir, clean.id + ext, fs.readFileSync(path.join(first.dir, "depois", clean.id + ext)));
  }
  // Subtle edge-only anti-aliasing drift on clean capture qualifies for Smart Pass; runtime errors never do.
  const { decodePng } = await import("../packages/visual-engine/src/png.mjs");
  const { width, height, rgba } = decodePng(fs.readFileSync(path.join(first.dir, clean.afterImage)));
  let nudged = 0;
  for (let y = 1; y < height - 1 && nudged < 2; y++) {
    for (let x = 1; x < width - 1 && nudged < 2; x++) {
      const k = (y * width + x) * 4;
      const c = rgba[k];
      if (c <= 40 || c >= 215) continue;
      let dark = false, light = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const n = rgba[((y + dy) * width + (x + dx)) * 4];
          if (n < c - 20) dark = true;
          if (n > c + 20) light = true;
        }
      }
      if (dark && light) {
        const nextShade = Math.max(25, Math.min(230, c + (c < 140 ? 45 : -45)));
        rgba.fill(nextShade, k, k + 3);
        nudged++;
      }
    }
  }
  assert.ok(nudged > 0, "rendered text should have real anti-aliased edge pixels");
  write(baselinesDir, clean.id + ".png", encodePng(width, height, rgba));
  const nextRun = await runVisualSuite(opts);
  const next = nextRun.bundle;
  const ev = next.items[0].eval;
  assert.deepEqual([ev.smartPass, ev.totalPixels, ev.antiAliasTolerance], [true, width * height, 0]);
  assert.equal(ev.rawDiffPixels, nudged);
  assert.equal(ev.diffPct, ev.rawDiffPct);
  for (const key of ["ssim", "phashSimilarity", "confidence", "alignedDiffPct", "attempts", "httpStatus",
    "pageErrorsCount", "consoleErrorsCount", "colorThreshold"]) assert.ok(Number.isFinite(ev[key]), key);
  assert.equal(next.agentAssessment.recommendations[0].kind, "smart_pass");

  // Diagnostics summarize capture errors, runtime errors, suspected noise, Smart Pass and calibration hints for agents.
  assert.deepEqual(nextRun.diagnostics.smartPassIds, [clean.id]);
  assert.deepEqual(nextRun.diagnostics.suspectedNoiseIds, [clean.id]);
  assert.deepEqual(nextRun.diagnostics.runtimeErrorIds, [errors.id]);
  assert.equal(nextRun.diagnostics.newBaselinesCount, 1);
  assert.equal(nextRun.diagnostics.captureErrors.total, 0);
  assert.ok(nextRun.diagnostics.calibrationHints.some(h => h.includes("suspectedNoiseIds")));
  assert.ok(nextRun.diagnostics.calibrationHints.some(h => h.includes("runtime errors")));

  // Bad verdict in agentAssessment fails upfront before launching captures.
  await assert.rejects(
    () => runVisualSuite({ ...opts, agentAssessment: { recommendations: [{ id: "x", kind: "custom", label: "X", verdict: "bad", rationale: "Nope" }] } }),
    /Invalid agent assessment/
  );
});
