import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { listProjects, projectDataDir, projectDir, withProjectFileLock } from "./projects.mjs";
import {
  PROJECTS_DIR, assertSafeSegment, ensureDir, loadStudioConfig, newId,
  readJsonLines, resolveInside, writeJsonAtomic, writeJsonLinesAtomic,
} from "./storage.mjs";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const assetKeys = ["projectId", "projectName", "mode", "targetType", "targetId", "bundleId", "title", "assetType", "assetPath", "itemId", "variant", "lens", "videoTimeSec"];
const coordinateKeys = new Set(["x", "y", "x1", "x2", "y1", "y2", "nx", "ny"]);
const text = (value, max = 512) => typeof value === "string" ? value.slice(0, max) : "";
const ms = value => Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0;
const object = value => value && typeof value === "object" && !Array.isArray(value);

function bounded(value, key = "", depth = 0, inBox = false, parentKey = "") {
  if (typeof value === "string") return text(value);
  if (typeof value === "number" && parentKey !== "pan" && (coordinateKeys.has(key) || inBox && ["width", "height", "w", "h"].includes(key))) {
    return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > 5) return null;
  if (Array.isArray(value)) return value.slice(0, 128).map(v => bounded(v, key, depth + 1, inBox, parentKey));
  return Object.fromEntries(Object.entries(value).slice(0, 64).map(([k, v]) => [
    k.slice(0, 128), bounded(v, k, depth + 1, inBox || k === "bbox", key),
  ]));
}

export function cleanTelemetryEvents(events) {
  const result = [];
  let previousContext;
  let previousTime;
  for (const raw of [...events].filter(e => object(e) && typeof e.type === "string").sort((a, b) => ms(a.tMs) - ms(b.tMs))) {
    const event = { ...bounded(raw), tMs: ms(raw.tMs) };
    const prev = result.at(-1);
    if (event.type === "context_change") {
      const { tMs, seq, ...context } = event;
      const duplicate = tMs - previousTime <= 250 && isDeepStrictEqual(context, previousContext);
      previousContext = context;
      previousTime = tMs;
      if (duplicate) continue;
    } else {
      previousContext = undefined;
    }
    if (event.type === "pointermove" && prev?.type === "pointermove" && event.tMs - prev.tMs < 250 &&
        Math.hypot((event.x ?? 0) - (prev.x ?? 0), (event.y ?? 0) - (prev.y ?? 0)) < 0.08) continue;
    result.push(event);
  }
  return result;
}

function normalizedTranscript(value = {}) {
  const segments = Array.isArray(value?.segments) ? value.segments.map(s => ({
    startMs: ms(s?.startMs ?? s?.start * 1000),
    endMs: ms(s?.endMs ?? s?.end * 1000),
    text: text(s?.text, 16000).trim(),
  })).filter(s => s.text).sort((a, b) => a.startMs - b.startMs) : [];
  return {
    text: text(typeof value === "string" ? value : value?.text, 1000000) || segments.map(s => s.text).join(" "),
    provider: text(value?.provider, 128), segments,
  };
}

function preferredMedia(meta, variant) {
  if (variant === "raw") return meta.rawFile || (meta.optimizationStatus === "ready" ? meta.optimizedFile : null);
  return meta.optimizationStatus === "ready" ? meta.optimizedFile : null;
}

function fmtVideoSec(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  const whole = Math.floor(rem);
  const tenth = Math.floor((rem - whole) * 10 + 0.0001);
  return `${String(m).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenth}`;
}

function roundVideoSec(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 20) / 20 : null;
}

function buildVideoTimeResolver(meta, events) {
  const anchors = [];
  const initSec = roundVideoSec(meta?.initialContext?.videoTimeSec);
  if (initSec !== null) {
    anchors.push({ tMs: 0, videoTimeSec: initSec, paused: Boolean(meta?.initialContext?.videoPaused), rate: Number(meta?.initialContext?.playbackRate) || 1 });
  }
  for (const ev of events) {
    const rawSec = ev.videoTimeSec ?? ev.context?.videoTimeSec;
    const sec = roundVideoSec(rawSec);
    if (sec === null) continue;
    const rate = Number(ev.playbackRate ?? ev.context?.playbackRate);
    const prevPaused = anchors.at(-1)?.paused ?? false;
    const paused = ev.type === "video_pause" ? true
      : ev.type === "video_play" || ev.type === "video_tick" ? false
      : typeof ev.videoPaused === "boolean" ? ev.videoPaused
      : typeof ev.context?.videoPaused === "boolean" ? ev.context.videoPaused
      : prevPaused;
    anchors.push({
      tMs: ms(ev.tMs),
      videoTimeSec: sec,
      paused,
      rate: Number.isFinite(rate) && rate > 0 && rate <= 8 ? rate : (anchors.at(-1)?.rate || 1),
    });
  }
  if (!anchors.length) return null;
  anchors.sort((a, b) => a.tMs - b.tMs);
  return (targetMs) => {
    const t = ms(targetMs);
    let idx = 0;
    while (idx + 1 < anchors.length && anchors[idx + 1].tMs <= t) idx++;
    const a = anchors[idx];
    const b = anchors[idx + 1];
    if (t <= a.tMs) return a.videoTimeSec;
    if (a.paused) return a.videoTimeSec;
    if (b && b.tMs > a.tMs) {
      const dtSec = (t - a.tMs) / 1000;
      const expected = a.videoTimeSec + dtSec * a.rate;
      // If a seek happened right at b, project linearly at a.rate instead of interpolating across the jump.
      const bExpected = a.videoTimeSec + ((b.tMs - a.tMs) / 1000) * a.rate;
      if (Math.abs(b.videoTimeSec - bExpected) > 1.2) {
        return roundVideoSec(expected);
      }
      const ratio = (t - a.tMs) / (b.tMs - a.tMs);
      return roundVideoSec(a.videoTimeSec + (b.videoTimeSec - a.videoTimeSec) * ratio);
    }
    return roundVideoSec(a.videoTimeSec + ((t - a.tMs) / 1000) * a.rate);
  };
}

