import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";
import { createProject } from "../packages/core/projects.mjs";
import { listReels, upsertReel } from "../packages/core/reels.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { encodePng } from "../packages/visual-engine/src/png.mjs";
import { readPlaywrightTrace, readZipEntries, runE2eJourneyCompare } from "../packages/e2e-engine/src/index.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-journey-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "data");
  const project = createProject({ id: "demo" }, root);
  const renders = path.join(project.dataDir, "renders");
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [
    "bin/studio.mjs", ...args, "--project", "demo", "--json",
  ], { env: { ...process.env, STUDIO_DATA_DIR: root, TMPDIR: tmp }, encoding: "utf8" }));
  return { tmp, root, renders, cli };
}

async function serve(t, root) {
  const { server } = createStudioServer({ projectsDir: root, config: {} });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

const png = value => encodePng(16, 16, Buffer.from(Array(256).fill([value, value, value, 255]).flat()));

function makeZip(files) {
  const chunks = [], headers = [];
  let offset = 0;
  for (const [file, data] of Object.entries(files)) {
    const name = Buffer.from(file);
    const compressed = deflateRawSync(data);
    let crc = -1;
    for (const byte of data) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = crc >>> 1 ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(~crc >>> 0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(20, 4);
    local.copy(header, 6, 4);
    header.writeUInt32LE(offset, 42);
    chunks.push(local, name, compressed);
    headers.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const central = Buffer.concat(headers);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(headers.length / 2, 8);
  end.writeUInt16LE(headers.length / 2, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, central, end]);
}

function journey(dir, steps) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "steps.json"), JSON.stringify({ flowId: "cart", title: "Checkout", steps }));
  fs.writeFileSync(path.join(dir, "a.png"), png(0));
  fs.writeFileSync(path.join(dir, "b.png"), png(255));
  return dir;
}

test("deflated and extracted traces pair calls with post-action frames and ARIA attachments", t => {
  const { tmp } = fixture(t);
  const events = [
    { type: "action", callId: "setup", apiName: "page.waitForTimeout", startTime: 0, endTime: 5 },
    { type: "before", callId: "c1", apiName: "page.goto", startTime: 10, params: { url: "/cart" } },
    { type: "screencast-frame", timestamp: 11, sha1: "b.png" },
    { type: "after", callId: "c1", endTime: 12, attachments: [{ name: "aria", sha1: "evidence" }] },
    { type: "screencast-frame", timestamp: 13, sha1: "a.png" },
    { type: "action", callId: "c2", method: "click", startTime: 15, endTime: 16, error: { message: "Timeout" } },
    { type: "screencast-frame", timestamp: 17, sha1: "b.png" },
  ];
  const files = {
    "trace.trace": Buffer.from(events.map(e => JSON.stringify(e)).join("\n")),
    "resources/a.png": png(0), "resources/b.png": png(255),
    "resources/evidence": Buffer.from('- button "Buy"'),
  };
  const zip = path.join(tmp, "cart.zip");
  fs.writeFileSync(zip, makeZip(files));
  fs.mkdirSync(path.join(tmp, "resources"));
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(tmp, name), data);
  for (const src of [zip, tmp]) {
    const { steps } = readPlaywrightTrace(src);
    assert.deepEqual(steps.map(s => [s.stepIndex, s.action, s.error]), [[1, "page.goto", null], [2, "click", "Timeout"]]);
    assert.deepEqual(steps[0].imageBuffer, png(0));
    assert.deepEqual(steps[1].imageBuffer, png(255));
    assert.equal(steps[0].ariaSnapshot, '- button "Buy"');
    assert.equal(steps[0].url, "/cart");
  }
  for (const name of ["../escape", "/escape", "C:\\escape"]) {
    fs.writeFileSync(zip, makeZip({ [name]: png(0) }));
    assert.throws(() => readZipEntries(zip), /Unsafe/);
  }
  const bomb = makeZip({ data: png(0) });
  bomb.writeUInt32LE(0x50000000, bomb.readUInt32LE(bomb.length - 6) + 24);
  fs.writeFileSync(zip, bomb);
  assert.throws(() => readZipEntries(zip), /size limit/);
});

test("structured journey rejects traversal, unsafe IDs and symlinks at any depth", t => {
  const { tmp } = fixture(t);
  const dir = journey(path.join(tmp, "steps"), [{ id: "home", screenshot: "a.png" }]);
  assert.equal(readPlaywrightTrace(dir).steps[0].id, "home");
  fs.symlinkSync(path.join(dir, "a.png"), path.join(dir, "link.png"));
  fs.symlinkSync(tmp, path.join(dir, "outside"));
  for (const screenshot of ["../a.png", "/a.png", "..\\a.png", "link.png", "outside/no.png"]) {
    journey(dir, [{ screenshot }]);
    assert.throws(() => readPlaywrightTrace(dir), /Unsafe/);
  }
  journey(dir, [{ id: "../escaped", screenshot: "a.png" }]);
  assert.throws(() => readPlaywrightTrace(dir), /Invalid step/);
});

