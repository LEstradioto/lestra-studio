import { session, nowMs } from "./session.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Stage compositor: paints the stage media plus strokes and ripples onto a canvas, and bakes annotated keyframes.
import { STROKE_INK, drawContained, drawStroke } from "../strokes.mjs";
import { getActiveRecContext } from "./context.mjs";

const MAX_KEYFRAMES = 200;

const AUTO_KEYFRAME_LIMIT = 150; // preserve 50 slots for explicit clicks, drawings & marks

export const COMPOSITOR_FPS = 24;

export const COMPOSITOR_MAX_EDGE = 1280;

const KEYFRAME_MAX_BYTES = 1900 * 1024; // stay safely under 2 MiB server cap

export const LASER_SOLID_MS = 2000;

export const LASER_TOTAL_MS = 3000;

export const RIPPLE_TOTAL_MS = 3000;

const SPEECH_KF_THROTTLE_MS = 1500;

const VIDEO_KF_THROTTLE_MS = 1200;

const LONG_SESSION_KF_THRESHOLD = 36;
const LONG_SPEECH_KF_THROTTLE_MS = 4000;
const LONG_VIDEO_KF_THROTTLE_MS = 3000;

/* ───────── Stage Media Geometry & Canvas Drawing ───────── */
export function resolveMediaRect(ctx) {
  const stageEl = ctx?.stageEl || document.querySelector("#main .dz");
  if (!stageEl) return null;
  const stageRect = stageEl.getBoundingClientRect();
  if (stageRect.width < 10 || stageRect.height < 10) return null;
  const r = ctx?.mediaRect?.();
  if (r && r.width >= 24 && r.height >= 24) {
    // Clamp to visible stage bounds
    const left = Math.max(stageRect.left, r.left);
    const top = Math.max(stageRect.top, r.top);
    const right = Math.min(stageRect.right, r.right);
    const bottom = Math.min(stageRect.bottom, r.bottom);
    if (right - left >= 24 && bottom - top >= 24) {
      return { left, top, width: right - left, height: bottom - top, right, bottom, stageRect };
    }
  }
  return {
    left: stageRect.left,
    top: stageRect.top,
    width: stageRect.width,
    height: stageRect.height,
    right: stageRect.right,
    bottom: stageRect.bottom,
    stageRect,
  };
}

export function drawStrokesAndRipplesOnCanvas(c2d, box, nowPerf) {
  if (!session) return;
  const { x: ox, y: oy, w: rw, h: rh } = box;
  const allStrokes = session.activeStroke ? [...session.strokes, session.activeStroke] : session.strokes;
  for (const s of allStrokes) {
    let alpha = 1;
    if (!s.pinned && s.endedAt) {
      const age = nowPerf - s.endedAt;
      if (age >= LASER_TOTAL_MS) continue;
      if (age > LASER_SOLID_MS) alpha = Math.max(0, 1 - (age - LASER_SOLID_MS) / (LASER_TOTAL_MS - LASER_SOLID_MS));
    }
    drawStroke(c2d, s, box, { alpha });
  }

  for (const r of session.ripples) {
    const age = nowPerf - r.createdAt;
    if (age >= RIPPLE_TOTAL_MS) continue;
    const alpha = age > 2200 ? Math.max(0, 1 - (age - 2200) / 800) : 1;
    const cx = ox + r.x * rw;
    const cy = oy + r.y * rh;
    c2d.save();
    c2d.globalAlpha = alpha;
    // Expanding ring (first 450ms)
    if (age < 450) {
      const prog = age / 450;
      const rad = 6 + prog * 16;
      c2d.beginPath();
      c2d.arc(cx, cy, rad, 0, Math.PI * 2);
      c2d.strokeStyle = STROKE_INK;
      c2d.lineWidth = 2.5 * (1 - prog * 0.5);
      c2d.stroke();
    }
    // Pin dot at exact click point
    c2d.beginPath();
    c2d.arc(cx, cy, 4, 0, Math.PI * 2);
    c2d.fillStyle = STROKE_INK;
    c2d.fill();
    c2d.strokeStyle = "rgba(11, 11, 13, 0.7)";
    c2d.lineWidth = 1.5;
    c2d.stroke();
    // 20px numbered amber badge offset +10/-10
    const bx = Math.min(ox + rw - 12, cx + 12);
    const by = Math.max(oy + 12, cy - 12);
    c2d.beginPath();
    c2d.arc(bx, by, 10, 0, Math.PI * 2);
    c2d.fillStyle = STROKE_INK;
    c2d.fill();
    c2d.strokeStyle = "rgba(11, 11, 13, 0.65)";
    c2d.lineWidth = 1.5;
    c2d.stroke();
    c2d.fillStyle = "#1a1200";
    c2d.font = "700 11px -apple-system, BlinkMacSystemFont, sans-serif";
    c2d.textAlign = "center";
    c2d.textBaseline = "middle";
    c2d.fillText(String(r.seq), bx, by + 0.5);
    c2d.restore();
  }
}

