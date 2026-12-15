import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createProject } from "../packages/core/projects.mjs";
import { buildAgentPacket, cleanTelemetryEvents, createRecording, getRecording, listRecordings,
  optimizeRecordingVideoAsync, recordingFeedback, resolveRecordingFile, saveRecordingMedia, updateRecording } from "../packages/core/recordings.mjs";
import { RECORDING_DEFAULTS, loadStudioConfig, updateStudioLocalSettings } from "../packages/core/storage.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

const frame = { tMs: 900, seq: 1, reason: "click", dataUrl: "data:image/jpeg;base64,/9j/2Q==" };
const initialContext = { assetType: "video", assetPath: "draft.mp4", itemId: "intro", videoTimeSec: 3 };
const events = [
  { tMs: 900, type: "click", x: 0.32167, videoTimeSec: 3.9, dom: { selector: "#play", tag: "button", text: "Play", computed: { color: "blue" } } },
  { tMs: 1100, type: "draw", tool: "arrow", bbox: { x: 0.3, y: -1, width: 0.98765 }, laser: [{ x: 0.4, y: 0.5 }] },
  { tMs: 4300, type: "context_change", context: { assetType: "image", assetPath: "after.jpg", variant: "after", lens: "detail", itemId: "intro" } },
  { tMs: 4500, type: "chapter", key: "M" },
  { tMs: 4600, type: "console_error", message: "asset unavailable" },
  { tMs: 4700, type: "network_error", status: 404 },
];
const transcript = { provider: "fixture", text: "Mude a seta", segments: [{ startMs: 1000, endMs: 1300, text: "Mude a seta" }] };

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-recording-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = fs.mkdirSync(path.join(tmp, "repo"), { recursive: true });
  const root = path.join(tmp, "projects");
  const project = createProject({ id: "demo", repoPath: repo, dataDir: ".studio" }, root);
  const settingsPath = path.join(tmp, "studio.config.local.json");
  function cli(...args) {
    return JSON.parse(execFileSync(process.execPath, ["bin/studio.mjs", ...args, "--json"], {
      encoding: "utf8", env: { ...process.env, STUDIO_DATA_DIR: root, STUDIO_LOCAL_CONFIG_PATH: settingsPath },
    }));
  }
  return { tmp, root, project, settingsPath, cli };
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + server.address().port;
}