test("journey import targets the first divergence, preserves the manifest and removes staging dirs even on failure", async t => {
  const { root, tmp, cli } = fixture(t);
  const steps = ["start", "submit", "done"].map(id => ({ id, screenshot: "a.png", aria: '- button "Pay"' }));
  const baselineTracePath = journey(path.join(tmp, "baseline"), steps);
  const tracePath = journey(path.join(tmp, "candidate"), [
    steps[0], { ...steps[1], screenshot: "b.png" }, { ...steps[2], aria: "", error: "Timeout" },
  ]);
  const options = { tracePath, baselineTracePath, rootDir: root, projectId: "demo", bundleId: "cart", importToStudio: true };
  const staging = [];
  const mkdtemp = fs.mkdtempSync;
  t.mock.method(fs, "mkdtempSync", (prefix, ...args) => {
    const dir = mkdtemp(prefix, ...args);
    if (prefix.endsWith("studio-e2e-")) staging.push(dir);
    return dir;
  });
  const { bundle, urls, outDir } = await runE2eJourneyCompare(options);
  assert.equal(bundle.items[0].unchanged, true);
  assert.ok(bundle.items[1].eval.diffPct > 0);
  assert.ok(bundle.items[2].eval.ariaFindings.some(f => f.severity === "high"));
  assert.equal(bundle.items[2].journey.stepError, "Timeout");
  assert.deepEqual(bundle.items.map(i => i.journey.firstDivergent), [false, true, false]);
  assert.equal(new URL(urls.local).searchParams.get("item"), "submit");
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "review-bundle.json")));
  assert.deepEqual(manifest.run, bundle.run);
  assert.equal(manifest.run.firstDivergentItemId, "submit");
  assert.equal(manifest.run.axis, "journey");
  const origin = await serve(t, root);
  const state = await fetch(origin + "/api/state").then(res => res.json());
  const [published] = state.projects[0].bundles;
  assert.deepEqual(published.run, manifest.run);
  assert.deepEqual(published.items[1].journey, manifest.items[1].journey);
  assert.ok(fs.existsSync(path.join(outDir, manifest.items[1].diffImage)));
  await assert.rejects(runE2eJourneyCompare({ ...options, projectId: "../escape" }));
  assert.equal(staging.length, 2);
  assert.ok(staging.every(dir => !fs.existsSync(dir)));
  const result = cli("e2e", "import", "--trace", tracePath, "--baseline", baselineTracePath, "--id", "checkout");
  assert.equal(result.firstDivergentItemId, "submit");
  assert.equal(new URL(result.urls.local).searchParams.get("review"), "checkout");
  assert.equal(fs.readdirSync(tmp).some(n => n.startsWith("studio-e2e-")), false);
});

test("sidecars, missing frames, new steps and JPEG evidence survive comparison", async t => {
  const { tmp } = fixture(t);
  const tracePath = journey(path.join(tmp, "steps"), [
    { id: "a", screenshot: "a.png", dom: { elements: [] } },
    { id: "b", screenshot: "b.png" }, { id: "c", screenshot: "missing.png" }, { id: "d", screenshot: "photo.jpg" },
  ]);
  fs.writeFileSync(path.join(tracePath, "photo.jpg"), Buffer.from([255, 216, 255, 217]));
  const baselinesDir = path.join(tmp, "baselines");
  fs.mkdirSync(baselinesDir);
  fs.writeFileSync(path.join(baselinesDir, "a.png"), png(0));
  fs.writeFileSync(path.join(baselinesDir, "a.dom.json"), JSON.stringify({ elements: [{ path: "#checkout", role: "button" }] }));
  const { bundle } = await runE2eJourneyCompare({ tracePath, baselinesDir, outDir: path.join(tmp, "out") });
  assert.equal(bundle.items[0].journey.firstDivergent, true);
  assert.equal(bundle.items[0].eval.diffPct, 0);
  assert.equal(bundle.items[0].eval.domFindings[0].severity, "high");
  assert.equal(bundle.items[1].baselineState, "new");
  assert.equal(bundle.items[2].baselineState, "capture_error");
  assert.equal(bundle.items[3].afterImage, "depois/d.jpg");
  const same = await runE2eJourneyCompare({ tracePath, baselineTracePath: tracePath, outDir: path.join(tmp, "same") });
  assert.equal(same.bundle.items[3].unchanged, true);
  assert.equal(same.firstDivergentItemId, "c");
});

