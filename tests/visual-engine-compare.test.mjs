import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, saveBundleDecision, setBundleItemSeen } from "../packages/core/bundles.mjs";
import { computeBandDiffRatio } from "../packages/band-align/src/band-align.mjs";
import { decodePng, encodePng } from "../packages/visual-engine/src/png.mjs";
import { compareAriaSnapshots, compareDomSnapshots, compareVisualPair, verifyChromeGroups } from "../packages/visual-engine/src/compare.mjs";
import { promoteApprovedBaselines, revertBaselines } from "../packages/visual-engine/src/baselines.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "visual-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, rel, data) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data instanceof Uint8Array ? data : JSON.stringify(data));
  return file;
}

// Independent bit-at-a-time CRC for fixtures, including intentionally malformed chunks.
function chunk(type, data = []) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4);
  bytes.set(data, 8);
  let crc = -1;
  for (const byte of bytes.subarray(4, -4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  bytes.writeUInt32BE(~crc >>> 0, bytes.length - 4);
  return bytes;
}

function fixturePng({ width = 2, height = 1, depth = 8, color = 2, interlace = 0, rows = [0, 0, 0, 0, 0, 0, 0], compressed, extra = [] } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  const stream = compressed ?? deflateSync(Buffer.from(rows));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), ...extra,
    chunk("IDAT", stream.subarray(0, 2)), chunk("IDAT", stream.subarray(2)), chunk("IEND")]);
}

function solid(width, height, tone = 255) {
  const rgba = new Uint8Array(width * height * 4).fill(tone);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return { width, height, rgba };
}
const png = ({ width, height, rgba }) => encodePng(width, height, rgba);

test("PNG roundtrips RGBA views and unfilters None/Sub/Up/Average/Paeth on split RGB IDAT", () => {
  const input = { width: 17, height: 7, rgba: Uint8Array.from({ length: 17 * 7 * 4 }, (_, i) => i * 47) };
  const encoded = png(input);
  assert.ok(Buffer.isBuffer(encoded));
  assert.deepEqual(decodePng(encoded), input);
  const padded = new Uint8Array(encoded.length + 8);
  padded.set(encoded, 4);
  assert.deepEqual(decodePng(padded.subarray(4, -4)), input);
  const rows = [
    0, 10, 20, 30, 40, 50, 60,
    1, 20, 30, 40, 30, 30, 30,
    2, 10, 10, 10, 10, 10, 10,
    3, 25, 30, 35, 20, 20, 20,
    4, 10, 10, 10, 10, 10, 10,
  ];
  const expected = [];
  for (let n = 10; n <= 50; n += 10) expected.push(n, n + 10, n + 20, 255, n + 30, n + 40, n + 50, 255);
  assert.deepEqual(decodePng(fixturePng({ rows, height: 5 })).rgba, Uint8Array.from(expected));
  assert.throws(() => encodePng(1, 2, new Uint8Array(4)), RangeError);
});

test("PNG rejects bad structure, CRC, filters, compressed streams and truncation", () => {
  const valid = fixturePng({ extra: [chunk("tEXt", [97, 0, 98])] });
  assert.ok(decodePng(valid));
  for (const index of [0, 29, 42, 57, valid.length - 1]) {
    const corrupt = Buffer.from(valid);
    corrupt[index] ^= 1;
    assert.equal(decodePng(corrupt), null);
  }
  for (const bad of [null, Buffer.from("bad"), valid.subarray(0, -1), valid.subarray(0, -12),
    Buffer.concat([valid, Buffer.from([0])]), Buffer.concat([valid.subarray(0, 33), chunk("IEND")]),
    fixturePng({ width: 0 }), fixturePng({ depth: 3 }), fixturePng({ interlace: 2 }),
    fixturePng({ rows: [5, 1, 2, 3, 4, 5, 6] }), fixturePng({ rows: [0] }),
    fixturePng({ rows: Array(8).fill(0) }), fixturePng({ compressed: Buffer.from("invalid") }),
    fixturePng({ extra: [chunk("IHDR", Buffer.alloc(13))] })]) assert.equal(decodePng(bad), null);
});