export function buildAgentPacket({ meta, events = [], keyframes = [], transcript = meta.transcript, agentVariant = "optimized" }) {
  const speech = normalizedTranscript(transcript);
  const resolveVideoTimeAt = buildVideoTimeResolver(meta, events);
  const assets = new Map();
  let context = {
    projectId: meta.projectId || null,
    mode: meta.mode || null,
    targetType: meta.targetType || null,
    targetId: meta.targetId || null,
    bundleId: meta.bundleId || null,
    itemId: meta.itemId || null,
    title: meta.title || null,
    ...bounded(meta.initialContext || {}),
  };
  const projectsMap = new Map();
  const contextTimeline = [{ tMs: 0, ...context }];
  function touchProject(ctxObj, momentObj = null, kfPath = null) {
    const pid = ctxObj.projectId || meta.projectId || "unknown";
    if (!projectsMap.has(pid)) {
      projectsMap.set(pid, {
        projectId: pid,
        projectName: ctxObj.projectName || pid,
        targets: new Map(),
        keyframes: new Set(),
        spokenSegments: [],
        momentCount: 0,
      });
    }
    const entry = projectsMap.get(pid);
    if (ctxObj.projectName && entry.projectName === pid) entry.projectName = ctxObj.projectName;
    const tKey = JSON.stringify([ctxObj.mode || "", ctxObj.targetType || "", ctxObj.bundleId || "", ctxObj.itemId || ctxObj.targetId || "", ctxObj.assetPath || ""]);
    if (!entry.targets.has(tKey)) {
      entry.targets.set(tKey, {
        mode: ctxObj.mode || null,
        targetType: ctxObj.targetType || null,
        bundleId: ctxObj.bundleId || null,
        targetId: ctxObj.targetId || ctxObj.itemId || null,
        itemId: ctxObj.itemId || null,
        title: ctxObj.title || null,
        assetPath: ctxObj.assetPath || null,
      });
    }
    if (momentObj) entry.momentCount += 1;
    if (kfPath) entry.keyframes.add(kfPath);
  }
  function inspect() {
    touchProject(context);
    const { projectId, assetType, assetPath, itemId, variant, lens, videoTimeSec } = context;
    if (!assetType && !assetPath && !itemId) return;
    const asset = { projectId: projectId ?? null, assetType: assetType ?? null, assetPath: assetPath ?? null, itemId: itemId ?? null, variant: variant ?? null, lens: lens ?? null };
    const key = JSON.stringify(asset);
    if (!assets.has(key)) assets.set(key, { ...asset, videoTimeRangeSec: null });
    if (Number.isFinite(videoTimeSec)) {
      const row = assets.get(key);
      const [lo, hi] = row.videoTimeRangeSec || [videoTimeSec, videoTimeSec];
      row.videoTimeRangeSec = [Math.min(lo, videoTimeSec), Math.max(hi, videoTimeSec)];
    }
  }
  inspect();
  let click = 0;
  let segmentIndex = 0;
  let recentSegment;
  const moments = [];
  const speechBursts = new Map();
  const findNearestKeyframe = (t, reason = null, seq = null, videoSec = null, projectId = null) => {
    const pool = projectId
      ? keyframes.filter(f => !f.projectId || f.projectId === projectId)
      : keyframes;
    const candidates = pool.length ? pool : keyframes;
    const paired = seq != null && candidates.find(f => f.seq === seq && (!reason || !f.reason || f.reason === reason));
    if (paired) return paired.path;
    const byTime = candidates.reduce((best, f) => Math.abs(t - f.tMs) < Math.abs(t - (best?.tMs ?? Infinity)) ? f : best, null);
    if (byTime && Math.abs(t - byTime.tMs) <= 2500) return byTime.path;
    if (Number.isFinite(videoSec)) {
      const byVideo = candidates.reduce((best, f) => {
        if (!Number.isFinite(f.videoTimeSec)) return best;
        return Math.abs(videoSec - f.videoTimeSec) < Math.abs(videoSec - (best?.videoTimeSec ?? Infinity)) ? f : best;
      }, null);
      if (byVideo && Math.abs(videoSec - byVideo.videoTimeSec) <= 2.5) return byVideo.path;
    }
    return null;
  };
  for (const event of events) {
    const change = { ...event.context, ...Object.fromEntries(assetKeys.filter(k => Object.hasOwn(event, k)).map(k => [k, event[k]])) };
    if (["projectId", "assetPath", "itemId"].some(k => Object.hasOwn(change, k) && context[k] !== change[k])) {
      context = {
        projectId: change.projectId ?? context.projectId,
        projectName: change.projectName ?? context.projectName,
        mode: change.mode ?? context.mode,
        targetType: change.targetType ?? context.targetType,
        targetId: change.targetId ?? context.targetId,
        bundleId: change.bundleId ?? context.bundleId,
        itemId: change.itemId ?? context.itemId,
        title: change.title ?? context.title,
      };
    }
    context = { ...context, ...change };
    contextTimeline.push({ tMs: ms(event.tMs), ...context });
    inspect();
    if (event.type === "pointermove" || event.type === "video_tick") continue;
    const t = event.tMs;
    while (segmentIndex < speech.segments.length && speech.segments[segmentIndex].startMs <= t) {
      const next = speech.segments[segmentIndex++];
      if (!recentSegment || next.endMs >= recentSegment.endMs) recentSegment = next;
    }
    const future = speech.segments[segmentIndex];
    const pastDistance = recentSegment ? Math.max(0, t - recentSegment.endMs) : Infinity;
    const nextDistance = future ? future.startMs - t : Infinity;
    const spoken = Math.min(pastDistance, nextDistance) <= 2500 ? (pastDistance <= nextDistance ? recentSegment : future) : null;
    const seq = event.type === "click" ? ++click : event.seq;
    const resolvedVideoSec = roundVideoSec(event.videoTimeSec ?? context.videoTimeSec) ?? (resolveVideoTimeAt ? resolveVideoTimeAt(t) : null);
    const keyframe = findNearestKeyframe(t, event.type, seq, resolvedVideoSec, context.projectId || meta.projectId || null);
    if (event.type === "speech_start" && Number.isInteger(seq)) {
      speechBursts.set(seq, {
        seq, startMs: t, endMs: t,
        projectId: context.projectId || meta.projectId || null,
        itemId: context.itemId || context.targetId || null,
        videoStartSec: resolvedVideoSec, videoEndSec: resolvedVideoSec,
        keyframe, spoken: spoken ? text(spoken.text) : null,
      });
    } else if (event.type === "speech_end" && Number.isInteger(seq)) {
      const prevBurst = speechBursts.get(seq) || {
        seq, startMs: t,
        projectId: context.projectId || meta.projectId || null,
        itemId: context.itemId || context.targetId || null,
        videoStartSec: roundVideoSec(event.videoStartSec) ?? resolvedVideoSec, keyframe,
      };
      prevBurst.endMs = t;
      prevBurst.videoEndSec = roundVideoSec(event.videoEndSec) ?? resolvedVideoSec ?? prevBurst.videoStartSec;
      if (!prevBurst.keyframe) prevBurst.keyframe = keyframe;
      if (!prevBurst.spoken && spoken) prevBurst.spoken = text(spoken.text);
      speechBursts.set(seq, prevBurst);
    }
    const moment = {
      ...Object.fromEntries(assetKeys.filter(k => context[k] != null).map(k => [k, context[k]])),
      ...(resolvedVideoSec !== null ? { videoTimeSec: resolvedVideoSec } : {}),
      ...event, ...(seq != null ? { seq } : {}), spoken: spoken ? text(spoken.text) : null,
      keyframe,
    };
    touchProject(context, moment, keyframe);
    moments.push(moment);
  }
  const contextAt = (targetMs) => {
    const t = ms(targetMs);
    let best = contextTimeline[0];
    for (const row of contextTimeline) {
      if (row.tMs <= t) best = row;
      else break;
    }
    return best;
  };
  for (const seg of speech.segments) {
    const segCtx = contextAt(seg.startMs);
    const pid = segCtx.projectId || meta.projectId || "unknown";
    touchProject(segCtx);
    const videoStartSec = resolveVideoTimeAt ? resolveVideoTimeAt(seg.startMs) : null;
    const videoEndSec = resolveVideoTimeAt ? resolveVideoTimeAt(seg.endMs) : null;
    const kf = findNearestKeyframe(seg.startMs, "speech_start", null, videoStartSec, pid);
    if (kf) projectsMap.get(pid)?.keyframes.add(kf);
    projectsMap.get(pid)?.spokenSegments.push({
      startMs: seg.startMs,
      endMs: seg.endMs,
      mode: segCtx.mode || null,
      targetId: segCtx.itemId || segCtx.targetId || null,
      ...(videoStartSec !== null ? { videoStartSec, videoEndSec } : {}),
      text: seg.text,
      keyframe: kf,
    });
  }
  const videoTimeline = [];
  if (resolveVideoTimeAt) {
    if (speech.segments.length) {
      for (const seg of speech.segments) {
        const segCtx = contextAt(seg.startMs);
        const videoStartSec = resolveVideoTimeAt(seg.startMs);
        const videoEndSec = resolveVideoTimeAt(seg.endMs);
        videoTimeline.push({
          source: "transcript",
          projectId: segCtx.projectId || meta.projectId || null,
          targetId: segCtx.itemId || segCtx.targetId || null,
          startMs: seg.startMs,
          endMs: seg.endMs,
          videoStartSec,
          videoEndSec,
          text: seg.text,
          keyframe: findNearestKeyframe(seg.startMs, "speech_start", null, videoStartSec, segCtx.projectId || meta.projectId || null),
        });
      }
    } else if (speechBursts.size) {
      for (const burst of speechBursts.values()) {
        const prev = videoTimeline.at(-1);
        const samePausedMoment = prev &&
          prev.projectId === burst.projectId &&
          prev.targetId === burst.itemId &&
          Number.isFinite(prev.videoEndSec) &&
          Number.isFinite(burst.videoStartSec) &&
          Math.abs(prev.videoEndSec - burst.videoStartSec) <= 0.15 &&
          Math.abs(burst.videoStartSec - burst.videoEndSec) <= 0.15 &&
          (burst.startMs - prev.endMs) <= 4000;
        if (samePausedMoment) {
          prev.endMs = Math.max(prev.endMs, burst.endMs);
          if (!prev.keyframe && burst.keyframe) prev.keyframe = burst.keyframe;
          continue;
        }
        videoTimeline.push({
          source: "vad",
          projectId: burst.projectId || meta.projectId || null,
          targetId: burst.itemId || null,
          startMs: burst.startMs,
          endMs: burst.endMs,
          videoStartSec: burst.videoStartSec,
          videoEndSec: burst.videoEndSec,
          text: burst.spoken || null,
          keyframe: burst.keyframe || null,
        });
      }
    }
  }
  const byProject = [...projectsMap.values()].map((p) => ({
    projectId: p.projectId,
    projectName: p.projectName,
    momentCount: p.momentCount,
    targets: [...p.targets.values()],
    keyframes: [...p.keyframes],
    spokenSegments: p.spokenSegments,
  }));
  const projectsTouched = byProject.map((p) => p.projectId).filter(Boolean);
  const summaryLines = [
    `# ${meta.title || meta.id}`, "",
    `${meta.mode} · ${meta.targetType} ${meta.targetId || ""} · ${meta.durationMs} ms · ${meta.status}${projectsTouched.length > 1 ? ` · global (${projectsTouched.join(", ")})` : ""}`,
    "", speech.text.slice(0, 1600),
  ];
  if (projectsTouched.length > 1 || byProject.some((p) => p.targets.length > 1)) {
    summaryLines.push("", "## By project & target");
    for (const p of byProject) {
      const targetList = p.targets.map((t) => `${t.mode || "project"}:${t.targetId || t.itemId || "root"}`).join(", ");
      summaryLines.push(`- ${p.projectId} (${p.momentCount} events · ${p.keyframes.length} keyframes): ${targetList}`);
    }
  }
  if (videoTimeline.length) {
    summaryLines.push("", "## Video timeline");
    for (const row of videoTimeline.slice(0, 40)) {
      const range = row.videoEndSec !== null && row.videoEndSec !== row.videoStartSec
        ? `@${fmtVideoSec(row.videoStartSec)}–${fmtVideoSec(row.videoEndSec)}`
        : `@${fmtVideoSec(row.videoStartSec)}`;
      summaryLines.push(`- video ${range} (rec ${row.startMs} ms) ${row.text || ""} ${row.keyframe || ""}`.trimEnd());
    }
  }
  summaryLines.push(
    ...moments.slice(0, 40).map(m => {
      const vTag = Number.isFinite(m.videoTimeSec) ? `video @${fmtVideoSec(m.videoTimeSec)}` : "";
      return `- ${m.tMs} ms · ${m.type} ${vTag} ${m.assetPath || ""} ${m.spoken || ""} ${m.keyframe || ""}`.replace(/\s+/g, " ").trimEnd();
    }),
  );
  const summaryMarkdown = summaryLines.join("\n").trimEnd() + "\n";
  return {
    version: 1, recordingId: meta.id, projectId: meta.projectId, createdAt: meta.createdAt,
    status: meta.status, durationMs: meta.durationMs, scope: meta.scope, preferredMedia: preferredMedia(meta, agentVariant),
    target: Object.fromEntries(["mode", "targetType", "targetId", "bundleId", "itemId", "initialContext"].map(k => [k, meta[k]])),
    projectsTouched, byProject,
    mediaInspect: [...assets.values()], transcript: speech, keyframes, moments,
    ...(videoTimeline.length ? { videoTimeline } : {}),
    summaryMarkdown,
  };
}