export function drawStageMediaToCanvas(c2d, cw, ch, ctx) {
  c2d.fillStyle = "#060607";
  c2d.fillRect(0, 0, cw, ch);
  const box = { x: 0, y: 0, w: cw, h: ch };

  if (ctx?.drawCompositorFrame) {
    const customBox = ctx.drawCompositorFrame(c2d, cw, ch);
    if (customBox) return customBox;
  }

  if (session?.displayVideoEl && session.displayVideoEl.readyState >= 2) {
    const b = drawContained(c2d, session.displayVideoEl, cw, ch);
    if (b) return b;
  }

  if (ctx?.videoEl && ctx.videoEl.readyState >= 2) {
    const b = drawContained(c2d, ctx.videoEl, cw, ch);
    if (b) return b;
  }

  if (ctx?.mediaEl && ctx.mediaEl.tagName === "IMG" && ctx.mediaEl.complete && ctx.mediaEl.naturalWidth > 0) {
    const b = drawContained(c2d, ctx.mediaEl, cw, ch);
    if (b) return b;
  }

  // Fallback synthetic visual frame for text_doc / html_preview when no video stream is available
  c2d.fillStyle = "#111114";
  c2d.fillRect(24, 24, cw - 48, ch - 48);
  c2d.strokeStyle = "rgba(255,255,255,0.12)";
  c2d.lineWidth = 1;
  c2d.strokeRect(24, 24, cw - 48, ch - 48);
  c2d.fillStyle = "#ededef";
  c2d.font = "600 22px -apple-system, BlinkMacSystemFont, sans-serif";
  c2d.fillText(String(ctx?.title || tr("review")).slice(0, 72), 48, 72);
  c2d.fillStyle = "#a0a0a8";
  c2d.font = "500 13px ui-monospace, SFMono-Regular, Menlo, monospace";
  const sub = [ctx?.projectName || ctx?.projectId, ctx?.mode, ctx?.assetType, ctx?.assetPath].filter(Boolean).join(" · ");
  c2d.fillText(sub.slice(0, 100), 48, 102);

  if (ctx?.mode === "texts") {
    const docBody = document.getElementById("textDocBody");
    const txt = String(docBody?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    if (txt) {
      c2d.fillStyle = "#d4d4d8";
      c2d.font = "400 15px -apple-system, BlinkMacSystemFont, sans-serif";
      const words = txt.slice(0, 1200).split(/\s+/);
      let line = "";
      let y = 142;
      const maxW = cw - 96;
      for (const word of words) {
        const test = line ? `${line} ${word}` : word;
        if (c2d.measureText(test).width > maxW) {
          c2d.fillText(line, 48, y);
          line = word;
          y += 22;
          if (y > ch - 56) break;
        } else {
          line = test;
        }
      }
      if (line && y <= ch - 56) c2d.fillText(line, 48, y);
    }
  }
  return box;
}

export function captureAnnotatedKeyframe(reason, seq = null) {
  if (!session) return;
  const isAutoReason = reason === "context_change" || reason === "speech_start" || reason === "video_pause" || reason === "video_seek";
  const maxAllowed = isAutoReason ? AUTO_KEYFRAME_LIMIT : MAX_KEYFRAMES;
  const totalKeyframes = session.capturedKeyframeCount || 0;
  if (totalKeyframes >= maxAllowed) return;
  const isLongSession = totalKeyframes >= LONG_SESSION_KF_THRESHOLD;
  const speechThrottle = isLongSession ? LONG_SPEECH_KF_THROTTLE_MS : SPEECH_KF_THROTTLE_MS;
  const videoThrottle = isLongSession ? LONG_VIDEO_KF_THROTTLE_MS : VIDEO_KF_THROTTLE_MS;
  const nowPerf = performance.now();
  const ctx = getActiveRecContext() || session.lastContextObj;
  const liveVideoSec = ctx?.mode === "reels" && Number.isFinite(ctx.videoTimeSec)
    ? Math.round(ctx.videoTimeSec * 20) / 20
    : (ctx?.videoEl && Number.isFinite(ctx.videoEl.currentTime) ? Math.round(ctx.videoEl.currentTime * 20) / 20 : null);
  const vBucket = liveVideoSec !== null ? Math.round(liveVideoSec * 2) : "";
  const autoSig = `${ctx?.projectId || ""}|${ctx?.mode || ""}|${ctx?.targetId || ""}|${ctx?.itemId || ""}|${ctx?.variant || ""}|${ctx?.lens || ""}|${ctx?.assetPath || ""}|${vBucket}|${session.strokeCounter}|${session.clickSeq}`;
  if (isAutoReason && autoSig === session.lastAutoKfSig) return;
  if (reason === "context_change" && nowPerf - session.lastContextKfAt < 650) return;
  if (reason === "context_change") session.lastContextKfAt = nowPerf;
  if (reason === "speech_start" && nowPerf - (session.lastSpeechKfAt || 0) < speechThrottle) return;
  if (reason === "speech_start") session.lastSpeechKfAt = nowPerf;
  if ((reason === "video_pause" || reason === "video_seek") && nowPerf - (session.lastVideoKfAt || 0) < videoThrottle) return;
  if (reason === "video_pause" || reason === "video_seek") session.lastVideoKfAt = nowPerf;

  const kfCanvas = session.kfCanvas || document.createElement("canvas");
  session.kfCanvas = kfCanvas;

  // Determine ideal aspect ratio
  let srcW = 1280;
  let srcH = 720;
  if (session.compositorCanvas) {
    srcW = session.compositorCanvas.width;
    srcH = session.compositorCanvas.height;
  } else if (session.displayVideoEl && session.displayVideoEl.videoWidth > 0) {
    srcW = session.displayVideoEl.videoWidth;
    srcH = session.displayVideoEl.videoHeight;
  } else if (ctx?.videoEl && ctx.videoEl.videoWidth > 0) {
    srcW = ctx.videoEl.videoWidth;
    srcH = ctx.videoEl.videoHeight;
  } else {
    const mr = resolveMediaRect(ctx);
    if (mr && mr.width > 40 && mr.height > 40) {
      srcW = mr.width;
      srcH = mr.height;
    }
  }
  const scale = Math.min(1, COMPOSITOR_MAX_EDGE / Math.max(srcW, srcH, 1));
  const w = Math.max(2, Math.floor((srcW * scale) / 2) * 2);
  const h = Math.max(2, Math.floor((srcH * scale) / 2) * 2);
  kfCanvas.width = w;
  kfCanvas.height = h;
  const c2d = kfCanvas.getContext("2d");
  if (!c2d) return;

  try {
    const box = drawStageMediaToCanvas(c2d, w, h, ctx);
    drawStrokesAndRipplesOnCanvas(c2d, box, nowPerf);
    let dataUrl = kfCanvas.toDataURL("image/jpeg", 0.78);
    if (dataUrl.length * 0.75 > KEYFRAME_MAX_BYTES) {
      dataUrl = kfCanvas.toDataURL("image/jpeg", 0.58);
    }
    if (dataUrl.startsWith("data:image/jpeg;base64,") && dataUrl.length * 0.75 <= KEYFRAME_MAX_BYTES) {
      session.lastAutoKfSig = autoSig;
      session.capturedKeyframeCount = (session.capturedKeyframeCount || 0) + 1;
      session.keyframes.push({
        dataUrl,
        tMs: nowMs(),
        reason: String(reason || "frame"),
        ...(Number.isInteger(seq) ? { seq } : {}),
        ...(liveVideoSec !== null ? { videoTimeSec: liveVideoSec } : {}),
        ...(ctx?.projectId ? { projectId: ctx.projectId } : {}),
        ...(ctx?.mode ? { mode: ctx.mode } : {}),
        ...(ctx?.itemId || ctx?.targetId ? { targetId: ctx.itemId || ctx.targetId } : {}),
      });
    }
  } catch {
    // Tainted canvas or cross-origin image: fail gracefully without breaking recording
  }
}