test("large and unsupported PNGs retain dimensions without certifying a comparison", () => {
  const ultraTall = fixturePng({ width: 1920, height: 18000, compressed: deflateSync(Buffer.alloc((1920 * 3 + 1) * 18000), { level: 1 }) });
  const decodedTall = decodePng(ultraTall);
  assert.equal(decodedTall.width, 1920);
  assert.equal(decodedTall.height, 18000);
  assert.ok(decodedTall.rgba instanceof Uint8Array);

  const large = { width: 8000, height: 8001, compressed: deflateSync(Buffer.alloc((8000 * 3 + 1) * 8001), { level: 1 }) };
  for (const opts of [large, { depth: 16, rows: Array(13).fill(0) }, { interlace: 1, rows: Array(8).fill(0) }]) {
    const data = fixturePng(opts);
    assert.deepEqual(decodePng(data), { width: opts.width || 2, height: opts.height || 1, rgba: null });
    const result = compareVisualPair({ beforePng: data, afterPng: data, chromeBand: [0, 1] });
    assert.equal(result.unchanged, false);
    assert.equal(result.rawDiffPct, null);
    assert.equal(result.chromeBandHash, null);
    data[data.length - 2] ^= 1;
    assert.equal(decodePng(data), null);
  }
});

test("bidirectional alignment isolates a 48px insertion at y=120 and its reverse", () => {
  const a = solid(400, 900), b = solid(400, 948, 135);
  for (let y = 0; y < a.height; y++) {
    const tone = Math.floor(y / 48) % 2 ? 240 : 5;
    for (let i = y * 1600; i < (y + 1) * 1600; i += 4) a.rgba.fill(tone, i, i + 3);
  }
  b.rgba.set(a.rgba.subarray(0, 120 * 1600));
  b.rgba.set(a.rgba.subarray(120 * 1600), 168 * 1600);
  for (const [beforePng, afterPng, deltaY] of [[a, b, 48], [b, a, -48]]) {
    const result = compareVisualPair({ beforePng, afterPng });
    assert.ok(result.rawDiffPct > 85);
    assert.ok(result.sizeMismatch);
    assert.equal(result.bands.version, 1);
    assert.deepEqual(result.bands.markers, [{ yA: 120, yB: 120, deltaY, label: deltaY > 0 ? "+48px" : "-48px" }]);
    assert.deepEqual(result.bands.bands.map(b => b.type), ["matched", deltaY > 0 ? "inserted" : "deleted", "matched"]);
    const img = p => ({ ...p, data: p.rgba });
    const aligned = computeBandDiffRatio(img(beforePng), img(afterPng), result.bands);
    assert.equal(aligned.matchedPixels, 400 * 900);
    assert.equal(aligned.matchedDiffRatio, 0);
    assert.ok(Math.abs(result.alignedDiffPct - 100 * 48 / 948) < 1e-8);
  }
});

test("raw YIQ comparison reads paths, highlights exact pink pixels and counts unequal image extents", t => {
  const a = solid(5, 3), b = solid(5, 3);
  b.rgba.set([0, 0, 0], 4 * 7);
  b.rgba[0]--;
  const beforePng = write(tempDir(t), "sample.png", png(a));
  const result = compareVisualPair({ beforePng, afterPng: new Uint8Array(png(b)) });
  assert.equal(result.rawDiffPixels, 1);
  assert.equal(result.rawDiffPct, 100 / 15);
  const { rgba } = decodePng(result.diffPngBuffer);
  for (let i = 0; i < 15; i++) {
    const pixel = [...rgba.subarray(i * 4, i * 4 + 4)];
    if (i === 7) assert.deepEqual(pixel, [255, 46, 147, 255]);
    else assert.deepEqual(pixel, [0, 0, 0, 0]);
  }
  const strict = compareVisualPair({ beforePng, afterPng: b, colorThreshold: 0, generateDiffPng: false });
  assert.equal(strict.rawDiffPixels, 2);
  assert.equal(strict.diffPngBuffer, null);
  const cross = compareVisualPair({ beforePng: a, afterPng: solid(4, 4), chromeBand: [0, 3] });
  assert.equal(cross.rawDiffPixels, 7);
  assert.equal(cross.rawDiffPct, 700 / 19);
  assert.equal(cross.chromeBandHash, null);
  assert.ok(cross.bands);
  assert.throws(() => compareVisualPair({ beforePng: a, afterPng: Buffer.alloc(3) }), /Invalid PNG/);
});