function checked(base, ...parts) {
  const file = resolveInside(base, ...parts);
  let current = base;
  for (const part of path.relative(base, file).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unexpected recording symlink");
  }
  return file;
}

function store(projectId, rootDir) {
  const project = checked(rootDir, projectDir(projectId, rootDir));
  if (!fs.existsSync(checked(project, "project.json"))) throw Object.assign(new Error("Project not found"), { statusCode: 404 });
  return checked(projectDataDir(projectId, rootDir), "recordings");
}

function recordingDir(base, id) {
  return checked(base, assertSafeSegment(id, "recording id"));
}

function readJson(dir, name) {
  return JSON.parse(fs.readFileSync(checked(dir, name), "utf8"));
}

function readMeta(dir) {
  if (!fs.existsSync(checked(dir, "meta.json"))) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
  const meta = readJson(dir, "meta.json");
  if (meta.id !== path.basename(dir)) throw new Error("Recording id does not match directory");
  return meta;
}

function archived(base) {
  return fs.existsSync(checked(base, "archive.json")) ? readJson(base, "archive.json").items : [];
}

export function listArchivedRecordings(projectId, rootDir = PROJECTS_DIR) {
  return archived(store(projectId, rootDir));
}

export function unarchiveRecording(projectId, recId, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  if (!fs.existsSync(base)) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
  return withProjectFileLock(checked(base, ".lock"), () => {
    const dir = recordingDir(base, recId);
    const items = archived(base);
    const saved = items.find(r => r.id === recId);
    let recording = saved;
    if (fs.existsSync(checked(dir, "meta.json"))) {
      const meta = readMeta(dir);
      Object.assign(meta, { status: "open", acknowledgedByProjects: [], resolvedAt: null, updatedAt: new Date().toISOString() });
      recording = persist(dir, meta, meta.packetAgentVariant);
    }
    if (!recording) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
    if (saved) writeJsonAtomic(checked(base, "archive.json"), { items: items.filter(r => r.id !== recId) });
    return recording;
  });
}

