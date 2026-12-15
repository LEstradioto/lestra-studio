import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { recordProjectActivity } from "../core/history.mjs";
import {
  CLOSING_GRACE_MS, MAX_MEDIA_CHUNK_BYTES, MAX_RECORDING_MEDIA_BYTES, appendRecordingChunk,
  checkpointRecording, computeFfmpegTimeoutMs, ffmpegRecordingInput, finalizeRecording,
  getRecording, getRecordingMeta, optimizeRecordingVideoAsync, recordingMediaExtensions,
  recoverStaleRecordings, remuxRecordingWebmAsync, resolveRecordingFile, saveRecordingMediaFromFile, updateRecording,
} from "../core/recordings.mjs";
import { readJsonBody, sendJson, streamRequestToFile } from "./http.mjs";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const STT_SEGMENT_SEC = 480; // 8-minute slices stay well under Whisper/STT size and timeout ceilings

function makePrivateUploadDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lestra-studio-${prefix}-`));
}

function probeDurationSec(filePath, ffmpegPath) {
  const ffprobe = ffmpegPath && ffmpegPath !== "ffmpeg"
    ? path.join(path.dirname(ffmpegPath), "ffprobe")
    : "ffprobe";
  return exec(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", filePath], { timeout: 15000 })
    .then(({ stdout }) => {
      const n = Number(String(stdout || "").trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    })
    .catch(() => null);
}

function shiftSegments(segments, offsetSec) {
  if (!Array.isArray(segments) || !segments.length) return [];
  const offsetMs = Math.round(offsetSec * 1000);
  return segments.map((s) => {
    const startMs = Number.isFinite(Number(s?.startMs)) ? Number(s.startMs) + offsetMs : Math.round((Number(s?.start || 0) + offsetSec) * 1000);
    const endMs = Number.isFinite(Number(s?.endMs)) ? Number(s.endMs) + offsetMs : Math.round((Number(s?.end || 0) + offsetSec) * 1000);
    return { ...s, startMs, endMs, start: startMs / 1000, end: endMs / 1000 };
  });
}

async function transcribeSliceWithRetry(transcribeAudioBuffer, sliceBuf) {
  let lastRes = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await transcribeAudioBuffer(sliceBuf, "audio/mpeg", { timestamps: true });
      if (res?.ok && res.text) return res;
      lastRes = res;
    } catch (err) {
      lastRes = { ok: false, error: err?.message || "Transcription failed" };
    }
  }
  return lastRes || { ok: false, error: "Transcription failed" };
}

export async function transcribeRecordingFile(rawPath, meta, { ffmpegPath, transcribeAudioBuffer, segmentSec = STT_SEGMENT_SEC }) {
  const rawBytes = Number(meta.rawBytes) || (fs.statSync(rawPath, { throwIfNoEntry: false })?.size || 0);
  if (!rawBytes) return null;

  // Fast path for small audio-only uploads (also preserves synthetic audio tests without ffmpeg).
  if (!meta.hasVideo && rawBytes <= 12 * MiB) {
    const audio = fs.readFileSync(rawPath);
    return transcribeAudioBuffer(audio, meta.rawMime || "audio/mp4", { timestamps: true });
  }

  const tmpDir = makePrivateUploadDir("stt");
  try {
    const outPattern = path.join(tmpDir, "seg-%03d.mp3");
    const timeout = computeFfmpegTimeoutMs(meta.durationMs, rawBytes);
    let segmented = false;
    try {
      await exec(ffmpegPath, [
        ...ffmpegRecordingInput(rawPath),
        "-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k",
        "-f", "segment", "-segment_time", String(segmentSec), "-reset_timestamps", "1", outPattern,
      ], { timeout, maxBuffer: 4 * MiB });
      segmented = true;
    } catch {
      segmented = false;
    }

    const sliceFiles = segmented
      ? fs.readdirSync(tmpDir).filter(f => /^seg-\d+\.mp3$/.test(f)).sort().map(f => path.join(tmpDir, f))
      : [];

    if (!sliceFiles.length) {
      if (!meta.hasVideo && rawBytes <= 25 * MiB) {
        return transcribeAudioBuffer(fs.readFileSync(rawPath), meta.rawMime || "audio/mp4", { timestamps: true });
      }
      return null;
    }

    const texts = [];
    const segments = [];
    const failedSlices = [];
    let provider = "";
    let offsetSec = 0;
    for (let i = 0; i < sliceFiles.length; i++) {
      const slicePath = sliceFiles[i];
      const sliceBuf = fs.readFileSync(slicePath);
      if (!sliceBuf.length) continue;
      const res = await transcribeSliceWithRetry(transcribeAudioBuffer, sliceBuf);
      if (res?.ok && res.text) {
        if (!provider && res.provider) provider = res.provider;
        texts.push(res.text.trim());
        segments.push(...shiftSegments(res.segments, offsetSec));
      } else {
        failedSlices.push(i);
      }
      if (i + 1 < sliceFiles.length) {
        const probed = await probeDurationSec(slicePath, ffmpegPath);
        offsetSec += probed ?? segmentSec;
      }
    }
    const mergedText = texts.join(" ").trim();
    if (failedSlices.length > 0) {
      return {
        ok: false,
        partial: Boolean(mergedText),
        provider: provider || "offline",
        text: mergedText,
        segments,
        failedSlices,
        totalSlices: sliceFiles.length,
        ext: "mp3",
        mime: "audio/mpeg",
        error: `Transcription failed for ${failedSlices.length} of ${sliceFiles.length} audio slice(s).`,
      };
    }
    if (!mergedText) return { ok: false, provider: provider || "offline", text: "", segments: [] };
    return { ok: true, provider: provider || "whisper", text: mergedText, segments, ext: "mp3", mime: "audio/mpeg" };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runRecordingPostProcess(projectId, id, meta, context, { awaitTranscript = false } = {}) {
  const { config, projectsDir, ffmpegPath, transcribeAudioBuffer, state: { broadcast, currentRecordingSettings } } = context;
  if (!meta?.rawFile) return;
  const rawPath = resolveRecordingFile(projectId, id, meta.rawFile, projectsDir);
  const needsRemux = Boolean(meta.rawFile?.endsWith(".webm") && !meta.rawSeekable);
  const needsOptimize = meta.optimizationStatus === "pending";
  if (needsRemux || needsOptimize) {
    void (async () => {
      if (needsRemux) {
        try {
          await remuxRecordingWebmAsync({
            projectId, recId: id, rootDir: projectsDir, ffmpegPath, rawPath,
            mediaVersion: meta.mediaVersion,
            getAgentVariant: () => currentRecordingSettings().recordingAgentVariant,
            onDone: () => broadcast("recording_remuxed"),
          });
        } catch (error) {
          console.error("Recording remux:", error.message);
        }
      }
      if (needsOptimize) {
        try {
          await optimizeRecordingVideoAsync({
            projectId, recId: id, rootDir: projectsDir, ffmpegPath, rawPath,
            outPath: path.join(path.dirname(rawPath), "agent-video.mp4"), mediaVersion: meta.mediaVersion,
            getAgentVariant: () => currentRecordingSettings().recordingAgentVariant,
            onDone: () => broadcast("recording_optimization_finished"),
          });
        } catch (error) {
          console.error("Recording optimization:", error.message);
        }
      }
    })();
  }
  const shouldTranscribe = !meta.transcript?.text && Boolean(config.localSttUrl || config.fluidVoiceUrl);
  if (!shouldTranscribe) return;

  const doTranscribe = async () => {
    try {
      const transcript = await transcribeRecordingFile(rawPath, meta, { ffmpegPath, transcribeAudioBuffer });
      const patch = transcript?.ok
        ? { transcript, hasAudio: true, transcriptStatus: "ready" }
        : transcript?.partial
          ? { transcript, hasAudio: true, transcriptStatus: "failed" }
          : { transcriptStatus: transcript ? "failed" : "none" };
      updateRecording(projectId, id, patch, projectsDir, {
        mediaVersion: meta.mediaVersion, agentVariant: currentRecordingSettings().recordingAgentVariant,
      });
      if (!awaitTranscript) broadcast("recording_transcribed");
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 409) return;
      try {
        updateRecording(projectId, id, { transcriptStatus: "failed" }, projectsDir, {
          mediaVersion: meta.mediaVersion, agentVariant: currentRecordingSettings().recordingAgentVariant,
        });
        if (!awaitTranscript) broadcast("recording_transcribed");
      } catch { /* Recording may have been deleted or archived */ }
    }
  };

  if (awaitTranscript) await doTranscribe();
  else void doTranscribe();
}

export async function uploadRecording(req, res, projectId, id, context) {
  const { projectsDir, state: { broadcast, currentRecordingSettings } } = context;
  const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!Object.hasOwn(recordingMediaExtensions, mime)) return sendJson(res, 415, { error: "Unsupported recording media" });
  const tmpDir = makePrivateUploadDir("media");
  const tmpPath = path.join(tmpDir, "payload.bin");
  try {
    const { bytes } = await streamRequestToFile(req, tmpPath, MAX_RECORDING_MEDIA_BYTES, { limitCode: "MEDIA_SIZE_LIMIT" });
    if (!bytes) return sendJson(res, 400, { error: "Invalid media size" });
    const settings = currentRecordingSettings();
    const meta = saveRecordingMediaFromFile(projectId, id, tmpPath, {
      mime, agentVariant: settings.recordingAgentVariant, optimize: settings.recordingOptimizeVideo,
    }, projectsDir);
    await runRecordingPostProcess(projectId, id, meta, context, { awaitTranscript: true });
    const recording = getRecordingMeta(projectId, id, projectsDir);
    return sendJson(res, 200, { ok: true, recording, transcript: recording.transcript, state: broadcast("recording_media_saved") });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function uploadRecordingChunk(req, res, projectId, id, context) {
  const { projectsDir, state: { broadcast } } = context;
  const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!Object.hasOwn(recordingMediaExtensions, mime)) return sendJson(res, 415, { error: "Unsupported recording media" });
  const rawSeq = req.headers["x-chunk-seq"];
  let seq = null;
  if (rawSeq !== undefined) {
    const parsed = Number(rawSeq);
    if (!Number.isInteger(parsed) || parsed < 0) return sendJson(res, 400, { error: "Invalid X-Chunk-Seq header" });
    seq = parsed;
  }
  const tmpDir = makePrivateUploadDir("chunk");
  const tmpPath = path.join(tmpDir, "payload.bin");
  try {
    const { bytes } = await streamRequestToFile(req, tmpPath, MAX_MEDIA_CHUNK_BYTES, { limitCode: "CHUNK_TOO_LARGE" });
    if (!bytes) return sendJson(res, 400, { error: "Empty media chunk" });
    const { meta, duplicate } = appendRecordingChunk(projectId, id, tmpPath, { mime, seq }, projectsDir);
    return sendJson(res, 200, {
      ok: true, duplicate, rawBytes: meta.rawBytes, chunkSeq: meta.chunkSeq,
      state: broadcast("recording_chunk_saved"),
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function checkpointRecordingRoute(req, res, projectId, id, context) {
  const { projectsDir, state: { broadcast } } = context;
  const body = await readJsonBody(req, 24 * MiB);
  const { eventCount, keyframeCount, duplicate, meta } = checkpointRecording(projectId, id, body, projectsDir);
  if (body.closing === true) {
    const t = setTimeout(() => {
      try { recoverStaleRecordingsInBackground(context); } catch {}
    }, CLOSING_GRACE_MS + 250);
    t.unref?.();
  }
  return sendJson(res, 200, {
    ok: true, duplicate, eventCount, keyframeCount, durationMs: meta.durationMs,
    state: broadcast("recording_checkpoint_saved"),
  });
}

export async function finalizeRecordingRoute(req, res, projectId, id, context) {
  const { config, projectsDir, state: { broadcast, currentRecordingSettings } } = context;
  const body = await readJsonBody(req, 24 * MiB);
  const settings = currentRecordingSettings();
  const willTranscribe = Boolean(config.localSttUrl || config.fluidVoiceUrl);
  const { meta, alreadyFinalized } = finalizeRecording(projectId, id, { ...body, willTranscribe }, projectsDir, settings);
  const { agentPacket } = getRecording(projectId, id, projectsDir);
  if (!alreadyFinalized) {
    recordProjectActivity(projectId, {
      kind: "recording_created",
      label: meta.recovered ? "Recording recovered" : "Recording created",
      targetType: meta.targetType,
      targetId: meta.targetId,
      mode: meta.mode,
      bundleId: meta.bundleId,
      itemId: meta.itemId || (meta.targetType === "bundle_item" ? meta.targetId : null),
    }, projectsDir);
    void runRecordingPostProcess(projectId, id, meta, context, { awaitTranscript: false });
  }
  const state = broadcast(alreadyFinalized ? "recording_finalized" : "recording_created");
  return sendJson(res, 200, { ok: true, recording: meta, agentPacket, alreadyFinalized, state });
}

export function recoverStaleRecordingsInBackground(context, { staleAfterMs, closingGraceMs } = {}) {
  const { config, projectsDir, state: { broadcast, currentRecordingSettings } } = context;
  const settings = currentRecordingSettings();
  const willTranscribe = Boolean(config.localSttUrl || config.fluidVoiceUrl);
  const recovered = recoverStaleRecordings(projectsDir, {
    ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
    ...(closingGraceMs !== undefined ? { closingGraceMs } : {}),
    settings,
    willTranscribe,
  });
  for (const { projectId, meta } of recovered) {
    recordProjectActivity(projectId, {
      kind: "recording_created",
      label: "Recording recovered",
      targetType: meta.targetType,
      targetId: meta.targetId,
      mode: meta.mode,
      bundleId: meta.bundleId,
      itemId: meta.itemId || (meta.targetType === "bundle_item" ? meta.targetId : null),
    }, projectsDir);
    void runRecordingPostProcess(projectId, meta.id, meta, context, { awaitTranscript: false });
  }
  if (recovered.length) broadcast("recording_recovered");
  return recovered;
}