test("optional anti-alias tolerance only suppresses intermediate edge tones", () => {
  const a = solid(3, 1), b = solid(3, 1);
  a.rgba.set([0, 0, 0, 255, 100, 100, 100]);
  b.rgba.set([0, 0, 0, 255, 140, 140, 140]);
  const opts = { beforePng: a, afterPng: b };
  assert.equal(compareVisualPair({ ...opts, antiAliasTolerance: 0 }).rawDiffPixels, 1);
  assert.equal(compareVisualPair({ ...opts, antiAliasTolerance: 0.1 }).rawDiffPixels, 0);
  assert.equal(compareVisualPair({ beforePng: solid(1, 1, 100), afterPng: solid(1, 1, 140), antiAliasTolerance: 0.1 }).rawDiffPixels, 1);
});

test("ARIA names, controls, roles, supplied findings and states survive zero-pixel comparisons", () => {
  const beforePng = solid(3, 3);
  const pair = { beforePng, afterPng: beforePng };
  assert.equal(compareVisualPair(pair).unchanged, true);
  const result = compareVisualPair({ ...pair, beforeAria: '- button "Search"', afterAria: "- button" });
  assert.equal(result.rawDiffPct, 0);
  assert.equal(result.diffPngBuffer, null);
  assert.equal(result.unchanged, false);
  assert.equal(result.ariaFindings[0].severity, "high");
  assert.match(result.ariaFindings[0].detail, /name/);
  const removed = compareAriaSnapshots('- button "One"\n- button "Two"', '- button "Two"');
  assert.deepEqual(removed.map(f => [f.name, f.severity]), [["One", "high"]]);
  const prev = { name: "Open", role: "link", selector: "#entry", bbox: { y: 4, height: 5 } };
  const changed = compareAriaSnapshots([prev], [{ ...prev, role: "button", disabled: true }]);
  assert.deepEqual(changed.map(f => f.severity), ["high", "medium"]);
  assert.deepEqual(changed[0].bbox, prev.bbox);
  assert.equal(compareAriaSnapshots('- checkbox "Test" [checked] [expanded]', '- checkbox "Test"').length, 2);
  assert.equal(compareAriaSnapshots(null, [{ before: prev, after: null, severity: "low" }])[0].severity, "high");
  assert.equal(compareVisualPair({ ...pair, afterAria: [{ severity: "low", detail: "Advisory" }] }).unchanged, true);
});

test("DOM summarizes 40 shifts including the last body box, plus text, style, additions and removals", () => {
  assert.deepEqual(compareDomSnapshots({}, null), []);
  const list = offset => ({ elements: Array.from({ length: 40 }, (_, i) => ({
    path: `main > p:nth-child(${i + 1})`, box: { x: 0, width: 10, y: 5 * i + offset, height: 5 },
  })) });
  const changes = compareDomSnapshots(list(0), list(4));
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, "layout_shift");
  assert.equal(changes[0].count, 40);
  assert.equal(changes[0].examples.length, 3);
  assert.equal(changes[0].bbox.height, 204);
  const before = { elements: [{ path: "p", text: "A" }, { path: "a" }] };
  const styles = { color: "red", backgroundColor: "blue", fontSize: "14px", fontWeight: 600, opacity: 0.5 };
  const after = { elements: [{ path: "p", text: "B", styles }, { path: "b" }] };
  const findings = compareDomSnapshots(before, after);
  assert.deepEqual(findings.filter(f => f.type === "style_changed").map(f => f.property), Object.keys(styles));
  assert.deepEqual(findings.filter(f => f.type !== "style_changed").map(f => f.type), ["text_changed", "removed", "added"]);
  assert.equal(compareVisualPair({ beforePng: solid(1, 1), afterPng: solid(1, 1), beforeDom: before, afterDom: after }).unchanged, false);
});