test("differing non-PNG JPEG trace frames trigger firstDivergent without fabricating diffPct", async t => {
  const { root, tmp } = fixture(t);
  const jpgA = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 255, 217]);
  const jpgB = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 2, 255, 217]);
  const beforeDir = journey(path.join(tmp, "jpg-before"), [
    { id: "open", screenshot: "s1.jpg" },
    { id: "checkout", screenshot: "s2.jpg" },
  ]);
  fs.writeFileSync(path.join(beforeDir, "s1.jpg"), jpgA);
  fs.writeFileSync(path.join(beforeDir, "s2.jpg"), jpgA);
  const afterDir = journey(path.join(tmp, "jpg-after"), [
    { id: "open", screenshot: "s1.jpg" },
    { id: "checkout", screenshot: "s2.jpg" },
  ]);
  fs.writeFileSync(path.join(afterDir, "s1.jpg"), jpgA);
  fs.writeFileSync(path.join(afterDir, "s2.jpg"), jpgB);
  const res = await runE2eJourneyCompare({
    tracePath: afterDir,
    baselineTracePath: beforeDir,
    projectId: "demo",
    rootDir: root,
    bundleId: "jpg-flow",
    importToStudio: true,
  });
  assert.equal(res.firstDivergentItemId, "checkout");
  assert.equal(res.bundle.items[0].eval.diffPct, 0);
  assert.equal(res.bundle.items[0].unchanged, true);
  assert.equal(res.bundle.items[0].journey.firstDivergent, false);
  assert.equal(res.bundle.items[1].eval.diffPct, null);
  assert.equal(res.bundle.items[1].unchanged, false);
  assert.equal(res.bundle.items[1].journey.firstDivergent, true);
  assert.equal(new URL(res.urls.local).searchParams.get("item"), "checkout");
});

test("unchanged imports link to the first step and ARIA-only regressions move the link", async t => {
  const { root, tmp } = fixture(t);
  const steps = [{ id: "first", screenshot: "a.png" }, { id: "second", screenshot: "a.png", aria: '- button "Buy"' }];
  const tracePath = journey(path.join(tmp, "steps"), steps);
  const baselinesDir = path.join(tmp, "baselines");
  fs.mkdirSync(baselinesDir);
  for (const step of steps) fs.writeFileSync(path.join(baselinesDir, step.id + ".png"), png(0));
  fs.writeFileSync(path.join(baselinesDir, "second.aria.json"), JSON.stringify(steps[1].aria));
  const compare = () => runE2eJourneyCompare({
    tracePath, baselinesDir, projectId: "demo", rootDir: root, bundleId: "retry", importToStudio: true,
  });
  const same = await compare();
  assert.equal(same.firstDivergentItemId, null);
  assert.equal(new URL(same.urls.local).searchParams.get("item"), "first");
  assert.equal(same.counts.unchanged, 2);
  journey(tracePath, [steps[0], { ...steps[1], aria: "" }]);
  const changed = await compare();
  assert.equal(changed.firstDivergentItemId, "second");
  assert.equal(new URL(changed.urls.local).searchParams.get("item"), "second");
  assert.equal(changed.bundle.items[1].eval.diffPct, 0);
});

