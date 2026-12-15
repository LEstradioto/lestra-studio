// Media capture: microphone and display streams, and recorder MIME selection.
import { canUseDisplayMedia } from "../tool-rail.mjs";

export function pickVideoMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  const prefs = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4",
  ];
  return prefs.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}

export function pickAudioOnlyMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  return prefs.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}

export function normalizeUploadMime(rawMime, hasVideo) {
  const base = String(rawMime || "").split(";")[0].trim().toLowerCase();
  if (["video/webm", "video/mp4", "audio/webm", "audio/mp4"].includes(base)) return base;
  if (base === "audio/m4a" || base === "audio/x-m4a") return "audio/mp4";
  return hasVideo ? "video/webm" : "audio/webm";
}

/* ───────── Start & Stop Capture Lifecycle ───────── */
export async function acquireMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) return null;
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      return null;
    }
  }
}

export async function acquireDisplayStream({ preferCurrentTab = false, cropEl = null } = {}) {
  if (!canUseDisplayMedia()) return { stream: null, cancelled: false };
  try {
    const constraints = preferCurrentTab
      ? { video: { preferCurrentTab: true }, audio: false }
      : { video: true, audio: false };
    const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
    if (cropEl && typeof window.CropTarget?.fromElement === "function") {
      const [track] = stream.getVideoTracks();
      if (track && typeof track.cropTo === "function") {
        try {
          const target = await window.CropTarget.fromElement(cropEl);
          await track.cropTo(target);
        } catch {
          // Keep full tab video if region crop fails
        }
      }
    }
    return { stream, cancelled: false };
  } catch (err) {
    const name = String(err?.name || "");
    const cancelled = name === "NotAllowedError" || name === "AbortError";
    return { stream: null, cancelled, error: err };
  }
}