test("only three exact header pairs group, even with sub-threshold body and header changes", () => {
  const beforePng = solid(8, 10), header = solid(8, 10);
  header.rgba.fill(0, 0, 64);
  for (let i = 3; i < 64; i += 4) header.rgba[i] = 255;
  const body = structuredClone(header), tweak = structuredClone(header);
  body.rgba[64]--;
  tweak.rgba[1]++;
  const chromeBand = { y: 0, height: 2 };
  const entry = (id, afterPng = header, opts = {}) => ({
    id, browser: "webkit", policyKey: "strict", viewport: "mobile", baselineState: "existing", chromeBand,
    ...compareVisualPair({ beforePng, afterPng, chromeBand: [0, 2], ...opts }),
  });
  const a = entry("a"), b = entry("b"), c = entry("c");
  const outside = entry("body", body), different = entry("tweak", tweak);
  assert.equal(a.chromeBandHash, createHash("sha256").update(beforePng.rgba.subarray(0, 64)).update(header.rgba.subarray(0, 64)).digest("hex"));
  assert.equal(outside.rawDiffPixels, a.rawDiffPixels);
  assert.equal(outside.chromeBandHash, null);
  assert.notEqual(different.chromeBandHash, a.chromeBandHash);
  assert.equal(entry("same", beforePng).chromeBandHash, null);
  c.domFindings = [{ severity: "medium", bbox: { y: 0, height: 2 } }];
  const entries = [a, b, c, outside, different,
    entry("lost", header, { beforeAria: '- link "Help"', afterAria: "- link" }),
    { ...a, id: "new", baselineState: "new" }, { ...a, id: "other", policyKey: "other" },
    { ...a, id: "browser", browser: "chromium" }, { ...a, id: "same", unchanged: true },
    { ...a, id: "unlocated", domFindings: [{ severity: "medium" }] },
    { ...a, id: "straddles", domFindings: [{ severity: "high", bbox: { y: 1, height: 2 } }] },
  ];
  const groups = verifyChromeGroups(entries);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].verified, true);
  assert.deepEqual(groups[0].region, chromeBand);
  assert.deepEqual(groups[0].itemIds, ["a", "b", "c"]);
  assert.deepEqual(verifyChromeGroups([a, a]), []);
});

function review(t) {
  const tmp = tempDir(t), rootDir = path.join(tmp, "catalog"), src = path.join(tmp, "bundle");
  const projectId = "demo", bundleId = "visual", baselinesDir = path.join(tmp, "baselines");
  const opts = { projectId, bundleId, rootDir, baselinesDir };
  createProject({ id: projectId }, rootDir);
  const ids = ["home", "new", "pending", "stale", "unread", "broken", "missing", "absent", "legacy", "mutated"];
  const items = ids.map(id => ({
    id, afterImage: `depois/${id}.png`, beforeImage: id === "new" ? undefined : "antes/home.png",
    baselineState: id === "broken" ? "capture_error" : id === "missing" ? "missing" : id === "new" ? "new" : "existing",
  }));
  const old = png(solid(6, 5, 40)), current = png(solid(6, 5, 90));
  write(src, "antes/home.png", old);
  write(src, "antes/home.aria.json", "previous");
  for (const item of items) write(src, item.afterImage, current);
  write(src, "depois/home.aria.json", '- button "Open"');
  write(src, "snapshots/home.dom.json", { elements: [{ path: "button" }] });
  const spec = { id: bundleId, kind: "regression", items, run: { axis: "baseline" } };
  const push = () => {
    write(src, "review-bundle.json", spec);
    return importBundle(projectId, src, {}, rootDir);
  };
  const { dir } = push();
  for (const id of ["home", "new", "stale", "unread", "absent", "mutated"]) {
    saveBundleDecision(projectId, bundleId, id, { status: "approved" }, rootDir);
  }
  write(src, "depois/stale.png", old);
  push();
  setBundleItemSeen(projectId, bundleId, "unread", true, rootDir);
  const decisions = JSON.parse(fs.readFileSync(path.join(dir, "decisions.json")));
  decisions.decisions.legacy = { status: "approved" };
  write(dir, "decisions.json", decisions);
  fs.unlinkSync(path.join(dir, "depois/absent.png"));
  write(dir, "depois/mutated.png", old);
  write(baselinesDir, "home.png", old);
  write(baselinesDir, "home.aria.json", "previous");
  return { opts, old, current, dir, src, spec, baselinesDir };
}

