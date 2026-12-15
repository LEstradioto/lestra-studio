import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createProject } from "../packages/core/projects.mjs";
import {
  MAX_RECORDING_DURATION_MS, MAX_RECORDING_KEYFRAMES, appendRecordingChunk, buildAgentPacket,
  checkpointRecording, cleanTelemetryEvents, cleanupSettledRecordings, computeFfmpegTimeoutMs,
  createRecording, finalizeRecording, getRecording, listRecordings, optimizeRecordingVideoAsync,
  recordingFeedback, recoverStaleRecordings, resolveRecordingFile, saveRecordingMedia,
  saveRecordingMediaFromFile, updateRecording,
} from "../packages/core/recordings.mjs";
import { RECORDING_DEFAULTS, loadStudioConfig, updateStudioLocalSettings } from "../packages/core/storage.mjs";
import { streamRequestToFile } from "../packages/server/http.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { transcribeRecordingFile } from "../packages/server/upload.mjs";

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
  for (const keyframes of [Array(MAX_RECORDING_KEYFRAMES + 1).fill(frame), [frame, { dataUrl: "data:image/png;base64,/9j/2Q==" }],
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

test("incremental streaming chunks, idempotent seq retries, checkpoints, finalize and 3-digit keyframes", async t => {
  const { json, base, root } = await setup(t);

  // Start an in-progress live recording (stays hidden from listRecordings & feedback until finalized)
  const started = await (await json("/api/projects/demo/recordings", {
    inProgress: true, title: "Long walkthrough", mode: "design", targetType: "project", hasVideo: true, hasAudio: true,
  })).json();
  const id = started.recording.id;
  assert.equal(started.recording.inProgress, true);
  assert.deepEqual(listRecordings("demo", {}, root), []);
  assert.deepEqual(recordingFeedback("demo", { status: "open" }, root), []);

  // Cross-origin chunk rejected with 403; bad MIME rejected with 415
  const chunkUrl = base + `/api/projects/demo/recordings/${id}/media/chunk`;
  assert.equal((await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", Origin: "https://evil.example", "X-Chunk-Seq": "0" }, body: "abc",
  })).status, 403);
  assert.equal((await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "text/plain", "X-Chunk-Seq": "0" }, body: "abc",
  })).status, 415);

  // Append chunk 0, duplicate retry chunk 0 (idempotent!), out-of-order chunk 2 (409!), then chunk 1
  const c0 = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "0" }, body: Buffer.from("HEADER-"),
  })).json();
  assert.equal(c0.ok, true);
  assert.equal(c0.duplicate, false);
  assert.equal(c0.rawBytes, 7);
  const c0Dup = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "0" }, body: Buffer.from("HEADER-"),
  })).json();
  assert.equal(c0Dup.duplicate, true);
  assert.equal(c0Dup.rawBytes, 7, "Retried chunk seq 0 must not double-append bytes");
  assert.equal((await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "2" }, body: Buffer.from("SKIP"),
  })).status, 409);
  assert.equal((await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/mp4", "X-Chunk-Seq": "1" }, body: Buffer.from("MISMATCH"),
  })).status, 415);
  const c1 = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "1" }, body: Buffer.from("BODY-123"),
  })).json();
  assert.equal(c1.rawBytes, 15);

  // Checkpoint flushes telemetry + 105 keyframes (proves 3-digit kf-105.jpg works end-to-end!)
  const cp1 = await (await json(`/api/projects/demo/recordings/${id}/checkpoint`, {
    durationMs: 120_000,
    events: [{ tMs: 1000, type: "click", x: 0.2, y: 0.3 }],
    keyframes: Array.from({ length: 105 }, (_, i) => ({ ...frame, tMs: i * 1000 })),
  })).json();
  assert.equal(cp1.ok, true);
  assert.equal(cp1.keyframeCount, 105);
  assert.equal(cp1.eventCount, 1);

  // Finalize publishes the recording cleanly and is idempotent on repeat calls
  const fin1 = await (await json(`/api/projects/demo/recordings/${id}/finalize`, {
    durationMs: 185_000,
    events: [{ tMs: 180_000, type: "chapter", key: "M" }],
    keyframes: [{ ...frame, tMs: 180_000 }],
  })).json();
  assert.equal(fin1.ok, true);
  assert.equal(fin1.alreadyFinalized, false);
  assert.equal(fin1.recording.inProgress, false);
  assert.equal(fin1.recording.durationMs, 185_000);
  assert.equal(fin1.recording.keyframeCount, 106);
  assert.equal(fin1.recording.eventCount, 2);

  const fin2 = await (await json(`/api/projects/demo/recordings/${id}/finalize`, { durationMs: 999_999 })).json();
  assert.equal(fin2.alreadyFinalized, true);
  assert.equal(fin2.recording.durationMs, 185_000);

  // Exact concatenated bytes on disk, visible in listRecordings, and 3-digit keyframe served over HTTP
  const rawFile = resolveRecordingFile("demo", id, "raw.webm", root);
  assert.equal(fs.readFileSync(rawFile, "utf8"), "HEADER-BODY-123");
  assert.equal(listRecordings("demo", {}, root).length, 1);
  const kf106 = await fetch(base + `/media/demo/recordings/${id}/frames/kf-106.jpg`);
  assert.equal(kf106.status, 200);
});