async function setup(t, options = {}) {
  const fx = fixture(t);
  const { server } = createStudioServer({ config: {}, projectsDir: fx.root, settingsPath: fx.settingsPath, ...options });
  const base = await listen(t, server);
  const json = (route, body, method = "POST", headers = {}) => fetch(base + route, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { ...fx, base, json };
}

test("telemetry preserves significant cursor moves, normalizes geometry and deduplicates nearby context", () => {
  const context = { type: "context_change", context: { lens: "detail" } };
  const clean = cleanTelemetryEvents([
    { type: "pointermove", tMs: 0, x: 0.22009, y: -2 },
    { type: "pointermove", tMs: 10, x: 0.222, y: 0 },
    { type: "pointermove", tMs: 12, x: 0.98, y: 3 },
    { ...context, tMs: 201 }, { ...context, tMs: 400 }, { ...context, tMs: 900 },
    { type: "draw", tMs: 950, bbox: { width: 1.3, x: 0.1342 }, dom: { text: "x".repeat(2000) } },
  ]);
  assert.deepEqual(clean.map(e => e.tMs), [0, 12, 201, 900, 950]);
  assert.deepEqual(clean[0], { type: "pointermove", tMs: 0, x: 0.22, y: 0 });
  assert.equal(clean[1].y, 1);
  assert.deepEqual(clean.at(-1).bbox, { width: 1, x: 0.134 });
  assert.equal(clean.at(-1).dom.text.length, 512);
});

test("agent packet aligns speech, DOM, assets, playback ranges, annotations and keyframes", () => {
  const packet = buildAgentPacket({ meta: {
    id: "r", projectId: "demo", targetType: "reel", targetId: "intro", mode: "reels", durationMs: 5000,
    rawFile: "raw.mp4", optimizedFile: "agent-video.mp4", optimizationStatus: "ready", initialContext,
  }, events: cleanTelemetryEvents(events), keyframes: [{ ...frame, dataUrl: undefined, path: "frames/kf-01.jpg" }], transcript });
  assert.equal(packet.preferredMedia, "agent-video.mp4");
  assert.deepEqual(packet.mediaInspect.map(asset => asset.videoTimeRangeSec), [[3, 3.9], null]);
  const [click, draw, , chapter, consoleError, networkError] = packet.moments;
  assert.deepEqual(click.dom, events[0].dom);
  assert.equal(click.seq, 1);
  assert.equal(click.videoTimeSec, 3.9);
  assert.equal(click.spoken, transcript.text);
  assert.equal(click.keyframe, "frames/kf-01.jpg");
  assert.equal(draw.tool, "arrow");
  assert.deepEqual(draw.bbox, { x: 0.3, y: 0, width: 0.988 });
  assert.deepEqual(draw.laser, events[1].laser);
  assert.equal(chapter.variant, "after");
  assert.equal(chapter.assetPath, "after.jpg");
  assert.equal(chapter.lens, "detail");
  assert.equal(chapter.spoken, null);
  assert.equal(chapter.keyframe, null);
  assert.equal(consoleError.message, "asset unavailable");
  assert.equal(networkError.status, 404);
  assert.match(packet.summaryMarkdown, /Mude a seta/);
});

test("invalid keyframes publish no partial recordings and valid PNG buffers keep their type", t => {
  const { root, project } = fixture(t);
  for (const keyframes of [Array(49).fill(frame), [frame, { dataUrl: "data:image/png;base64,/9j/2Q==" }],
    [Buffer.alloc(2 * 1024 * 1024 + 1)], [{ dataUrl: "data:text/plain;base64,aGVsbG8=" }]]) {
    assert.throws(() => createRecording("demo", { keyframes }, root), /keyframe/i);
    assert.deepEqual(listRecordings("demo", {}, root), []);
  }
  const rec = createRecording("demo", { keyframes: [Buffer.from("89504e470d0a1a0a", "hex")] }, root);
  assert.equal(rec.keyframes[0].path, "frames/kf-01.png");
  assert.equal(fs.readdirSync(path.join(project.dataDir, "recordings")).length, 1);
  assert.deepEqual(fs.readdirSync(project.dir), ["project.json"]);
});

test("settings guard, persistence, defaults and SSE revision", async t => {
  const { json, base, settingsPath } = await setup(t);
  fs.writeFileSync(settingsPath, JSON.stringify({ updateChannel: "nightly", unrelated: "kept" }));
  const before = await (await fetch(base + "/api/state")).json();
  assert.deepEqual(before.recordingSettings, RECORDING_DEFAULTS);
  const endpoint = "/api/system/settings";
  assert.equal((await json(endpoint, {}, "POST", { Origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await json(endpoint, {}, "POST", { "Content-Type": "text/plain" })).status, 415);
  for (const patch of [{ missing: true }, { recordingAgentVariant: "anything" }, { recordingOptimizeVideo: "false" }, []]) {
    assert.equal((await json(endpoint, patch)).status, 400);
  }
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(base + "/api/events", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]) });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const changed = await (await json(endpoint, { recordingAgentVariant: "raw", recordingDefaultScope: "screen" })).json();
  assert.notEqual(changed.state.revision, before.revision);
  let stream = "";
  while (!stream.includes("recording_settings_updated")) stream += (await reader.read()).value;
  assert.ok(stream.includes('"revision":"' + changed.state.revision + '"'));
  controller.abort();
  assert.equal(loadStudioConfig(settingsPath).recordingAgentVariant, "raw");
  assert.equal(loadStudioConfig(settingsPath).unrelated, "kept");
  const status = await (await fetch(base + "/api/system/status")).json();
  assert.deepEqual(status.recordingSettings, changed.recordingSettings);
  fs.writeFileSync(settingsPath, "{");
  assert.throws(() => updateStudioLocalSettings({ recordingOptimizeVideo: false }, settingsPath));
  assert.equal(fs.readFileSync(settingsPath, "utf8"), "{");
});