test("promote only approved, current, read captures, then restore exact bytes and remove new files", t => {
  const { opts, old, current, dir, baselinesDir } = review(t);
  const read = rel => fs.readFileSync(path.join(baselinesDir, rel));
  const preview = promoteApprovedBaselines({ ...opts, dryRun: true });
  assert.equal(preview.rollbackId, null);
  assert.deepEqual(fs.readdirSync(baselinesDir).sort(), ["home.aria.json", "home.png"]);
  assert.deepEqual(read("home.png"), old);
  assert.deepEqual(preview.promoted.map(p => p.id), ["home", "new"]);
  assert.deepEqual(Object.fromEntries(preview.skipped.map(s => [s.id, s.reason])), {
    pending: "not_approved", stale: "stale", unread: "unread", broken: "invalid_capture", missing: "invalid_capture",
    absent: "missing_file", legacy: "stale", mutated: "stale",
  });
  const { promoted, rollbackId } = promoteApprovedBaselines(opts);
  assert.deepEqual(promoted, preview.promoted);
  const manifest = () => JSON.parse(read(`.visual-engine-rollback/${rollbackId}/manifest.json`));
  assert.equal(manifest().entries.length, 4);
  assert.deepEqual(read("home.png"), current);
  assert.deepEqual(read("new.png"), current);
  assert.deepEqual(read("home.aria.json"), fs.readFileSync(path.join(dir, "depois/home.aria.json")));
  assert.deepEqual(read("home.dom.json"), fs.readFileSync(path.join(dir, "snapshots/home.dom.json")));
  const undo = { baselinesDir, rollbackId };
  const dry = revertBaselines({ ...undo, dryRun: true });
  assert.deepEqual(dry.restored, ["home.png", "home.aria.json"]);
  assert.deepEqual(dry.removed, ["home.dom.json", "new.png"]);
  assert.equal(manifest().revertedAt, undefined);
  assert.deepEqual(read("new.png"), current);
  revertBaselines(undo);
  assert.deepEqual(read("home.png"), old);
  assert.deepEqual(read("home.aria.json"), Buffer.from('"previous"'));
  assert.ok(manifest().revertedAt);
  for (const rel of dry.removed) assert.equal(fs.existsSync(path.join(baselinesDir, rel)), false);
  assert.throws(() => revertBaselines(undo), /already reverted/);
});

test("reject non-regression, missing and cross-browser bundles, and never follow candidate or target symlinks", t => {
  const { opts, spec, dir, baselinesDir, old } = review(t);
  assert.throws(() => promoteApprovedBaselines({ ...opts, bundleId: "absent" }), /not found/);
  write(dir, "review-bundle.json", { ...spec, kind: "design" });
  assert.throws(() => promoteApprovedBaselines(opts), /regression/);
  write(dir, "review-bundle.json", { ...spec, run: { axis: "cross_browser" } });
  assert.throws(() => promoteApprovedBaselines(opts), /cross_browser/);
  write(dir, "review-bundle.json", spec);
  const candidate = path.join(dir, "depois/new.png");
  fs.unlinkSync(candidate);
  fs.symlinkSync(path.join(baselinesDir, "home.png"), candidate);
  assert.equal(promoteApprovedBaselines({ ...opts, dryRun: true }).skipped.find(s => s.id === "new").reason, "missing_file");
  fs.symlinkSync(dir, path.join(baselinesDir, ".visual-engine-rollback"));
  assert.throws(() => promoteApprovedBaselines(opts), /symlink/);
  assert.deepEqual(fs.readFileSync(path.join(baselinesDir, "home.png")), old);
  assert.throws(() => revertBaselines({ baselinesDir, rollbackId: "../escape" }), /rollbackId/);
});