test("crash recovery auto-finalizes stale recordings with data, cleans empty drafts, and preserves active ones", t => {
  const { root } = fixture(t);

  // 1. Stale draft with chunks & events -> recovered
  const withData = createRecording("demo", { inProgress: true, title: "Crashed mid-session", hasVideo: true }, root);
  appendRecordingChunk("demo", withData.id, Buffer.from("PARTIAL-WEBM"), { mime: "video/webm", seq: 0 }, root);

  // 2. Stale empty draft -> cleaned up
  const empty = createRecording("demo", { inProgress: true, title: "Empty draft" }, root);

  // 3. Active fresh draft -> untouched
  const fresh = createRecording("demo", { inProgress: true, title: "Still recording" }, root);

  // Backdate the first two recordings' lastChunkAt by 5 minutes
  const oldIso = new Date(Date.now() - 5 * 60_000).toISOString();
  for (const recId of [withData.id, empty.id]) {
    const metaPath = path.join(path.dirname(resolveRecordingFile("demo", recId, "agent-packet.json", root)), "meta.json");
    const m = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    m.lastChunkAt = oldIso;
    fs.writeFileSync(metaPath, JSON.stringify(m));
  }

  const recovered = recoverStaleRecordings(root, { staleAfterMs: 60_000 });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].meta.id, withData.id);
  assert.equal(recovered[0].meta.inProgress, false);
  assert.equal(recovered[0].meta.recovered, true);

  const visible = listRecordings("demo", {}, root);
  assert.deepEqual(visible.map(r => r.id), [withData.id]);
  const allIncludingLive = listRecordings("demo", { includeInProgress: true }, root);
  assert.deepEqual(allIncludingLive.map(r => r.id).sort(), [fresh.id, withData.id].sort(), "Empty crashed draft removed, fresh live draft preserved");
});

test("media chunk safety ceilings and ffmpeg timeout scaling protect memory and disk", t => {
  const { root } = fixture(t);
  const rec = createRecording("demo", { inProgress: true, title: "Ceiling test", hasVideo: true }, root);
  appendRecordingChunk("demo", rec.id, Buffer.alloc(60, 1), { mime: "video/webm", seq: 0, maxBytes: 100 }, root);
  assert.throws(
    () => appendRecordingChunk("demo", rec.id, Buffer.alloc(50, 2), { mime: "video/webm", seq: 1, maxBytes: 100 }, root),
    (err) => err.statusCode === 413 && err.code === "MEDIA_SIZE_LIMIT",
  );
  assert.throws(
    () => appendRecordingChunk("demo", rec.id, Buffer.alloc(50, 2), { mime: "video/webm", seq: 1, maxChunkBytes: 32 }, root),
    (err) => err.statusCode === 413,
  );
  assert.equal(fs.statSync(resolveRecordingFile("demo", rec.id, "raw.webm", root)).size, 60, "Rejected oversized chunk leaves disk bytes intact");
  assert.equal(computeFfmpegTimeoutMs(10_000, 500_000), 120_000);
  assert.ok(computeFfmpegTimeoutMs(600_000, 50 * 1024 * 1024) >= 360_000);
  assert.equal(computeFfmpegTimeoutMs(10 * 3600 * 1000, 2 * 1024 * 1024 * 1024), 30 * 60 * 1000);
});