function summary(meta) {
  const { keyframes, transcript, initialContext, mediaVersion, transcribedMediaVersion, packetAgentVariant, ...fields } = meta;
  return { ...fields, ownerProjectId: meta.projectId, acknowledgedByProjects: meta.acknowledgedByProjects || [], transcriptPreview: text(transcript?.text, 240) };
}

export function listRecordings(projectId, filters = {}, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  if (!fs.existsSync(base)) return [];
  const excluded = new Set(archived(base).map(r => r.id));
  return fs.readdirSync(base, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith("rec-") && !excluded.has(e.name))
    .flatMap(e => {
      try { return [summary(readMeta(recordingDir(base, e.name)))]; } catch { return []; }
    })
    .filter(r => ["targetType", "targetId", "bundleId", "status"].every(k => !filters[k] || r[k] === filters[k]))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getRecordingMeta(projectId, recId, rootDir = PROJECTS_DIR) {
  return readMeta(recordingDir(store(projectId, rootDir), recId));
}

export function getRecording(projectId, recId, rootDir = PROJECTS_DIR) {
  const dir = recordingDir(store(projectId, rootDir), recId);
  return { meta: readMeta(dir), agentPacket: readJson(dir, "agent-packet.json") };
}

function atomicFile(file, bytes) {
  const tmp = file + "." + newId("tmp");
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function persist(dir, meta, agentVariant = loadStudioConfig().recordingAgentVariant, rawEvents) {
  const events = cleanTelemetryEvents(rawEvents ?? readJsonLines(checked(dir, "timeline.jsonl")));
  meta.cleanedEventCount = events.length;
  meta.packetAgentVariant = agentVariant;
  const packet = buildAgentPacket({ meta, events, keyframes: meta.keyframes, agentVariant });
  meta.ownerProjectId = meta.projectId;
  meta.projectsTouched = [...new Set([meta.projectId, ...packet.projectsTouched])];
  meta.acknowledgedByProjects ??= [];
  writeJsonAtomic(checked(dir, "agent-packet.json"), packet);
  atomicFile(checked(dir, "summary.md"), packet.summaryMarkdown);
  writeJsonAtomic(checked(dir, "meta.json"), meta);
  return meta;
}

function saveFrame(dir, frame, index) {
  const source = Buffer.isBuffer(frame) ? frame : frame?.dataUrl ?? frame?.buffer;
  let bytes = source;
  let declared;
  if (!Buffer.isBuffer(source)) {
    if (typeof source !== "string" || source.length > 4 * Math.ceil(2 * MiB / 3) + 32) throw new Error("Invalid keyframe size");
    const match = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source);
    if (!match) throw new Error("Invalid keyframe data URL");
    declared = match[1];
    bytes = Buffer.from(match[2], "base64");
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  if (bytes.length > 2 * MiB || !(png || jpeg) || declared && declared !== (png ? "png" : "jpeg")) throw new Error("Invalid keyframe image");
  const file = `frames/kf-${String(index + 1).padStart(2, "0")}.${png ? "png" : "jpg"}`;
  fs.writeFileSync(checked(dir, file), bytes, { flag: "wx" });
  const videoTimeSec = roundVideoSec(frame?.videoTimeSec);
  const kfProjectId = text(frame?.projectId, 128);
  const kfMode = text(frame?.mode, 40);
  const kfTargetId = text(frame?.targetId, 128);
  return {
    path: file,
    tMs: ms(frame.tMs),
    reason: text(frame.reason, 80),
    seq: Number.isInteger(frame.seq) ? frame.seq : null,
    ...(videoTimeSec !== null ? { videoTimeSec } : {}),
    ...(kfProjectId ? { projectId: kfProjectId } : {}),
    ...(kfMode ? { mode: kfMode } : {}),
    ...(kfTargetId ? { targetId: kfTargetId } : {}),
  };
}

export function createRecording(projectId, input, rootDir = PROJECTS_DIR, settings = loadStudioConfig()) {
  if (!object(input)) throw new Error("Expected a recording object");
  const { scope = settings.recordingDefaultScope ?? "stage", targetType = "project", events = [], keyframes = [] } = input;
  if (!["stage", "screen", "telemetry_only"].includes(scope) ||
      !["bundle_item", "reel", "text_doc", "guide", "project"].includes(targetType)) throw new Error("Invalid recording scope or target");
  if (!Array.isArray(keyframes) || keyframes.length > 48) throw new Error("Expected at most 48 keyframes");
  if (!Array.isArray(events) || events.length > 20000 || events.some(e => !object(e) || !e.type || typeof e.type !== "string")) throw new Error("Invalid telemetry events");
  const base = ensureDir(store(projectId, rootDir));
  const id = newId("rec");
  return withProjectFileLock(checked(base, ".lock"), () => {
    const dir = fs.mkdtempSync(checked(base, ".creating-"));
    try {
      ensureDir(checked(dir, "frames"));
      const frames = keyframes.map((f, i) => saveFrame(dir, f, i));
      const now = new Date().toISOString();
      const meta = {
        id, projectId, status: "open", scope, targetType, targetId: text(input.targetId),
        itemId: text(input.itemId), bundleId: text(input.bundleId), mode: text(input.mode), title: text(input.title),
        durationMs: ms(input.durationMs), viewport: bounded(input.viewport || {}), initialContext: bounded(input.initialContext || {}),
        hasAudio: input.hasAudio === true, hasVideo: input.hasVideo === true, rawFile: null, rawBytes: 0,
        optimizedFile: null, optimizedBytes: 0, optimizationStatus: "none", transcript: normalizedTranscript(input.transcript),
        keyframes: frames, keyframeCount: frames.length, eventCount: events.length, createdAt: now, updatedAt: now, resolvedAt: null,
      };
      writeJsonLinesAtomic(checked(dir, "timeline.jsonl"), events);
      persist(dir, meta, settings.recordingAgentVariant, events);
      fs.renameSync(dir, recordingDir(base, id));
      return meta;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function edit(projectId, id, rootDir, fn) {
  const base = store(projectId, rootDir);
  const dir = recordingDir(base, id);
  if (!fs.existsSync(dir)) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
  return withProjectFileLock(checked(base, ".lock"), () => {
    const meta = readMeta(dir);
    if (archived(base).some(r => r.id === id)) throw Object.assign(new Error("Recording archived"), { statusCode: 409 });
    meta.updatedAt = new Date().toISOString();
    return fn(dir, meta);
  });
}

export const recordingMediaExtensions = Object.freeze({ "video/webm": "webm", "video/mp4": "mp4", "audio/mp4": "m4a", "audio/webm": "webm" });

export function saveRecordingMedia(projectId, id, buffer, { mime, ext, agentVariant, optimize = false } = {}, rootDir = PROJECTS_DIR) {
  ext = ext?.replace(/^\./, "");
  mime = mime?.split(";")[0].trim().toLowerCase() ?? { mp4: "video/mp4", webm: "video/webm", m4a: "audio/mp4" }[ext || "webm"];
  const extension = Object.hasOwn(recordingMediaExtensions, mime) ? recordingMediaExtensions[mime] : null;
  if (!extension || ext && extension !== ext) throw Object.assign(new Error("Unsupported recording media"), { statusCode: 415 });
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > 100 * MiB) throw new Error("Invalid media size");
  return edit(projectId, id, rootDir, (dir, meta) => {
    if (meta.status !== "open") throw Object.assign(new Error("Recording resolved"), { statusCode: 409 });
    const previous = meta.rawFile;
    if (previous && !/^raw\.(?:webm|mp4|m4a)$/.test(previous)) throw new Error("Invalid stored recording media name");
    const rawFile = "raw." + extension;
    atomicFile(checked(dir, rawFile), buffer);
    const hasVideo = mime.startsWith("video/");
    if (meta.transcribedMediaVersion) {
      meta.transcript = normalizedTranscript();
      delete meta.transcribedMediaVersion;
    }
    Object.assign(meta, {
      rawFile, rawBytes: buffer.length, rawMime: mime, hasVideo, hasAudio: !hasVideo || meta.hasAudio,
      mediaVersion: newId("upload"), optimizedFile: null, optimizedBytes: 0, optimizationStatus: hasVideo && optimize ? "pending" : "none",
    });
    persist(dir, meta, agentVariant);
    if (previous && previous !== rawFile) fs.rmSync(checked(dir, previous), { force: true });
    fs.rmSync(checked(dir, "agent-video.mp4"), { force: true });
    return meta;
  });
}

export function patchRecording(projectId, id, patch, rootDir = PROJECTS_DIR, options = {}) {
  if (!object(patch) || Object.keys(patch).some(key => !["status", "title", "allProjects"].includes(key)) ||
      ("allProjects" in patch && (typeof patch.allProjects !== "boolean" || patch.status !== "resolved"))) {
    throw new Error("Invalid recording patch");
  }
  let owner = projectId;
  if (!fs.existsSync(recordingDir(store(projectId, rootDir), id)) && patch.status === "resolved" && !("title" in patch)) {
    const match = listProjects(rootDir).find(p => p.id !== projectId &&
      listRecordings(p.id, {}, rootDir).some(r => r.id === id && r.projectsTouched?.includes(projectId)));
    if (match) owner = match.id;
  }
  return updateRecording(owner, id, patch, rootDir, { ...options, acknowledgingProject: projectId });
}

export function updateRecording(projectId, id, patch, rootDir = PROJECTS_DIR, { agentVariant, mediaVersion, acknowledgingProject = projectId } = {}) {
  return edit(projectId, id, rootDir, (dir, meta) => {
    if (mediaVersion && mediaVersion !== meta.mediaVersion) return meta;
    if ("status" in patch) {
      if (!["open", "resolved"].includes(patch.status)) throw new Error("Invalid recording status");
      const touched = new Set([projectId, ...(meta.projectsTouched || [])]);
      if (!touched.has(acknowledgingProject)) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
      const acknowledgments = new Set(patch.allProjects === true ? touched : meta.acknowledgedByProjects);
      if (patch.status === "open") acknowledgments.clear();
      else acknowledgments.add(acknowledgingProject);
      meta.acknowledgedByProjects = [...acknowledgments];
      meta.status = [...touched].every(id => acknowledgments.has(id)) ? "resolved" : "open";
      meta.resolvedAt = meta.status === "resolved" ? meta.resolvedAt || meta.updatedAt : null;
    }
    if ("title" in patch) meta.title = text(patch.title);
    if ("transcript" in patch) {
      meta.transcript = normalizedTranscript(patch.transcript);
      meta.transcribedMediaVersion = mediaVersion || null;
    }
    if ("hasAudio" in patch) meta.hasAudio = patch.hasAudio === true;
    if ("optimizationStatus" in patch) {
      if (!["none", "pending", "ready", "failed"].includes(patch.optimizationStatus)) throw new Error("Invalid optimization status");
      meta.optimizationStatus = patch.optimizationStatus;
    }
    if ("optimizedFile" in patch) {
      if (patch.optimizedFile !== null && patch.optimizedFile !== "agent-video.mp4") throw new Error("Invalid optimized file");
      meta.optimizedFile = patch.optimizedFile;
      meta.optimizedBytes = meta.optimizedFile ? fs.statSync(checked(dir, meta.optimizedFile)).size : 0;
    }
    return persist(dir, meta, agentVariant);
  });
}

export function resolveRecordingFile(projectId, recId, relPath, rootDir = PROJECTS_DIR) {
  if (!/^(?:raw\.(?:webm|mp4|m4a)|agent-video\.mp4|agent-packet\.json|summary\.md|frames\/kf-\d{2}\.(?:jpg|png))$/.test(relPath)) throw new Error("Invalid recording file");
  const dir = recordingDir(store(projectId, rootDir), recId);
  const file = checked(dir, relPath);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error("Recording file not found"), { statusCode: 404 });
  return resolveInside(fs.realpathSync(dir), fs.realpathSync(file));
}

export function deleteRecording(projectId, recId, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  const dir = recordingDir(base, recId);
  readMeta(dir);
  return withProjectFileLock(checked(base, ".lock"), () => {
    const items = archived(base);
    if (items.some(r => r.id === recId)) writeJsonAtomic(checked(base, "archive.json"), { items: items.filter(r => r.id !== recId) });
    fs.rmSync(dir, { recursive: true });
    return { id: recId };
  });
}

export function cleanupSettledRecordings(projectId, { dryRun = false, cleanRaw = true, agentVariant } = {}, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  if (!fs.existsSync(base)) return { archivedRecordings: [], rawCleanedBytes: 0 };
  return withProjectFileLock(checked(base, ".lock"), () => {
    const items = archived(base);
    const archivedRecordings = [];
    let rawCleanedBytes = 0;
    for (const r of listRecordings(projectId, { status: "resolved" }, rootDir)) {
      const dir = recordingDir(base, r.id);
      const meta = readMeta(dir);
      const optimized = meta.optimizationStatus === "ready" && meta.optimizedFile === "agent-video.mp4"
        ? fs.lstatSync(path.join(dir, meta.optimizedFile), { throwIfNoEntry: false }) : null;
      if (cleanRaw && optimized?.isFile() && optimized.size > 0) {
        for (const name of ["raw.webm", "raw.mp4", "raw.m4a"]) {
          const raw = checked(dir, name);
          rawCleanedBytes += fs.statSync(raw, { throwIfNoEntry: false })?.size || 0;
          if (!dryRun) fs.rmSync(raw, { force: true });
        }
        Object.assign(meta, { rawFile: null, rawBytes: 0 });
      }
      if (meta.optimizationStatus === "pending") meta.optimizationStatus = "none";
      if (meta.optimizationStatus === "ready" && !(optimized?.isFile() && optimized.size > 0)) {
        Object.assign(meta, { optimizationStatus: "failed", optimizedFile: null, optimizedBytes: 0 });
      }
      const archivedAt = new Date().toISOString();
      meta.updatedAt = archivedAt;
      archivedRecordings.push({ id: meta.id, title: meta.title, targetType: meta.targetType, targetId: meta.targetId, archivedAt });
      if (!dryRun) persist(dir, meta, agentVariant);
    }
    if (!dryRun && archivedRecordings.length) writeJsonAtomic(checked(base, "archive.json"), { items: [...archivedRecordings, ...items] });
    return { archivedRecordings, rawCleanedBytes };
  });
}

// Force the uploaded container's demuxer before opening untrusted media.
export function ffmpegRecordingInput(rawPath) {
  return ["-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", rawPath.endsWith(".webm") ? "matroska" : "mov", "-i", rawPath];
}

export async function optimizeRecordingVideoAsync({ projectId, recId, rawPath, outPath, rootDir = PROJECTS_DIR, ffmpegPath = "ffmpeg", onDone, mediaVersion, getAgentVariant }) {
  const meta = getRecordingMeta(projectId, recId, rootDir);
  const raw = resolveRecordingFile(projectId, recId, meta.rawFile, rootDir);
  const dir = path.dirname(raw);
  const output = checked(dir, "agent-video.mp4");
  if (rawPath !== raw || outPath !== output) throw new Error("Invalid recording optimization paths");
  const version = mediaVersion ?? meta.mediaVersion;
  const tmp = checked(dir, "." + newId("encode") + ".mp4");
  try {
    let ready = false;
    try {
      await exec(ffmpegPath, [...ffmpegRecordingInput(raw), "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", "fps=4,scale='min(1280,iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "32",
        "-preset", "veryfast", "-ac", "1", "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", tmp], { timeout: 60000 });
      ready = fs.statSync(tmp).size > 0;
    } catch { /* The packet and frames are usable without an encoder or video stream. */ }
    const result = edit(projectId, recId, rootDir, (folder, latest) => {
      if (version !== latest.mediaVersion) return null;
      if (ready) fs.renameSync(tmp, output);
      Object.assign(latest, { optimizedFile: ready ? "agent-video.mp4" : null, optimizedBytes: ready ? fs.statSync(output).size : 0, optimizationStatus: ready ? "ready" : "failed" });
      return persist(folder, latest, getAgentVariant?.());
    });
    if (result) onDone?.(result);
    return result;
  } catch (error) {
    if ([404, 409].includes(error.statusCode)) return null;
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function refreshPreference(dir, meta, variant) {
  if (meta.packetAgentVariant === variant) return;
  const packet = readJson(dir, "agent-packet.json");
  const media = preferredMedia(meta, variant);
  if (media !== packet.preferredMedia) writeJsonAtomic(checked(dir, "agent-packet.json"), { ...packet, preferredMedia: media });
  meta.packetAgentVariant = variant;
  writeJsonAtomic(checked(dir, "meta.json"), meta);
}

export function refreshRecordingMediaPreferences(projectId, variant, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  if (!fs.existsSync(base)) return;
  withProjectFileLock(checked(base, ".lock"), () => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("rec-")) continue;
      const dir = recordingDir(base, entry.name);
      refreshPreference(dir, readMeta(dir), variant);
    }
  });
}

export function recordingFeedback(projectId, filters = {}, rootDir = PROJECTS_DIR, variant = loadStudioConfig().recordingAgentVariant) {
  const formatProjectRecordings = (ownerProjectId, rows, routedFromProject = null) => {
    const base = store(ownerProjectId, rootDir);
    if (!fs.existsSync(base)) return [];
    return withProjectFileLock(checked(base, ".lock"), () => rows.flatMap(row => {
      const dir = recordingDir(base, row.id);
      const meta = readMeta(dir);
      if (filters.status === "open" && (meta.status !== "open" || meta.acknowledgedByProjects?.includes(projectId))) return [];
      refreshPreference(dir, meta, variant);
      const media = preferredMedia(meta, variant);
      const file = name => resolveRecordingFile(ownerProjectId, row.id, name, rootDir);
      const agentPacketPath = file("agent-packet.json");
      const preferredMediaPath = media ? file(media) : null;
      return {
        ...summary(meta), ownerProjectId,
        ...(routedFromProject ? { routedFromProject, globalSession: true } : {}),
        preferredAgentPath: agentPacketPath, agentPacketPath, summaryPath: file("summary.md"),
        preferredMediaPath, rawMediaPath: variant === "raw" ? preferredMediaPath : null, keyframes: meta.keyframes.map(f => file(f.path)),
      };
    }));
  };
  const own = formatProjectRecordings(projectId, listRecordings(projectId, filters, rootDir));
  const seenIds = new Set(own.map(r => r.id));
  const routed = [];
  if (!filters.targetType && !filters.targetId && !filters.bundleId && fs.existsSync(rootDir)) {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".") || entry.name === projectId) continue;
      try {
        const siblingRows = listRecordings(entry.name, { status: filters.status }, rootDir)
          .filter(r => !seenIds.has(r.id) && Array.isArray(r.projectsTouched) && r.projectsTouched.includes(projectId));
        if (siblingRows.length) {
          for (const formatted of formatProjectRecordings(entry.name, siblingRows, entry.name)) {
            seenIds.add(formatted.id);
            routed.push(formatted);
          }
        }
      } catch {
        // Ignore non-project or unreadable sibling directories
      }
    }
  }
  return [...own, ...routed].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