test("HTTP capture, CLI feedback, ranges, resolution, dry run and idempotent settle", async t => {
  const { root, project, cli, base, json } = await setup(t);
  const collection = "/api/projects/demo/recordings";
  const created = await json(collection, { title: "Intro", mode: "reels", scope: "stage", targetType: "reel",
    targetId: "intro", initialContext, durationMs: 5000, keyframes: [frame], events, transcript });
  assert.equal(created.status, 201);
  const { recording, agentPacket, state } = await created.json();
  const id = recording.id;
  const member = collection + "/" + id;
  const media = "/media/demo/recordings/" + id + "/";
  assert.equal(state.projects[0].recordings[0].id, id);
  assert.equal(agentPacket.moments[0].keyframe, "frames/kf-01.jpg");
  assert.equal(agentPacket.preferredMedia, null);
  const bytes = Buffer.from("fixture audio webm");
  const uploaded = await fetch(base + member + "/media", { method: "POST", headers: { "Content-Type": "audio/webm;codecs=opus" }, body: bytes });
  assert.equal(uploaded.status, 200);
  assert.equal((await uploaded.json()).recording.rawBytes, bytes.length);
  assert.deepEqual((await (await fetch(base + collection + "?targetType=text_doc")).json()).recordings, []);
  assert.equal((await (await fetch(base + member)).json()).meta.id, id);
  const ranged = await fetch(base + media + "raw.webm", { headers: { Range: "bytes=1-5" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-type"), "audio/webm");
  assert.equal(await ranged.text(), bytes.subarray(1, 6).toString());
  for (const file of ["frames/kf-01.jpg", "agent-packet.json", "summary.md"]) {
    assert.equal((await fetch(base + media + file, { headers: { Range: "bytes=-2" } })).status, 206);
  }
  assert.equal((await fetch(base + media + "raw.webm", { headers: { Range: "bytes=9000-" } })).status, 416);
  for (const rel of ["..%2fmeta.json", "frames%2f..%2fmeta.json", "timeline.jsonl"]) {
    assert.ok((await fetch(base + media + rel)).status >= 400);
  }
  const dir = path.join(project.dataDir, "recordings", id);
  fs.symlinkSync(path.join(project.dir, "project.json"), path.join(dir, "frames", "kf-23.jpg"));
  assert.throws(() => resolveRecordingFile("demo", id, "frames/kf-23.jpg", root));
  const feedback = cli("feedback", "demo").recordings[0];
  assert.equal(fs.readFileSync(feedback.summaryPath, "utf8"), agentPacket.summaryMarkdown);
  assert.equal(JSON.parse(fs.readFileSync(feedback.preferredAgentPath)).recordingId, id);
  assert.equal(feedback.preferredMediaPath, null);
  assert.equal(feedback.keyframes.length, 1);
  assert.ok(fs.existsSync(feedback.keyframes[0]));
  assert.deepEqual(cli("recordings", "demo").recordings[0], feedback);
  await json("/api/system/settings", { recordingAgentVariant: "raw" });
  assert.equal(getRecording("demo", id, root).agentPacket.preferredMedia, "raw.webm");
  assert.equal(path.basename(cli("feedback", "demo").recordings[0].preferredMediaPath), "raw.webm");
  await json(member, { status: "resolved", title: "Revised" }, "PATCH");
  assert.deepEqual(cli("feedback", "demo").recordings, []);
  const projected = cli("settle", "demo", "--dry-run");
  assert.equal(projected.recordingsArchived, 1);
  assert.equal(projected.rawCleanedBytes, 0);
  assert.ok(fs.existsSync(path.join(dir, "raw.webm")));
  const settled = await (await json("/api/projects/demo/settle", {})).json();
  assert.equal(settled.recordingsArchived, 1);
  assert.equal(settled.remainingOpen.recordings, 0);
  assert.equal(settled.rawCleanedBytes, 0);
  assert.equal(settled.state.projects[0].archivedCounts.recordings, 1);
  assert.deepEqual(settled.state.projects[0].recordings, []);
  assert.deepEqual(Buffer.from(await (await fetch(base + media + "raw.webm")).arrayBuffer()), bytes);
  assert.equal((await (await fetch(base + media + "agent-packet.json")).json()).preferredMedia, "raw.webm");
  for (const file of ["summary.md", "meta.json", "frames/kf-01.jpg"]) assert.ok(fs.existsSync(path.join(dir, file)));
  assert.equal(cli("settle", "demo").rawCleanedBytes, 0);
  assert.equal(cli("settle", "demo").recordingsArchived, 0);
  const deleted = await fetch(base + member, { method: "DELETE", headers: { "Content-Type": "application/json" } });
  assert.equal(deleted.status, 200);
  assert.equal((await fetch(base + member)).status, 404);
});

test("audio upload transcribes through HTTP, honors scope and raw-retention settings", async t => {
  let transcriptions = 0;
  const stt = await listen(t, http.createServer(async (req, res) => {
    for await (const chunk of req) assert.ok(chunk.length);
    transcriptions++;
    res.end(JSON.stringify({ text: "Fala", segments: [{ start: 0.3, end: 0.7, text: "Fala" }] }));
  }));
  const { json, root, base, cli } = await setup(t, { config: { localSttUrl: stt } });
  await json("/api/system/settings", { recordingDefaultScope: "screen", recordingAutoCleanRawOnSettle: false });
  const collection = "/api/projects/demo/recordings";
  const { recording } = await (await json(collection, { events: [{ tMs: 350, type: "click" }] })).json();
  assert.equal(recording.scope, "screen");
  const member = collection + "/" + recording.id;
  const saved = await (await fetch(base + member + "/media", { method: "POST", headers: { "Content-Type": "audio/mp4" }, body: "audio" })).json();
  assert.equal(saved.transcript.segments[0].startMs, 300);
  assert.equal(transcriptions, 1);
  assert.equal(getRecording("demo", recording.id, root).agentPacket.moments[0].spoken, "Fala");
  await json(member, { status: "resolved" }, "PATCH");
  assert.equal((await (await json("/api/projects/demo/settle", { includeResolvedRecordings: false })).json()).recordingsArchived, 0);
  const result = cli("settle", "demo");
  assert.equal(result.recordingsArchived, 1);
  assert.equal(result.rawCleanedBytes, 0);
  assert.equal(fs.readFileSync(resolveRecordingFile("demo", recording.id, "raw.m4a", root), "utf8"), "audio");
});

test("a missing encoder or a replaced upload cannot overwrite the current packet", async t => {
  const { root, tmp } = fixture(t);
  const { id } = createRecording("demo", {}, root);
  const save = () => saveRecordingMedia("demo", id, Buffer.from("video"), { mime: "video/mp4", optimize: true }, root);
  const first = save();
  const rawPath = resolveRecordingFile("demo", id, "raw.mp4", root);
  const options = { projectId: "demo", recId: id, rawPath, outPath: path.join(path.dirname(rawPath), "agent-video.mp4"),
    rootDir: root, ffmpegPath: path.join(tmp, "absent") };
  const oldJob = optimizeRecordingVideoAsync({ ...options, mediaVersion: first.mediaVersion });
  const second = save();
  assert.equal(await oldJob, null);
  assert.equal(getRecording("demo", id, root).meta.optimizationStatus, "pending");
  updateRecording("demo", id, { transcript: "old" }, root, { mediaVersion: first.mediaVersion });
  assert.equal(getRecording("demo", id, root).meta.transcript.text, "");
  const result = await optimizeRecordingVideoAsync({ ...options, mediaVersion: second.mediaVersion });
  assert.equal(result.optimizationStatus, "failed");
  assert.equal(getRecording("demo", id, root).agentPacket.preferredMedia, null);
});

test("real ffmpeg compacts silent video and extracts a separate audio stream for STT", async t => {
  if (spawnSync("ffmpeg", ["-version"]).error?.code === "ENOENT") return t.skip("ffmpeg is optional");
  let receivedAudio = false;
  const stt = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    receivedAudio = Buffer.concat(chunks).includes(Buffer.from("voice.mp3"));
    res.end(JSON.stringify({ text: "Olá" }));
  }));
  const { json, base, tmp, root, cli } = await setup(t, { config: { localSttUrl: stt } });
  for (const withAudio of [false, true]) {
    const input = path.join(tmp, withAudio ? "audio.mp4" : "silent.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=10",
      ...(withAudio ? ["-f", "lavfi", "-i", "sine=frequency=440"] : []), "-t", "1", "-c:v", "libx264", input]);
    const collection = "/api/projects/demo/recordings";
    const { recording } = await (await json(collection, { title: path.basename(input) })).json();
    const saved = await (await fetch(base + collection + "/" + recording.id + "/media", {
      method: "POST", headers: { "Content-Type": "video/mp4" }, body: fs.readFileSync(input),
    })).json();
    assert.equal(saved.transcript.text, withAudio ? "Olá" : "");
    assert.equal(receivedAudio, withAudio);
    for (let i = 0; i < 150 && getRecording("demo", recording.id, root).meta.optimizationStatus === "pending"; i++) await delay(40);
    const { meta, agentPacket } = getRecording("demo", recording.id, root);
    assert.equal(meta.optimizationStatus, "ready");
    assert.ok(meta.optimizedBytes > 0);
    assert.equal(agentPacket.preferredMedia, "agent-video.mp4");
    const row = cli("feedback", "demo").recordings.find(r => r.id === recording.id);
    assert.ok(fs.existsSync(row.preferredMediaPath));
  }
});