test("revert preflights the entire manifest against traversal and later edits before writing", t => {
  const { opts, baselinesDir, current } = review(t);
  const { rollbackId } = promoteApprovedBaselines(opts);
  const undo = { baselinesDir, rollbackId };
  const rel = `.visual-engine-rollback/${rollbackId}/manifest.json`;
  const manifest = JSON.parse(fs.readFileSync(path.join(baselinesDir, rel)));
  const last = manifest.entries.at(-1);
  last.targetRel = "../outside.png";
  write(baselinesDir, rel, manifest);
  assert.throws(() => revertBaselines(undo), /path/);
  last.targetRel = "new.png";
  write(baselinesDir, rel, manifest);
  write(baselinesDir, "new.png", png(solid(1, 1)));
  assert.throws(() => revertBaselines(undo), /changed since promotion/);
  assert.deepEqual(fs.readFileSync(path.join(baselinesDir, "home.png")), current);
});

test("a failed sidecar rename rolls back earlier writes in the same promotion", t => {
  const { opts, baselinesDir, old } = review(t);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(baselinesDir, "home.dom.json")) throw new Error("simulated write error");
    return rename(from, to);
  });
  assert.throws(() => promoteApprovedBaselines(opts), /simulated write error/);
  assert.deepEqual(fs.readFileSync(path.join(baselinesDir, "home.png")), old);
  assert.deepEqual(fs.readFileSync(path.join(baselinesDir, "home.aria.json")), Buffer.from('"previous"'));
  assert.deepEqual(fs.readdirSync(baselinesDir).sort(), [".visual-engine-rollback", "home.aria.json", "home.png"]);
});

test("YAML-quoted Playwright ARIA lines and icon-only renames are detected cleanly", () => {
  const same = png(solid(8, 8));
  const quoted = compareVisualPair({
    beforePng: same,
    afterPng: same,
    beforeAria: `- 'button "Total: 5"'\n- 'link "Help #1"'\n- 'button "Buscar pedidos"'`,
    afterAria: `- button\n- 'link "Help #2"'\n- button "🔍"`,
  });
  assert.equal(quoted.unchanged, false);
  assert.ok(quoted.ariaFindings.some(f => f.role === "button" && f.detail === "Lost accessible name" && f.severity === "high"));
  assert.ok(quoted.ariaFindings.some(f => f.role === "link" && f.detail === "Accessible name changed" && f.severity === "medium"));
  assert.ok(quoted.ariaFindings.some(f => f.role === "button" && f.detail === "Lost descriptive accessible name" && f.severity === "high"));
});

test("DPR-2 DOM findings outside CSS header height are excluded from verified chrome groups", () => {
  const groups = verifyChromeGroups([
    {
      id: "a", viewport: "retina", browser: "chromium", policyKey: "p", scale: 2,
      baselineState: "existing", unchanged: false,
      chromeBand: { x: 0, y: 0, width: 800, height: 144 },
      chromeBandHash: "h1", ariaFindings: [],
      domFindings: [{ type: "text_changed", severity: "medium", bbox: { x: 0, y: 80, width: 100, height: 20 } }],
    },
    {
      id: "b", viewport: "retina", browser: "chromium", policyKey: "p", scale: 2,
      baselineState: "existing", unchanged: false,
      chromeBand: { x: 0, y: 0, width: 800, height: 144 },
      chromeBandHash: "h1", ariaFindings: [], domFindings: [],
    },
  ]);
  assert.deepEqual(groups, []);
});

