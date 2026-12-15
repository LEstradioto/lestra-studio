import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listProjects, projectDataDir, projectDir, withProjectFileLock } from "./projects.mjs";
import {
  PROJECTS_DIR, assertSafeSegment, ensureDir, loadStudioConfig, newId,
  resolveInside, writeJsonAtomic, writeJsonLinesAtomic,
} from "./storage.mjs";
import {
  bounded, buildAgentPacket, cleanTelemetryEvents, ms, normalizedTranscript,
  object, preferredMedia, text,
} from "./recordings-packet.mjs";
import {
  appendVerifiedChunk, assertNotTruncated, atomicFile, checkedPath as checked, copyFdToAtomicFile,
  hashBatchPayload, inspectChunkSource, openVerifiedRegularFile, prepareFrame, readTimelineLines,
  reconcileFileOffset, serializeEventsJsonl, writePreparedFrames, writePreparedTripletAtomic,
} from "./recordings-io.mjs";

export { buildAgentPacket, cleanTelemetryEvents };

const exec = promisify(execFile);
const MiB = 1024 * 1024;

export const MAX_RECORDING_DURATION_MS = 2 * 60 * 60 * 1000; // 2 hours generous safety ceiling
export const MAX_RECORDING_MEDIA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB generous disk safety ceiling
export const MAX_MEDIA_CHUNK_BYTES = 32 * 1024 * 1024; // 32 MiB per incremental media chunk
export const MAX_TIMELINE_BYTES = 32 * 1024 * 1024; // 32 MiB cumulative telemetry budget
export const MAX_RECORDING_KEYFRAMES = 200;
export const MAX_RECORDING_EVENTS = 100_000;
export const STALE_RECORDING_MS = 2 * 60 * 1000; // 2 min silent heartbeat before crash recovery
export const CLOSING_GRACE_MS = 5 * 1000; // 5 s grace window after pagehide closing intent

export function computeFfmpegTimeoutMs(durationMs = 0, rawBytes = 0) {
  const estSec = Math.max(ms(durationMs) / 1000, (Number(rawBytes) || 0) / (80 * 1024));
  return Math.min(30 * 60 * 1000, Math.max(120_000, Math.round(estSec * 600)));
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
      Object.assign(meta, { status: "open", inProgress: false, acknowledgedByProjects: [], resolvedAt: null, updatedAt: new Date().toISOString() });
      recording = persist(dir, meta, meta.packetAgentVariant);
    }
    if (!recording) throw Object.assign(new Error("Recording not found"), { statusCode: 404 });
    if (saved) writeJsonAtomic(checked(base, "archive.json"), { items: items.filter(r => r.id !== recId) });
    return recording;
  });
}

function summary(meta) {
  const {
    keyframes, transcript, initialContext, mediaVersion, transcribedMediaVersion, packetAgentVariant,
    lastChunkSize, lastChunkSha256, lastCheckpointSha256, finalizeSha256, timelineBytes, ...fields
  } = meta;
  return { ...fields, ownerProjectId: meta.projectId, acknowledgedByProjects: meta.acknowledgedByProjects || [], transcriptPreview: text(transcript?.text, 240) };
}