test("segmented STT splits multi-slice media with real ffmpeg and offsets timestamps accurately", async t => {
  if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0) return t.skip("ffmpeg unavailable");
  const { root } = fixture(t);
  const rec = createRecording("demo", { title: "Long audio", hasVideo: true, hasAudio: true }, root);
  const tmpWebm = path.join(os.tmpdir(), `studio-seg-stt-${Date.now()}.webm`);
  t.after(() => fs.rmSync(tmpWebm, { force: true }));
  execFileSync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=black:s=64x64:d=5:r=4",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
    "-c:v", "libvpx", "-c:a", "libopus", tmpWebm,
  ]);
  const meta = saveRecordingMedia("demo", rec.id, fs.readFileSync(tmpWebm), { mime: "video/webm", optimize: false }, root);
  const rawPath = resolveRecordingFile("demo", rec.id, "raw.webm", root);

  const calls = [];
  const merged = await transcribeRecordingFile(rawPath, meta, {
    ffmpegPath: "ffmpeg",
    segmentSec: 2,
    transcribeAudioBuffer: async (buf, mime) => {
      const idx = calls.length;
      calls.push({ bytes: buf.length, mime });
      return {
        ok: true,
        provider: "mock-whisper",
        text: `Part ${idx + 1}`,
        segments: [{ start: 0.2, end: 1.4, text: `Part ${idx + 1}` }],
      };
    },
  });
  assert.equal(calls.length, 3, "5s audio with 2s segmentSec splits into 3 slices");
  assert.equal(merged.ok, true);
  assert.equal(merged.text, "Part 1 Part 2 Part 3");
  assert.equal(merged.segments.length, 3);
  assert.ok(merged.segments[0].start < 0.5);
  assert.ok(merged.segments[1].start >= 1.8 && merged.segments[1].start <= 2.6, `Expected slice 2 shifted ~2s, got ${merged.segments[1].start}`);
  assert.ok(merged.segments[2].start >= 3.8 && merged.segments[2].start <= 4.6, `Expected slice 3 shifted ~4s, got ${merged.segments[2].start}`);

  // Partial slice failure must NOT report ok:true (retried once, flags partial failure)
  let sliceAttempts = 0;
  const partial = await transcribeRecordingFile(rawPath, meta, {
    ffmpegPath: "ffmpeg",
    segmentSec: 2,
    transcribeAudioBuffer: async () => {
      sliceAttempts += 1;
      // Fail slice #2 on both initial attempt (call 2) and retry (call 3)
      if (sliceAttempts === 2 || sliceAttempts === 3) return { ok: false, error: "stt timeout" };
      return { ok: true, provider: "mock-whisper", text: `Ok ${sliceAttempts}`, segments: [{ start: 0.1, end: 0.8, text: `Ok ${sliceAttempts}` }] };
    },
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.failedSlices, [1]);
  assert.equal(partial.segments.length, 2);
});