test("corrupt baseline PNG marks only that item capture_error and cleans auto temp dir on error", async t => {
  const { runVisualSuite } = await import("../packages/visual-engine/src/runner.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-corrupt-base-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const baselinesDir = path.join(tmp, "baselines");
  fs.mkdirSync(baselinesDir, { recursive: true });
  const goodPng = png(solid(8, 8));
  fs.writeFileSync(path.join(baselinesDir, "bad_chromium_desktop.png"), Buffer.from("not-a-png"));
  fs.writeFileSync(path.join(baselinesDir, "good_chromium_desktop.png"), goodPng);

  const mockBrowser = {
    async newContext() {
      return {
        async route() {},
        async newPage() {
          return {
            on() {},
            async goto() { return { status: () => 200 }; },
            async addStyleTag() {},
            async evaluate() { return { blank: false, elements: [], headerBox: null }; },
            locator() { return { async ariaSnapshot() { return '- button "OK"'; } }; },
            async screenshot() { return goodPng; },
          };
        },
        async close() {},
      };
    },
    async close() {},
  };

  const outDir = path.join(tmp, "out");
  const res = await runVisualSuite({
    config: {
      baseUrl: "http://127.0.0.1:9999",
      baselinesDir,
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 8, height: 8 }],
      scenarios: [{ id: "bad", path: "/bad" }, { id: "good", path: "/good" }],
    },
    productDir: tmp,
    outDir,
    sampleDelayMs: 0,
    browserLauncher: async () => mockBrowser,
  });
  const byId = Object.fromEntries(res.bundle.items.map(i => [i.id, i]));
  assert.equal(byId.bad_chromium_desktop.baselineState, "capture_error");
  assert.equal(byId.bad_chromium_desktop.eval.captureStatus, "corrupt_png");
  assert.equal(byId.good_chromium_desktop.baselineState, "existing");
  assert.equal(byId.good_chromium_desktop.eval.diffPct, 0);

  // Other test processes can create their own stage directories at the same time.
  const scratch = path.join(tmp, "scratch");
  fs.mkdirSync(scratch);
  t.mock.method(os, "tmpdir", () => scratch);
  await assert.rejects(() => runVisualSuite({
    config: {
      baseUrl: "http://127.0.0.1:9999",
      baselinesDir,
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 8, height: 8 }],
      scenarios: [{ id: "good", path: "/good" }],
    },
    productDir: tmp,
    projectId: "demo",
    bundleId: "../bad",
    importToStudio: true,
    rootDir: path.join(tmp, "studio-root"),
    sampleDelayMs: 0,
    browserLauncher: async () => mockBrowser,
  }));
  assert.deepEqual(fs.readdirSync(scratch), []);
});

test("approval binds both ARIA and DOM sidecars and detects deleted snapshots", t => {
  const { opts, dir } = review(t);
  for (const rel of ["antes/home.aria.json", "depois/home.aria.json", "snapshots/home.dom.json"]) {
    const file = path.join(dir, rel);
    const saved = fs.readFileSync(file);
    for (const mutate of [() => fs.writeFileSync(file, "{}"), () => fs.unlinkSync(file)]) {
      mutate();
      const preview = promoteApprovedBaselines({ ...opts, dryRun: true });
      assert.equal(preview.skipped.find(s => s.id === "home").reason, "stale", rel);
      fs.writeFileSync(file, saved);
    }
  }
});

test("promotion refuses drift in destination images or sidecars before any writes", t => {
  const { opts, baselinesDir, old } = review(t);
  for (const rel of ["home.png", "home.aria.json", "home.dom.json", "new.png"]) {
    const file = path.join(baselinesDir, rel);
    const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
    fs.writeFileSync(file, "newer work");
    assert.throws(() => promoteApprovedBaselines(opts), /changed since review/);
    assert.equal(fs.readFileSync(file, "utf8"), "newer work");
    if (previous) fs.writeFileSync(file, previous);
    else fs.unlinkSync(file);
    assert.deepEqual(fs.readFileSync(path.join(baselinesDir, "home.png")), old);
    assert.equal(fs.existsSync(path.join(baselinesDir, ".visual-engine-rollback")), false);
  }
});