export function listRecordings(projectId, filters = {}, rootDir = PROJECTS_DIR) {
  const base = store(projectId, rootDir);
  if (!fs.existsSync(base)) return [];
  const excluded = new Set(archived(base).map(r => r.id));
  const includeInProgress = filters.includeInProgress === true || filters.includeInProgress === "true";
  return fs.readdirSync(base, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith("rec-") && !excluded.has(e.name))
    .flatMap(e => {
      try { return [summary(readMeta(recordingDir(base, e.name)))]; } catch { return []; }
    })
    .filter(r => includeInProgress || !r.inProgress)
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

function validateDurationCeiling(durationMs) {
  if (durationMs === undefined || durationMs === null) return 0;
  const n = Number(durationMs);
  if (!Number.isFinite(n) || n < 0 || n > MAX_RECORDING_DURATION_MS) {
    throw Object.assign(new Error(`Recording duration exceeds ${Math.round(MAX_RECORDING_DURATION_MS / 1000)}s limit`), {
      statusCode: 400, code: "DURATION_LIMIT",
    });
  }
  return Math.round(n);
}

function validateEventsArray(events, existingCount = 0) {
  if (!Array.isArray(events) || existingCount + events.length > MAX_RECORDING_EVENTS ||
      events.some(e => !object(e) || !e.type || typeof e.type !== "string")) {
    throw new Error("Invalid telemetry events");
  }
}

function persist(dir, meta, agentVariant = loadStudioConfig().recordingAgentVariant, rawEvents) {
  const timelinePath = checked(dir, "timeline.jsonl");
  if (Number.isInteger(meta.timelineBytes)) reconcileFileOffset(timelinePath, meta.timelineBytes);
  const events = cleanTelemetryEvents(rawEvents ?? readTimelineLines(timelinePath, MAX_TIMELINE_BYTES));
  meta.cleanedEventCount = events.length;
  meta.packetAgentVariant = agentVariant;
  const packet = buildAgentPacket({ meta, events, keyframes: meta.keyframes, agentVariant });
  meta.ownerProjectId = meta.projectId;
  meta.projectsTouched = [...new Set([meta.projectId, ...packet.projectsTouched])];
  meta.acknowledgedByProjects ??= [];
  // Stage all three temp files first, then commit meta.json LAST so any earlier rename failure
  // leaves the previous committed meta.json intact for safe rollback and retry.
  writePreparedTripletAtomic([
    { target: checked(dir, "agent-packet.json"), bytes: Buffer.from(JSON.stringify(packet, null, 2) + "\n", "utf8") },
    { target: checked(dir, "summary.md"), bytes: Buffer.from(packet.summaryMarkdown, "utf8") },
    { target: checked(dir, "meta.json"), bytes: Buffer.from(JSON.stringify(meta, null, 2) + "\n", "utf8") },
  ]);
  return meta;
}

export function createRecording(projectId, input, rootDir = PROJECTS_DIR, settings = loadStudioConfig()) {
  if (!object(input)) throw new Error("Expected a recording object");
  const { scope = settings.recordingDefaultScope ?? "stage", targetType = "project", events = [], keyframes = [] } = input;
  if (!["stage", "screen", "telemetry_only"].includes(scope) ||
      !["bundle_item", "reel", "text_doc", "guide", "project"].includes(targetType)) throw new Error("Invalid recording scope or target");
  if (!Array.isArray(keyframes) || keyframes.length > MAX_RECORDING_KEYFRAMES) throw new Error(`Expected at most ${MAX_RECORDING_KEYFRAMES} keyframes`);
  validateEventsArray(events, 0);
  const durationMs = validateDurationCeiling(input.durationMs ?? 0);
  const timelineBuf = serializeEventsJsonl(events);
  if (timelineBuf.length > MAX_TIMELINE_BYTES) {
    throw Object.assign(new Error("Recording telemetry size limit exceeded"), { statusCode: 413, code: "TIMELINE_SIZE_LIMIT" });
  }
  const preparedFrames = keyframes.map((f, i) => prepareFrame(f, i));
  const inProgress = input.inProgress === true;
  const base = ensureDir(store(projectId, rootDir));
  const id = newId("rec");
  return withProjectFileLock(checked(base, ".lock"), () => {
    const dir = fs.mkdtempSync(checked(base, ".creating-"));
    try {
      ensureDir(checked(dir, "frames"));
      writePreparedFrames(dir, preparedFrames);
      const frames = preparedFrames.map(p => p.entry);
      const now = new Date().toISOString();
      const meta = {
        id, projectId, status: "open", inProgress, scope, targetType, targetId: text(input.targetId),
        itemId: text(input.itemId), bundleId: text(input.bundleId), mode: text(input.mode), title: text(input.title),
        durationMs, viewport: bounded(input.viewport || {}), initialContext: bounded(input.initialContext || {}),
        hasAudio: input.hasAudio === true, hasVideo: input.hasVideo === true, rawFile: null, rawBytes: 0,
        optimizedFile: null, optimizedBytes: 0, optimizationStatus: "none", transcriptStatus: "none",
        transcript: normalizedTranscript(input.transcript),
        keyframes: frames, keyframeCount: frames.length, eventCount: events.length, timelineBytes: timelineBuf.length,
        createdAt: now, updatedAt: now, resolvedAt: null,
        ...(inProgress ? { chunkSeq: -1, checkpointSeq: -1, lastChunkAt: now } : {}),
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

function resolveMediaMime(mime, ext) {
  const cleanExt = ext?.replace(/^\./, "");
  const cleanMime = mime?.split(";")[0].trim().toLowerCase() ?? { mp4: "video/mp4", webm: "video/webm", m4a: "audio/mp4" }[cleanExt || "webm"];
  const extension = Object.hasOwn(recordingMediaExtensions, cleanMime) ? recordingMediaExtensions[cleanMime] : null;
  if (!extension || cleanExt && extension !== cleanExt) throw Object.assign(new Error("Unsupported recording media"), { statusCode: 415 });
  return { mime: cleanMime, extension };
}

function commitMediaMeta(dir, meta, { rawFile, size, mime, agentVariant, optimize }) {
  const previous = meta.rawFile;
  if (previous && !/^raw\.(?:webm|mp4|m4a)$/.test(previous)) throw new Error("Invalid stored recording media name");
  const hasVideo = mime.startsWith("video/");
  if (meta.transcribedMediaVersion) {
    meta.transcript = normalizedTranscript();
    delete meta.transcribedMediaVersion;
  }
  Object.assign(meta, {
    rawFile, rawBytes: size, rawMime: mime, rawSeekable: !rawFile.endsWith(".webm"),
    hasVideo, hasAudio: !hasVideo || meta.hasAudio,
    mediaVersion: newId("upload"), optimizedFile: null, optimizedBytes: 0,
    optimizationStatus: hasVideo && optimize ? "pending" : "none",
  });
  persist(dir, meta, agentVariant);
  if (previous && previous !== rawFile) fs.rmSync(checked(dir, previous), { force: true });
  fs.rmSync(checked(dir, "agent-video.mp4"), { force: true });
  return meta;
}

export function saveRecordingMedia(projectId, id, buffer, { mime, ext, agentVariant, optimize = false, maxBytes = MAX_RECORDING_MEDIA_BYTES } = {}, rootDir = PROJECTS_DIR) {
  const resolved = resolveMediaMime(mime, ext);
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxBytes) {
    throw Object.assign(new Error("Invalid media size"), { statusCode: buffer?.length > maxBytes ? 413 : 400 });
  }
  return edit(projectId, id, rootDir, (dir, meta) => {
    if (meta.status !== "open") throw Object.assign(new Error("Recording resolved"), { statusCode: 409 });
    if (meta.inProgress) throw Object.assign(new Error("Cannot replace media while recording is in progress"), { statusCode: 409 });
    const rawFile = "raw." + resolved.extension;
    atomicFile(checked(dir, rawFile), buffer);
    return commitMediaMeta(dir, meta, { rawFile, size: buffer.length, mime: resolved.mime, agentVariant, optimize });
  });
}

export function saveRecordingMediaFromFile(projectId, id, tempFilePath, { mime, ext, agentVariant, optimize = false, maxBytes = MAX_RECORDING_MEDIA_BYTES } = {}, rootDir = PROJECTS_DIR) {
  const resolved = resolveMediaMime(mime, ext);
  const { fd, size } = openVerifiedRegularFile(tempFilePath);
  try {
    if (size <= 0 || size > maxBytes) {
      throw Object.assign(new Error("Invalid media size"), { statusCode: size > maxBytes ? 413 : 400 });
    }
    return edit(projectId, id, rootDir, (dir, meta) => {
      if (meta.status !== "open") throw Object.assign(new Error("Recording resolved"), { statusCode: 409 });
      if (meta.inProgress) throw Object.assign(new Error("Cannot replace media while recording is in progress"), { statusCode: 409 });
      const rawFile = "raw." + resolved.extension;
      const written = copyFdToAtomicFile(fd, checked(dir, rawFile));
      return commitMediaMeta(dir, meta, { rawFile, size: written, mime: resolved.mime, agentVariant, optimize });
    });
  } finally {
    fs.closeSync(fd);
  }
}

export function appendRecordingChunk(projectId, id, chunkPathOrBuffer, { mime, seq = null, maxBytes = MAX_RECORDING_MEDIA_BYTES, maxChunkBytes = MAX_MEDIA_CHUNK_BYTES } = {}, rootDir = PROJECTS_DIR) {
  const resolved = resolveMediaMime(mime);
  if (seq !== null && (!Number.isInteger(seq) || seq < 0)) throw Object.assign(new Error("Invalid chunk sequence"), { statusCode: 400 });
  const inspected = inspectChunkSource(chunkPathOrBuffer);
  try {
    if (inspected.size <= 0) throw Object.assign(new Error("Empty media chunk"), { statusCode: 400 });
    if (inspected.size > maxChunkBytes) {
      throw Object.assign(new Error("Media chunk too large"), { statusCode: 413, code: "CHUNK_TOO_LARGE" });
    }
    return edit(projectId, id, rootDir, (dir, meta) => {
      if (meta.status !== "open") throw Object.assign(new Error("Recording resolved"), { statusCode: 409 });
      if (!meta.inProgress) throw Object.assign(new Error("Recording already finalized"), { statusCode: 409 });
      const rawFile = "raw." + resolved.extension;
      // Validate exact MIME BEFORE duplicate check so mismatched retries are always rejected with 415
      if ((meta.rawMime && meta.rawMime !== resolved.mime) || (meta.rawFile && meta.rawFile !== rawFile)) {
        throw Object.assign(new Error("Chunk MIME type does not match recording"), { statusCode: 415 });
      }
      const currentSeq = Number.isInteger(meta.chunkSeq) ? meta.chunkSeq : -1;
      if (seq !== null) {
        if (seq === currentSeq) {
          if (meta.lastChunkSize === inspected.size && meta.lastChunkSha256 === inspected.sha256) {
            return { meta, duplicate: true };
          }
          throw Object.assign(new Error("Retried media chunk does not match committed chunk"), { statusCode: 409, code: "CHUNK_MISMATCH" });
        }
        if (seq !== currentSeq + 1) {
          throw Object.assign(new Error(`Out-of-order media chunk (expected ${currentSeq + 1}, got ${seq})`), {
            statusCode: 409, code: "CHUNK_OUT_OF_ORDER",
          });
        }
      }
      const currentBytes = Number(meta.rawBytes) || 0;
      if (currentBytes + inspected.size > maxBytes) {
        throw Object.assign(new Error("Recording media size limit exceeded"), { statusCode: 413, code: "MEDIA_SIZE_LIMIT" });
      }
      const targetPath = checked(dir, rawFile);
      const written = appendVerifiedChunk(chunkPathOrBuffer, inspected.fd, targetPath, currentBytes);
      const hasVideo = resolved.mime.startsWith("video/");
      Object.assign(meta, {
        rawFile,
        rawMime: resolved.mime,
        rawBytes: currentBytes + written,
        hasVideo,
        hasAudio: !hasVideo || meta.hasAudio,
        chunkSeq: seq !== null ? seq : currentSeq + 1,
        lastChunkSize: written,
        lastChunkSha256: inspected.sha256,
        lastChunkAt: meta.updatedAt,
      });
      try {
        writeJsonAtomic(checked(dir, "meta.json"), meta);
      } catch (err) {
        reconcileFileOffset(targetPath, currentBytes);
        throw err;
      }
      return { meta, duplicate: false };
    });
  } finally {
    if (inspected.fd !== null) fs.closeSync(inspected.fd);
  }
}

export function checkpointRecording(projectId, id, input = {}, rootDir = PROJECTS_DIR) {
  if (!object(input)) throw new Error("Expected a checkpoint object");
  const events = Array.isArray(input.events) ? input.events : [];
  const keyframes = Array.isArray(input.keyframes) ? input.keyframes : [];
  const seq = input.checkpointSeq !== undefined && input.checkpointSeq !== null ? Number(input.checkpointSeq) : null;
  if (seq !== null && (!Number.isInteger(seq) || seq < 0)) throw Object.assign(new Error("Invalid checkpoint sequence"), { statusCode: 400 });
  const durationMs = input.durationMs !== undefined ? validateDurationCeiling(input.durationMs) : undefined;
  const expectedChunkSeq = input.expectedChunkSeq !== undefined && input.expectedChunkSeq !== null ? Number(input.expectedChunkSeq) : null;
  if (expectedChunkSeq !== null && (!Number.isInteger(expectedChunkSeq) || expectedChunkSeq < -1)) {
    throw Object.assign(new Error("Invalid expectedChunkSeq"), { statusCode: 400 });
  }
  const serializedEvents = serializeEventsJsonl(events);

  return edit(projectId, id, rootDir, (dir, meta) => {
    if (meta.status !== "open") throw Object.assign(new Error("Recording resolved"), { statusCode: 409 });
    if (!meta.inProgress) throw Object.assign(new Error("Recording already finalized"), { statusCode: 409 });
    const existingFrames = Array.isArray(meta.keyframes) ? meta.keyframes : [];
    const preparedFrames = keyframes.map((f, i) => prepareFrame(f, existingFrames.length + i));
    const batchSha = hashBatchPayload(serializedEvents, preparedFrames);
    const currentSeq = Number.isInteger(meta.checkpointSeq) ? meta.checkpointSeq : -1;
    if (seq !== null) {
      if (seq === currentSeq) {
        if (meta.lastCheckpointSha256 === batchSha) {
          return { meta, duplicate: true, eventCount: meta.eventCount, keyframeCount: meta.keyframeCount };
        }
        throw Object.assign(new Error("Retried checkpoint does not match committed batch"), { statusCode: 409, code: "CHECKPOINT_MISMATCH" });
      }
      if (seq !== currentSeq + 1) {
        throw Object.assign(new Error(`Out-of-order checkpoint (expected ${currentSeq + 1}, got ${seq})`), {
          statusCode: 409, code: "CHECKPOINT_OUT_OF_ORDER",
        });
      }
    }
    const existingEvents = Number(meta.eventCount) || 0;
    validateEventsArray(events, existingEvents);
    if (existingFrames.length + keyframes.length > MAX_RECORDING_KEYFRAMES) {
      throw new Error(`Expected at most ${MAX_RECORDING_KEYFRAMES} keyframes`);
    }
    const timelinePath = checked(dir, "timeline.jsonl");
    const prevTimelineBytes = Number.isInteger(meta.timelineBytes)
      ? meta.timelineBytes
      : (fs.statSync(timelinePath, { throwIfNoEntry: false })?.size || 0);
    if (prevTimelineBytes + serializedEvents.length > MAX_TIMELINE_BYTES) {
      throw Object.assign(new Error("Recording telemetry size limit exceeded"), { statusCode: 413, code: "TIMELINE_SIZE_LIMIT" });
    }
    const writtenFramePaths = writePreparedFrames(dir, preparedFrames);
    try {
      reconcileFileOffset(timelinePath, prevTimelineBytes);
      if (serializedEvents.length) fs.appendFileSync(timelinePath, serializedEvents);
      meta.keyframes = [...existingFrames, ...preparedFrames.map(p => p.entry)];
      meta.keyframeCount = meta.keyframes.length;
      meta.eventCount = existingEvents + events.length;
      meta.timelineBytes = prevTimelineBytes + serializedEvents.length;
      if (durationMs !== undefined) meta.durationMs = Math.max(ms(meta.durationMs), durationMs);
      if (seq !== null) {
        meta.checkpointSeq = seq;
        meta.lastCheckpointSha256 = batchSha;
      }
      if (input.closing === true) {
        meta.closingAt = meta.closingAt || meta.updatedAt;
        if (expectedChunkSeq !== null) meta.expectedChunkSeq = expectedChunkSeq;
      }
      meta.lastChunkAt = meta.updatedAt;
      writeJsonAtomic(checked(dir, "meta.json"), meta);
      return { meta, duplicate: false, eventCount: meta.eventCount, keyframeCount: meta.keyframeCount };
    } catch (err) {
      reconcileFileOffset(timelinePath, prevTimelineBytes);
      for (const p of writtenFramePaths) fs.rmSync(p, { force: true });
      throw err;
    }
  });
}

export function finalizeRecording(projectId, id, input = {}, rootDir = PROJECTS_DIR, settings = loadStudioConfig()) {
  if (!object(input)) throw new Error("Expected a finalize object");
  const events = Array.isArray(input.events) ? input.events : [];
  const keyframes = Array.isArray(input.keyframes) ? input.keyframes : [];
  const durationMs = input.durationMs !== undefined ? validateDurationCeiling(input.durationMs) : undefined;
  const serializedEvents = serializeEventsJsonl(events);

  return edit(projectId, id, rootDir, (dir, meta) => {
    const existingFrames = Array.isArray(meta.keyframes) ? meta.keyframes : [];
    const preparedFrames = keyframes.map((f, i) => prepareFrame(f, existingFrames.length + i));
    const finalizeSha = hashBatchPayload(serializedEvents, preparedFrames);
    if (!meta.inProgress) {
      if ((events.length === 0 && keyframes.length === 0) || (meta.finalizeSha256 && meta.finalizeSha256 === finalizeSha)) {
        return { meta, alreadyFinalized: true };
      }
      throw Object.assign(new Error("Recording already finalized with unpersisted trailing data"), {
        statusCode: 409, code: "RECORDING_ALREADY_FINALIZED",
      });
    }
    const existingEvents = Number(meta.eventCount) || 0;
    validateEventsArray(events, existingEvents);
    if (existingFrames.length + keyframes.length > MAX_RECORDING_KEYFRAMES) {
      throw new Error(`Expected at most ${MAX_RECORDING_KEYFRAMES} keyframes`);
    }
    const timelinePath = checked(dir, "timeline.jsonl");
    const prevTimelineBytes = Number.isInteger(meta.timelineBytes)
      ? meta.timelineBytes
      : (fs.statSync(timelinePath, { throwIfNoEntry: false })?.size || 0);
    if (prevTimelineBytes + serializedEvents.length > MAX_TIMELINE_BYTES) {
      throw Object.assign(new Error("Recording telemetry size limit exceeded"), { statusCode: 413, code: "TIMELINE_SIZE_LIMIT" });
    }
    if (meta.rawFile && Number.isInteger(meta.rawBytes)) {
      assertNotTruncated(checked(dir, meta.rawFile), meta.rawBytes);
    }
    const writtenFramePaths = writePreparedFrames(dir, preparedFrames);
    try {
      if (meta.rawFile && Number.isInteger(meta.rawBytes)) {
        reconcileFileOffset(checked(dir, meta.rawFile), meta.rawBytes);
      }
      reconcileFileOffset(timelinePath, prevTimelineBytes);
      if (serializedEvents.length) fs.appendFileSync(timelinePath, serializedEvents);
      meta.keyframes = [...existingFrames, ...preparedFrames.map(p => p.entry)];
      meta.keyframeCount = meta.keyframes.length;
      meta.eventCount = existingEvents + events.length;
      meta.timelineBytes = prevTimelineBytes + serializedEvents.length;
      if (durationMs !== undefined) meta.durationMs = Math.max(ms(meta.durationMs), durationMs);
      if ("title" in input && typeof input.title === "string" && input.title.trim()) meta.title = text(input.title);
      if (typeof input.hasAudio === "boolean") meta.hasAudio = input.hasAudio;
      if (typeof input.hasVideo === "boolean") meta.hasVideo = input.hasVideo;
      if (input.recovered === true) meta.recovered = true;
      meta.inProgress = false;
      meta.finalizeSha256 = finalizeSha;
      delete meta.lastChunkAt;
      delete meta.closingAt;
      delete meta.expectedChunkSeq;
      delete meta.lastChunkSize;
      delete meta.lastChunkSha256;
      delete meta.lastCheckpointSha256;
      if (meta.rawFile) {
        meta.mediaVersion = meta.mediaVersion || newId("upload");
        meta.rawSeekable = !meta.rawFile.endsWith(".webm");
        meta.optimizationStatus = meta.hasVideo && settings.recordingOptimizeVideo ? "pending" : "none";
        meta.transcriptStatus = meta.hasAudio && input.willTranscribe === true ? "pending" : "none";
      } else {
        meta.optimizationStatus = "none";
        meta.transcriptStatus = "none";
      }
      persist(dir, meta, settings.recordingAgentVariant);
      return { meta, alreadyFinalized: false };
    } catch (err) {
      reconcileFileOffset(timelinePath, prevTimelineBytes);
      for (const p of writtenFramePaths) fs.rmSync(p, { force: true });
      throw err;
    }
  });
}

export function recoverStaleRecordings(rootDir = PROJECTS_DIR, { staleAfterMs = STALE_RECORDING_MS, closingGraceMs = CLOSING_GRACE_MS, settings = loadStudioConfig(), willTranscribe = false } = {}) {
  if (!fs.existsSync(rootDir)) return [];
  const recovered = [];
  for (const proj of listProjects(rootDir)) {
    let base;
    try { base = store(proj.id, rootDir); } catch { continue; }
    if (!fs.existsSync(base)) continue;
    const dirs = fs.readdirSync(base, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith("rec-"))
      .map(e => e.name);
    for (const recId of dirs) {
      let action = null;
      try {
        withProjectFileLock(checked(base, ".lock"), () => {
          const dir = recordingDir(base, recId);
          if (!fs.existsSync(checked(dir, "meta.json"))) return;
          const meta = readMeta(dir);
          if (!meta.inProgress) return;
          const now = Date.now();
          const lastTouch = Date.parse(meta.lastChunkAt || meta.updatedAt || meta.createdAt || "");
          const closingAt = meta.closingAt ? Date.parse(meta.closingAt) : NaN;
          const expired = Number.isFinite(closingAt)
            ? (now - closingAt) >= closingGraceMs
            : (!Number.isFinite(lastTouch) || (now - lastTouch) >= staleAfterMs);
          if (!expired) return;
          const hasData = Boolean(meta.rawFile && (meta.rawBytes || 0) > 0) || (meta.eventCount || 0) > 0 || (meta.keyframeCount || 0) > 0;
          if (!hasData) {
            const items = archived(base);
            if (items.some(r => r.id === recId)) writeJsonAtomic(checked(base, "archive.json"), { items: items.filter(r => r.id !== recId) });
            fs.rmSync(dir, { recursive: true });
            return;
          }
          if (meta.rawFile && Number.isInteger(meta.rawBytes)) {
            reconcileFileOffset(checked(dir, meta.rawFile), meta.rawBytes);
          }
          meta.recovered = true;
          meta.inProgress = false;
          meta.updatedAt = new Date().toISOString();
          delete meta.lastChunkAt;
          delete meta.closingAt;
          delete meta.expectedChunkSeq;
          delete meta.lastChunkSize;
          delete meta.lastChunkSha256;
          delete meta.lastCheckpointSha256;
          if (meta.rawFile) {
            meta.mediaVersion = meta.mediaVersion || newId("upload");
            meta.rawSeekable = !meta.rawFile.endsWith(".webm");
            meta.optimizationStatus = meta.hasVideo && settings.recordingOptimizeVideo ? "pending" : "none";
            meta.transcriptStatus = meta.hasAudio && willTranscribe ? "pending" : "none";
          } else {
            meta.optimizationStatus = "none";
            meta.transcriptStatus = "none";
          }
          persist(dir, meta, settings.recordingAgentVariant);
          action = { projectId: proj.id, meta };
        });
      } catch {
        // Ignore concurrent delete/finalize races during recovery scan
      }
      if (action) recovered.push(action);
    }
  }
  return recovered;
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
      meta.status = [...touched].every(pid => acknowledgments.has(pid)) ? "resolved" : "open";
      meta.resolvedAt = meta.status === "resolved" ? meta.resolvedAt || meta.updatedAt : null;
    }
    if ("title" in patch) meta.title = text(patch.title);
    if ("transcript" in patch) {
      meta.transcript = normalizedTranscript(patch.transcript);
      meta.transcribedMediaVersion = mediaVersion || null;
      if (meta.transcript.text && !("transcriptStatus" in patch)) meta.transcriptStatus = "ready";
    }
    if ("transcriptStatus" in patch) {
      if (!["none", "pending", "ready", "failed"].includes(patch.transcriptStatus)) throw new Error("Invalid transcript status");
      meta.transcriptStatus = patch.transcriptStatus;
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
  if (!/^(?:raw\.(?:webm|mp4|m4a)|agent-video\.mp4|agent-packet\.json|summary\.md|frames\/kf-\d{2,4}\.(?:jpg|png))$/.test(relPath)) throw new Error("Invalid recording file");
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
      if (meta.transcriptStatus === "pending") meta.transcriptStatus = "none";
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

// Losslessly remux MediaRecorder WebM files (-c copy) so Duration and Cues seek indexes are present on disk.
export async function remuxRecordingWebmAsync({ projectId, recId, rawPath, rootDir = PROJECTS_DIR, ffmpegPath = "ffmpeg", onDone, mediaVersion, getAgentVariant }) {
  const meta = getRecordingMeta(projectId, recId, rootDir);
  if (!meta.rawFile || !meta.rawFile.endsWith(".webm") || meta.rawSeekable) return null;
  const raw = resolveRecordingFile(projectId, recId, meta.rawFile, rootDir);
  if (rawPath !== raw) throw new Error("Invalid recording remux path");
  const dir = path.dirname(raw);
  const version = mediaVersion ?? meta.mediaVersion;
  const tmp = checked(dir, "." + newId("remux") + ".webm");
  const timeout = computeFfmpegTimeoutMs(meta.durationMs, meta.rawBytes);
  try {
    let ready = false;
    try {
      await exec(ffmpegPath, [...ffmpegRecordingInput(raw), "-map", "0", "-c", "copy", "-f", "webm", tmp], { timeout, maxBuffer: 4 * MiB });
      ready = fs.statSync(tmp).size > 0;
    } catch { /* Keep the original WebM if ffmpeg is missing or the payload is synthetic. */ }
    if (!ready) return null;
    const result = edit(projectId, recId, rootDir, (folder, latest) => {
      if (version !== latest.mediaVersion || latest.inProgress || latest.rawFile !== "raw.webm") return null;
      fs.renameSync(tmp, raw);
      Object.assign(latest, { rawBytes: fs.statSync(raw).size, rawSeekable: true });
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

export async function optimizeRecordingVideoAsync({ projectId, recId, rawPath, outPath, rootDir = PROJECTS_DIR, ffmpegPath = "ffmpeg", onDone, mediaVersion, getAgentVariant }) {
  const meta = getRecordingMeta(projectId, recId, rootDir);
  const raw = resolveRecordingFile(projectId, recId, meta.rawFile, rootDir);
  const dir = path.dirname(raw);
  const output = checked(dir, "agent-video.mp4");
  if (rawPath !== raw || outPath !== output) throw new Error("Invalid recording optimization paths");
  const version = mediaVersion ?? meta.mediaVersion;
  const tmp = checked(dir, "." + newId("encode") + ".mp4");
  const timeout = computeFfmpegTimeoutMs(meta.durationMs, meta.rawBytes);
  try {
    let ready = false;
    try {
      await exec(ffmpegPath, [...ffmpegRecordingInput(raw), "-map", "0:v:0", "-map", "0:a:0?",
        "-vf", "fps=4,scale='min(1280,iw)':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "32",
        "-preset", "veryfast", "-ac", "1", "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", tmp],
      { timeout, maxBuffer: 4 * MiB });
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
      if (meta.inProgress) return [];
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