test("reel snapshots preserve overwritten drafts and enforce nested media paths and byte ranges", async t => {
  const { root, tmp, renders } = fixture(t);
  const push = patch => upsertReel("demo", { id: "clip", ...patch }, root);
  const draft = path.join(renders, "draft.mp4");
  fs.writeFileSync(draft, "original");
  push({ draftVideo: "draft.mp4" });
  fs.writeFileSync(draft, "replacement");
  const next = push({ draftVideo: "draft.mp4" });
  assert.equal(next.previousRound, 1);
  assert.equal(next.previousRoundReady, true);
  assert.equal(next.previousRoundVideo, "prev-rounds/clip-r1.mp4");
  const strip = "video-diffs/clip/strip-0.jpg";
  fs.mkdirSync(path.dirname(path.join(renders, strip)), { recursive: true });
  fs.writeFileSync(path.join(renders, strip), "thumbnail");
  fs.writeFileSync(path.join(tmp, "x.jpg"), "outside");
  fs.symlinkSync(tmp, path.join(renders, "video-diffs/escape"));
  fs.symlinkSync(draft, path.join(renders, "prev-rounds/link.mp4"));
  const paths = [strip, "../draft.mp4", "prev-rounds/link.mp4", "video-diffs/escape/x.jpg", "arbitrary/path", "x\\y"];
  const attached = push({ videoDiff: { stripFrames: paths.map(file => ({ file, t: 1 })) } });
  assert.deepEqual(attached.videoDiff.stripFrames, [{ t: 1, file: strip }]);
  assert.equal(attached.round, 2);
  const media = await serve(t, root) + "/media/demo/renders/";
  const range = (file, Range) => fetch(media + file, { headers: { Range } });
  const video = await range(next.previousRoundVideo, "bytes=0-3");
  assert.equal(video.status, 206);
  assert.equal(video.headers.get("content-range"), "bytes 0-3/8");
  assert.equal(await video.text(), "orig");
  const image = await range(strip, "bytes=-4");
  assert.equal(image.status, 206);
  assert.equal(await image.text(), "nail");
  assert.equal((await range(strip, "bytes=99-")).status, 416);
  for (const file of ["prev-rounds/..%2Fdraft.mp4", "prev-rounds/link.mp4", "video-diffs/escape/x.jpg", "other/draft.mp4"]) {
    assert.equal((await fetch(media + file)).status, 404);
  }
  fs.writeFileSync(path.join(renders, "third.mp4"), "fresh");
  const third = push({ draftVideo: "third.mp4" });
  assert.equal(fs.readFileSync(path.join(renders, third.previousRoundVideo), "utf8"), "replacement");
  assert.equal(third.videoDiff, null);
  assert.equal(push({ beforeVideo: "prev-rounds/link.mp4" }).previousRoundVideo, null);
});

test("real SSIM detects a one-second flash, writes JPEGs and CLI attaches archived and explicit references", async t => {
  const { root, tmp, renders, cli } = fixture(t);
  const moduleUrl = new URL("../packages/video-engine/video-diff.mjs", import.meta.url);
  if (!fs.existsSync(moduleUrl)) return t.skip("Optional video engine is not installed");
  for (const tool of ["ffmpeg", "ffprobe"]) {
    if (spawnSync(tool, ["-version"]).error?.code === "ENOENT") return t.skip(tool + " is optional");
  }
  const { computeVideoDiff } = await import(moduleUrl);
  const beforeVideoPath = path.join(renders, "first.mp4"), afterVideoPath = path.join(renders, "second.mp4");
  for (const [file, filter] of [[beforeVideoPath, "null"], [afterVideoPath, "drawbox=color=white:t=fill:enable='between(t,1,1.2)'"]]) {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=black:s=96x64:d=2:r=20", "-vf", filter, file]);
    upsertReel("demo", { id: "clip", draftVideo: path.basename(file) }, root);
  }
  const result = computeVideoDiff({ beforeVideoPath, afterVideoPath, outDir: tmp, maxSamples: 4 });
  assert.equal(result.durationSec, 2);
  assert.ok(result.peaks.some(p => Math.abs(p.t - 1) <= 0.25 && p.score > 0.02));
  assert.equal(result.samples.length, 4);
  assert.equal(Math.max(...result.samples), result.maxDiff);
  assert.ok(result.maxDiff > result.avgDiff && result.avgDiff > 0);
  assert.equal(result.stripFrames.length, 6);
  assert.ok(result.stripFrames.some(frame => frame.t === 1));
  const identical = computeVideoDiff({ beforeVideoPath, afterVideoPath: beforeVideoPath, outDir: tmp, stripCount: 0 });
  assert.equal(identical.maxDiff, 0);
  assert.deepEqual(identical.peaks, []);
  for (const { file } of result.stripFrames) {
    const jpeg = fs.readFileSync(path.join(tmp, file));
    assert.equal(jpeg.readUInt16BE(0), 0xffd8);
    assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  }
  const response = cli("video-diff", "--reel", "clip");
  assert.equal(response.reel.previousRoundVideo, "prev-rounds/clip-r1.mp4");
  assert.deepEqual(response.videoDiff.peaks, result.peaks);
  assert.equal(new URL(response.urls.local).searchParams.get("reel"), "clip");
  cli("video-diff", "--reel", "clip", "--before", beforeVideoPath, "--after", afterVideoPath, "--fps", "8");
  const [saved] = listReels("demo", root);
  assert.equal(saved.previousRoundVideo, "prev-rounds/clip-before.mp4");
  assert.equal(saved.previousRoundReady, true);
  assert.equal(saved.round, 2);
  assert.equal(saved.videoDiff.sampleFps, 8);
  assert.equal(saved.videoDiff.stripFrames.length, 6);
  for (const frame of saved.videoDiff.stripFrames) assert.ok(fs.existsSync(path.join(renders, frame.file)));
});
