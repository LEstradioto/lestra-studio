import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import {
  ffmpegRecordingInput, getRecordingMeta, optimizeRecordingVideoAsync, recordingMediaExtensions,
  resolveRecordingFile, saveRecordingMedia, updateRecording
} from "../core/recordings.mjs";
import { sendJson, readBody } from "./http.mjs";

const exec = promisify(execFile);

export async function uploadRecording(req, res, projectId, id, context) {
  const { config, projectsDir, ffmpegPath, transcribeAudioBuffer, state: { broadcast, currentRecordingSettings } } = context;
  const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!Object.hasOwn(recordingMediaExtensions, mime)) return sendJson(res, 415, { error: "Unsupported recording media" });
  const buffer = await readBody(req, 100 * 1024 * 1024);
  const settings = currentRecordingSettings();
  const meta = saveRecordingMedia(projectId, id, buffer, {
    mime, agentVariant: settings.recordingAgentVariant, optimize: settings.recordingOptimizeVideo,
  }, projectsDir);
  const rawPath = resolveRecordingFile(projectId, id, meta.rawFile, projectsDir);
  if (meta.optimizationStatus === "pending") {
    void optimizeRecordingVideoAsync({
      projectId, recId: id, rootDir: projectsDir, ffmpegPath, rawPath,
      outPath: path.join(path.dirname(rawPath), "agent-video.mp4"), mediaVersion: meta.mediaVersion,
      getAgentVariant: () => currentRecordingSettings().recordingAgentVariant,
      onDone: () => broadcast("recording_optimization_finished"),
    }).catch(error => console.error("Recording optimization:", error.message));
  }
  if (!meta.transcript.text && (config.localSttUrl || config.fluidVoiceUrl)) {
    let audio = buffer;
    let audioMime = mime;
    if (meta.hasVideo) {
      try {
        const { stdout } = await exec(ffmpegPath, [...ffmpegRecordingInput(rawPath), "-vn", "-map", "0:a:0", "-ac", "1",
          "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", "pipe:1"],
        { encoding: "buffer", maxBuffer: 20 * 1024 * 1024, timeout: 60000 });
        audio = stdout;
        audioMime = "audio/mpeg";
      } catch {
        audio = null;
      }
    }
    if (audio?.length) {
      const transcript = await transcribeAudioBuffer(audio, audioMime, { timestamps: true });
      if (transcript.ok) {
        try {
          updateRecording(projectId, id, { transcript, hasAudio: true }, projectsDir, {
            mediaVersion: meta.mediaVersion, agentVariant: currentRecordingSettings().recordingAgentVariant,
          });
        } catch (error) {
          if (error.statusCode !== 409) throw error;
        }
      }
    }
  }
  const recording = getRecordingMeta(projectId, id, projectsDir);
  return sendJson(res, 200, { ok: true, recording, transcript: recording.transcript, state: broadcast("recording_media_saved") });
}