test("telemetry keeps pan pixels, listRecordings skips orphan dirs, and raw falls back to optimized after settle", () => {
  const cleaned = cleanTelemetryEvents([
    { tMs: 100, type: "context_change", pan: { x: 120, y: -340 }, x: 1.5, y: -0.2 },
  ]);
  assert.deepEqual(cleaned[0].pan, { x: 120, y: -340 });
  assert.equal(cleaned[0].x, 1);
  assert.equal(cleaned[0].y, 0);

  const pkt = buildAgentPacket({
    meta: { id: "rec-1", projectId: "demo", status: "resolved", durationMs: 2000, scope: "stage", mode: "design", targetType: "bundle_item", targetId: "A1", rawFile: null, optimizedFile: "agent-video.mp4", optimizationStatus: "ready" },
    agentVariant: "raw",
  });
  assert.equal(pkt.preferredMedia, "agent-video.mp4");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-rec-orphan-"));
  try {
    const root = path.join(tmp, "projects");
    createProject({ id: "demo", name: "Demo" }, root);
    const rec = createRecording("demo", { title: "Valid" }, root);
    fs.mkdirSync(path.join(root, "demo", "recordings", "rec-orphan-empty"), { recursive: true });
    const rows = listRecordings("demo", {}, root);
    assert.deepEqual(rows.map(r => r.id), [rec.id]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("video play-along telemetry correlates speech segments and VAD bursts to exact video timestamps and keyframes", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-rec-video-sync-"));
  try {
    const root = path.join(tmp, "projects");
    createProject({ id: "demo", name: "Demo" }, root);
    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const rec = createRecording("demo", {
      title: "Launch video review",
      mode: "reels",
      targetType: "reel",
      targetId: "launch-v5",
      durationMs: 12000,
      initialContext: { mode: "reels", assetType: "reel", assetPath: "launch.mp4", itemId: "launch-v5", videoTimeSec: 0, videoPaused: true, playbackRate: 1 },
      events: [
        { tMs: 1000, type: "video_play", videoTimeSec: 10, videoPaused: false, playbackRate: 1 },
        { tMs: 2000, type: "video_tick", videoTimeSec: 11, videoPaused: false, playbackRate: 1 },
        { tMs: 2500, type: "speech_start", seq: 1, videoTimeSec: 11.5, videoPaused: false, playbackRate: 1 },
        { tMs: 4000, type: "video_tick", videoTimeSec: 13, videoPaused: false, playbackRate: 1 },
        { tMs: 4500, type: "speech_end", seq: 1, speechDurationMs: 2000, videoStartSec: 11.5, videoEndSec: 13.5, videoTimeSec: 13.5 },
        { tMs: 6000, type: "video_pause", videoTimeSec: 15, videoPaused: true, playbackRate: 1 },
        { tMs: 8000, type: "speech_start", seq: 2, videoTimeSec: 15, videoPaused: true, playbackRate: 1 },
        { tMs: 9500, type: "speech_end", seq: 2, speechDurationMs: 1500, videoStartSec: 15, videoEndSec: 15, videoTimeSec: 15 },
        { tMs: 10000, type: "video_seek", videoTimeSec: 42, videoPaused: true, playbackRate: 1 },
      ],
      keyframes: [
        { tMs: 2500, reason: "speech_start", seq: 1, videoTimeSec: 11.5, buffer: jpegBuf },
        { tMs: 6000, reason: "video_pause", videoTimeSec: 15, buffer: jpegBuf },
        { tMs: 10000, reason: "video_seek", videoTimeSec: 42, buffer: jpegBuf },
      ],
    }, root);

    // 1. Before STT segments arrive, VAD bursts populate videoTimeline cleanly and video_tick is excluded from moments
    const vadPacket = getRecording("demo", rec.id, root).agentPacket;
    assert.equal(vadPacket.moments.some((m) => m.type === "video_tick"), false);
    assert.equal(vadPacket.keyframes[0].videoTimeSec, 11.5);
    assert.equal(vadPacket.videoTimeline.length, 2);
    assert.equal(vadPacket.videoTimeline[0].source, "vad");
    assert.equal(vadPacket.videoTimeline[0].videoStartSec, 11.5);
    assert.equal(vadPacket.videoTimeline[0].videoEndSec, 13.5);
    assert.equal(vadPacket.videoTimeline[0].keyframe, "frames/kf-01.jpg");
    assert.equal(vadPacket.videoTimeline[1].videoStartSec, 15);
    assert.equal(vadPacket.videoTimeline[1].videoEndSec, 15);
    assert.equal(vadPacket.videoTimeline[1].keyframe, "frames/kf-02.jpg");

    // 2. When STT returns timed segments, videoTimeline maps every spoken segment via piecewise-linear interpolation
    updateRecording("demo", rec.id, {
      transcript: {
        provider: "fixture",
        text: "Legenda rápida aqui. Pausa no frame quinze.",
        segments: [
          { start: 2.5, end: 4.5, text: "Legenda rápida aqui." },
          { start: 8.0, end: 9.5, text: "Pausa no frame quinze." },
        ],
      },
    }, root);
    const sttPacket = getRecording("demo", rec.id, root).agentPacket;
    assert.equal(sttPacket.videoTimeline.length, 2);
    assert.equal(sttPacket.videoTimeline[0].source, "transcript");
    assert.equal(sttPacket.videoTimeline[0].videoStartSec, 11.5);
    assert.equal(sttPacket.videoTimeline[0].videoEndSec, 13.5);
    assert.equal(sttPacket.videoTimeline[0].text, "Legenda rápida aqui.");
    assert.equal(sttPacket.videoTimeline[0].keyframe, "frames/kf-01.jpg");
    assert.equal(sttPacket.videoTimeline[1].videoStartSec, 15);
    assert.equal(sttPacket.videoTimeline[1].videoEndSec, 15);
    assert.equal(sttPacket.videoTimeline[1].keyframe, "frames/kf-02.jpg");
    assert.match(sttPacket.summaryMarkdown, /## Video timeline/);
    assert.match(sttPacket.summaryMarkdown, /video @00:11\.5–00:13\.5/);
    assert.match(sttPacket.summaryMarkdown, /frames\/kf-01\.jpg/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("global cross-project recording routes feedback across projects and merges paused VAD bursts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-rec-global-"));
  try {
    const root = path.join(tmp, "projects");
    createProject({ id: "alpha", name: "Alpha" }, root);
    createProject({ id: "beta", name: "Beta" }, root);
    const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

    const rec = createRecording("alpha", {
      title: "Global review across Alpha and Beta",
      mode: "hq",
      targetType: "project",
      targetId: "alpha",
      durationMs: 14000,
      initialContext: { projectId: "alpha", projectName: "Alpha", mode: "reels", targetType: "reel", targetId: "r-intro", itemId: "r-intro", assetType: "video", assetPath: "intro.mp4", videoTimeSec: 4 },
      events: [
        // Two consecutive paused VAD bursts at 4.0s within 4s gap -> should merge into 1 videoTimeline row
        { tMs: 1000, type: "speech_start", seq: 1, videoTimeSec: 4, videoPaused: true },
        { tMs: 2200, type: "speech_end", seq: 1, videoStartSec: 4, videoEndSec: 4, videoTimeSec: 4 },
        { tMs: 3600, type: "speech_start", seq: 2, videoTimeSec: 4.05, videoPaused: true },
        { tMs: 5000, type: "speech_end", seq: 2, videoStartSec: 4.05, videoEndSec: 4.05, videoTimeSec: 4.05 },
        // Reviewer switches seamlessly to project "beta" in Design mode
        { tMs: 7000, type: "context_change", context: { projectId: "beta", projectName: "Beta", mode: "design", targetType: "bundle_item", bundleId: "nav-v2", targetId: "B1", itemId: "B1", assetType: "image", assetPath: "after.png", title: "Header B1" } },
        { tMs: 8000, type: "click", x: 0.5, y: 0.2 },
      ],
      keyframes: [
        { tMs: 1000, reason: "speech_start", seq: 1, videoTimeSec: 4, projectId: "alpha", mode: "reels", targetId: "r-intro", buffer: jpegBuf },
        { tMs: 8000, reason: "click", seq: 1, projectId: "beta", mode: "design", targetId: "B1", buffer: jpegBuf },
      ],
    }, root);

    const { meta, agentPacket } = getRecording("alpha", rec.id, root);
    assert.deepEqual(meta.projectsTouched, ["alpha", "beta"]);
    assert.deepEqual(agentPacket.projectsTouched, ["alpha", "beta"]);
    assert.equal(agentPacket.byProject.length, 2);
    assert.equal(agentPacket.byProject[1].projectId, "beta");
    assert.ok(agentPacket.byProject[1].keyframes.includes("frames/kf-02.jpg"));
    assert.equal(agentPacket.videoTimeline.length, 1, "consecutive paused VAD bursts at same video timestamp merge");
    assert.equal(agentPacket.videoTimeline[0].startMs, 1000);
    assert.equal(agentPacket.videoTimeline[0].endMs, 5000);
    assert.match(agentPacket.summaryMarkdown, /## By project & target/);
    assert.match(agentPacket.summaryMarkdown, /global \(alpha, beta\)/);

    const betaFeedback = recordingFeedback("beta", { status: "open" }, root);
    assert.equal(betaFeedback.length, 1);
    assert.equal(betaFeedback[0].id, rec.id);
    assert.equal(betaFeedback[0].routedFromProject, "alpha");
    assert.equal(betaFeedback[0].globalSession, true);
    assert.ok(fs.existsSync(betaFeedback[0].preferredAgentPath));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("recording media STT prefers the configured timestamp model", async t => {
  const seenModels = [];
  const stt = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const match = body.match(/name="model"\r\n\r\n([^\r\n]+)/);
    if (match) seenModels.push(match[1]);
    res.end(JSON.stringify({ text: "Linha com tempo", segments: [{ start: 0.5, end: 1.5, text: "Linha com tempo" }] }));
  }));
  const { json, base } = await setup(t, { config: { localSttUrl: stt, localSttTimestampModel: "timed-model" } });
  const { recording } = await (await json("/api/projects/demo/recordings", { title: "Timed STT" })).json();
  const saved = await (await fetch(base + `/api/projects/demo/recordings/${recording.id}/media`, {
    method: "POST", headers: { "Content-Type": "audio/mp4" }, body: "audio",
  })).json();
  assert.equal(seenModels[0], "timed-model");
  assert.equal(saved.transcript.segments.length, 1);
});