test("streaming integrity: mismatch/MIME/symlink/duration guards, checkpoint idempotency, rollback, closing grace and SSE state contract", async t => {
  const { json, base, root } = await setup(t);

  // 1. Duration ceiling enforced on create, checkpoint, and finalize (#13)
  assert.throws(
    () => createRecording("demo", { durationMs: MAX_RECORDING_DURATION_MS + 50_000 }, root),
    (err) => err.statusCode === 400 && err.code === "DURATION_LIMIT",
  );

  // 2. Start inProgress recording returns updated state (#14)
  const started = await (await json("/api/projects/demo/recordings", {
    inProgress: true, title: "Integrity check", mode: "design", targetType: "project", hasVideo: true, hasAudio: true,
  })).json();
  assert.ok(started.state?.revision, "POST /recordings inProgress returns state");
  const id = started.recording.id;

  // 3. Full /media upload rejected while inProgress (#9)
  assert.equal((await fetch(base + `/api/projects/demo/recordings/${id}/media`, {
    method: "POST", headers: { "Content-Type": "video/webm" }, body: Buffer.from("FULL"),
  })).status, 409);

  // 4. Chunk append, altered retry rejected with 409 CHUNK_MISMATCH (#1), exact MIME mismatch rejected with 415 (#9)
  const chunkUrl = base + `/api/projects/demo/recordings/${id}/media/chunk`;
  const r0 = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "0" }, body: Buffer.from("AAA"),
  })).json();
  assert.ok(r0.state?.revision, "POST /media/chunk returns state");
  const badRetry = await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "0" }, body: Buffer.from("AAABBB"),
  });
  assert.equal(badRetry.status, 409);
  assert.equal((await badRetry.json()).code, "CHUNK_MISMATCH");
  const mimeSwitch = await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "audio/webm", "X-Chunk-Seq": "1" }, body: Buffer.from("BBB"),
  });
  assert.equal(mimeSwitch.status, 415, "Switching video/webm -> audio/webm on same recording must be rejected");

  // 5. Partial raw file tail reconciled back to committed meta.rawBytes before next append (#6)
  const rawPath = resolveRecordingFile("demo", id, "raw.webm", root);
  fs.appendFileSync(rawPath, Buffer.from("CORRUPT-TAIL"));
  const r1 = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "1" }, body: Buffer.from("BBB"),
  })).json();
  assert.equal(r1.rawBytes, 6);
  assert.equal(fs.readFileSync(rawPath, "utf8"), "AAABBB");

  // 6. Invalid 2nd keyframe in checkpoint leaves zero orphan frames and lets retry succeed (#6),
  //    and idempotent checkpointSeq retry does not duplicate events or frames (#7)
  assert.throws(
    () => checkpointRecording("demo", id, {
      checkpointSeq: 0,
      events: [{ tMs: 100, type: "click" }],
      keyframes: [frame, { dataUrl: "data:image/png;base64,/9j/2Q==" }],
    }, root),
    /keyframe/i,
  );
  const cp0 = await (await json(`/api/projects/demo/recordings/${id}/checkpoint`, {
    checkpointSeq: 0,
    durationMs: 1500,
    events: [{ tMs: 100, type: "click" }],
    keyframes: [frame],
  })).json();
  assert.ok(cp0.state?.revision, "POST /checkpoint returns state");
  assert.equal(cp0.eventCount, 1);
  assert.equal(cp0.keyframeCount, 1);
  const cp0Dup = await (await json(`/api/projects/demo/recordings/${id}/checkpoint`, {
    checkpointSeq: 0,
    durationMs: 1500,
    events: [{ tMs: 100, type: "click" }],
    keyframes: [frame],
  })).json();
  assert.equal(cp0Dup.duplicate, true);
  assert.equal(cp0Dup.eventCount, 1);
  assert.equal(cp0Dup.keyframeCount, 1);

  // 7. pagehide closing intent allows in-flight chunk to land before grace-window recovery (#2)
  const closingCp = await (await json(`/api/projects/demo/recordings/${id}/checkpoint`, {
    durationMs: 2500, closing: true, expectedChunkSeq: 2,
  })).json();
  assert.equal(closingCp.ok, true);
  assert.equal(recoverStaleRecordings(root, { closingGraceMs: 5000 }).length, 0, "Grace window keeps recording open for in-flight chunk");
  const r2 = await (await fetch(chunkUrl, {
    method: "POST", headers: { "Content-Type": "video/webm", "X-Chunk-Seq": "2" }, body: Buffer.from("CCC"),
  })).json();
  assert.equal(r2.rawBytes, 9);
  const recList = recoverStaleRecordings(root, { closingGraceMs: 0 });
  assert.equal(recList.length, 1);
  assert.equal(fs.readFileSync(rawPath, "utf8"), "AAABBBCCC");

  // 8. Finalize after recovery with trailing unpersisted events must reject with 409 instead of silently dropping (#3)
  assert.throws(
    () => finalizeRecording("demo", id, { events: [{ tMs: 3000, type: "chapter" }] }, root),
    (err) => err.statusCode === 409 && err.code === "RECORDING_ALREADY_FINALIZED",
  );

  // 9. Symlink sources rejected by saveRecordingMediaFromFile & appendRecordingChunk (#12)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-sym-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const realTarget = path.join(tmpDir, "real.bin");
  const symSource = path.join(tmpDir, "link.bin");
  fs.writeFileSync(realTarget, "SECRET");
  fs.symlinkSync(realTarget, symSource);
  const rec2 = createRecording("demo", { title: "Symlink guard" }, root);
  assert.throws(() => saveRecordingMediaFromFile("demo", rec2.id, symSource, { mime: "video/webm" }, root), /symlink/i);
  const rec3 = createRecording("demo", { inProgress: true, title: "Symlink chunk guard" }, root);
  assert.throws(() => appendRecordingChunk("demo", rec3.id, symSource, { mime: "video/webm", seq: 0 }, root), /symlink/i);

  // 10. streamRequestToFile must not delete a preexisting file on EEXIST (#11)
  const { Readable } = await import("node:stream");
  await assert.rejects(() => streamRequestToFile(Readable.from([Buffer.from("new")]), realTarget, 1024), /EEXIST/);
  assert.equal(fs.readFileSync(realTarget, "utf8"), "SECRET");

  // 11. Archiving a resolved recording clears pending transcriptStatus (#10)
  updateRecording("demo", rec2.id, { status: "resolved", transcriptStatus: "pending" }, root);
  cleanupSettledRecordings("demo", { cleanRaw: false }, root);
  assert.equal(getRecording("demo", rec2.id, root).meta.transcriptStatus, "none");

  // 12. Retrying chunk seq 0 with identical bytes but different MIME rejected with 415 (#9),
  //     retried checkpoint with divergent event rejected with 409 CHECKPOINT_MISMATCH (#7),
  //     and truncated raw file below committed rawBytes fails closed with 500 RECORDING_CORRUPT (#6)
  appendRecordingChunk("demo", rec3.id, Buffer.from("AAA"), { mime: "video/webm", seq: 0 }, root);
  assert.throws(
    () => appendRecordingChunk("demo", rec3.id, Buffer.from("AAA"), { mime: "audio/webm", seq: 0 }, root),
    (err) => err.statusCode === 415,
  );
  checkpointRecording("demo", rec3.id, { checkpointSeq: 0, events: [{ tMs: 100, type: "click" }] }, root);
  assert.throws(
    () => checkpointRecording("demo", rec3.id, { checkpointSeq: 0, events: [{ tMs: 100, type: "chapter" }] }, root),
    (err) => err.statusCode === 409 && err.code === "CHECKPOINT_MISMATCH",
  );
  fs.truncateSync(resolveRecordingFile("demo", rec3.id, "raw.webm", root), 1);
  assert.throws(
    () => appendRecordingChunk("demo", rec3.id, Buffer.from("BBB"), { mime: "video/webm", seq: 1 }, root),
    (err) => err.statusCode === 500 && err.code === "RECORDING_CORRUPT",
  );
  assert.throws(
    () => finalizeRecording("demo", rec3.id, { durationMs: 1000 }, root),
    (err) => err.statusCode === 500 && err.code === "RECORDING_CORRUPT",
  );

  // 13. Closing grace window with expectedChunkSeq:-1 stays open inside grace window (#2),
  //     and idempotent finalize retry with identical trailing events returns alreadyFinalized:true (#3)
  const rec4 = createRecording("demo", { inProgress: true, title: "Grace and finalize retry" }, root);
  checkpointRecording("demo", rec4.id, { closing: true, expectedChunkSeq: -1, durationMs: 500 }, root);
  assert.equal(recoverStaleRecordings(root, { closingGraceMs: 5000 }).length, 0);
  const trailing = [{ tMs: 500, type: "chapter", key: "M" }];
  const fA = finalizeRecording("demo", rec4.id, { durationMs: 1000, events: trailing }, root);
  assert.equal(fA.alreadyFinalized, false);
  const fB = finalizeRecording("demo", rec4.id, { durationMs: 1000, events: trailing }, root);
  assert.equal(fB.alreadyFinalized, true, "Identical finalize retry after lost response must succeed idempotently");

  // 14. streamRequestToFile attaches limitCode on 413 (#4) and FIFO source rejects without blocking (#12)
  const overflowTarget = path.join(tmpDir, "over.bin");
  await assert.rejects(
    () => streamRequestToFile(Readable.from([Buffer.alloc(20)]), overflowTarget, 10, { limitCode: "CHUNK_TOO_LARGE" }),
    (err) => err.statusCode === 413 && err.code === "CHUNK_TOO_LARGE",
  );
  assert.equal(fs.existsSync(overflowTarget), false);
  if (process.platform !== "win32" && spawnSync("mkfifo", [path.join(tmpDir, "pipe.fifo")]).status === 0) {
    assert.throws(
      () => appendRecordingChunk("demo", rec4.id, path.join(tmpDir, "pipe.fifo"), { mime: "video/webm", seq: 0 }, root),
      (err) => err.statusCode === 400,
    );
  }

  // 15. Multi-byte UTF-8 straddling the 256 KiB boundary in timeline.jsonl decodes cleanly (#13)
  const rec5 = createRecording("demo", { inProgress: true, title: "UTF-8 boundary" }, root);
  const padEvents = Array.from({ length: 520 }, (_, i) => ({
    tMs: i * 10, type: "chapter", note: "x".repeat(480) + "ação-" + i,
  }));
  checkpointRecording("demo", rec5.id, { checkpointSeq: 0, durationMs: 5200, events: padEvents }, root);
  finalizeRecording("demo", rec5.id, { durationMs: 5200 }, root);
  const pkt5 = getRecording("demo", rec5.id, root).agentPacket;
  assert.equal(pkt5.moments.length, 520);
  assert.ok(pkt5.moments.every((m, i) => m.note.endsWith(`ação-${i}`)), "No UTF-8 replacement chars across 256 KiB read boundary");
});
