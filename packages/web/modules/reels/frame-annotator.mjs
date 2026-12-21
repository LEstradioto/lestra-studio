import { applyState, refreshState } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Frame annotator: freeze a video frame, draw strokes on it and save the annotated still as a note.
/* ───────── Paused-Video Frame Annotator (In-Place Stage Overlay) ───────── */
import {
  clearDraft, currentProject, esc, fmtSec, isRecBusy, projPath, registerDraftBaseline, runtime, send, toast, ui,
} from "../../core/context.mjs";
import { pushAnnotationUndo } from "../../ui/annotations.mjs";
import { ic } from "../../ui/icons.mjs";
import { containRect, drawStroke } from "../../ui/strokes.mjs";
import { waitVideoFrameReady } from "./compare.mjs";
import { reelLiveNote } from "./live-note.mjs";

let frameAnnSession = null;

/** Burn the `@time` pill into the lower-left corner of an exported frame. */
export function drawFrameTimestampPill(c2d, w, h, timeText) {
  if (!timeText) return;
  const label = `@${timeText}`;
  const minDim = Math.min(w, h);
  const fontSize = Math.max(13, Math.round(minDim * 0.032));
  const padX = Math.round(fontSize * 0.75);
  const padY = Math.round(fontSize * 0.42);
  const dotR = Math.max(3, Math.round(fontSize * 0.22));
  const gap = Math.round(fontSize * 0.45);
  const margin = Math.max(12, Math.round(minDim * 0.03));

  c2d.save();
  c2d.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const textW = Math.ceil(c2d.measureText(label).width);
  const pillW = padX * 2 + dotR * 2 + gap + textW;
  const pillH = fontSize + padY * 2;
  const px = margin;
  const py = Math.max(margin, h - margin - pillH);

  c2d.beginPath();
  if (typeof c2d.roundRect === "function") c2d.roundRect(px, py, pillW, pillH, pillH / 2);
  else c2d.rect(px, py, pillW, pillH);
  c2d.fillStyle = "rgba(11, 11, 13, 0.84)";
  c2d.fill();
  c2d.lineWidth = Math.max(1.2, fontSize * 0.09);
  c2d.strokeStyle = "rgba(245, 165, 36, 0.65)";
  c2d.stroke();

  c2d.beginPath();
  c2d.arc(px + padX + dotR, py + pillH / 2, dotR, 0, Math.PI * 2);
  c2d.fillStyle = "#f5a524";
  c2d.fill();

  c2d.fillStyle = "#f5f5f7";
  c2d.textBaseline = "middle";
  c2d.textAlign = "left";
  c2d.fillText(label, px + padX + dotR * 2 + gap, py + pillH / 2 + 0.5);
  c2d.restore();
}

function redrawFrameAnnotator() {
  const s = frameAnnSession;
  if (!s || !s.canvas || !s.overlayEl) return;
  const rect = s.overlayEl.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width));
  const cssH = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bufW = Math.max(1, Math.round(cssW * dpr));
  const bufH = Math.max(1, Math.round(cssH * dpr));
  if (s.canvas.width !== bufW || s.canvas.height !== bufH) {
    s.canvas.width = bufW;
    s.canvas.height = bufH;
  }
  s.overlayEl.classList.toggle("is-narrow", cssW < 460);
  const c2d = s.canvas.getContext("2d");
  if (!c2d) return;
  c2d.save();
  c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  c2d.fillStyle = "#000";
  c2d.fillRect(0, 0, cssW, cssH);
  const box = containRect(cssW, cssH, s.capW, s.capH) || { x: 0, y: 0, w: cssW, h: cssH };
  s.box = box;
  c2d.drawImage(s.frameCanvas, box.x, box.y, box.w, box.h);
  for (const stroke of s.activeStroke ? [...s.strokes, s.activeStroke] : s.strokes) drawStroke(c2d, stroke, box);
  c2d.restore();
}

function syncFrameAnnotatorControls() {
  const s = frameAnnSession;
  if (!s || !s.overlayEl) return;
  const hasStrokes = s.strokes.length > 0;
  const undoBtn = s.overlayEl.querySelector("#btnFaUndo");
  const clearBtn = s.overlayEl.querySelector("#btnFaClear");
  if (undoBtn) undoBtn.disabled = !hasStrokes || s.saving;
  if (clearBtn) clearBtn.disabled = !hasStrokes || s.saving;
  s.overlayEl.querySelectorAll("[data-fa-tool]").forEach((btn) => {
    const on = btn.dataset.faTool === s.tool;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", String(on));
  });
}

export function undoFrameAnnotatorStroke() {
  const s = frameAnnSession;
  if (!s || s.saving || !s.strokes.length) return false;
  s.strokes.pop();
  redrawFrameAnnotator();
  syncFrameAnnotatorControls();
  return true;
}

export function closeFrameAnnotator({ skipPendingFlush = false } = {}) {
  const s = frameAnnSession;
  if (!s) {
    if (ui.frameAnnotating) ui.frameAnnotating = false;
    return false;
  }
  frameAnnSession = null;
  ui.frameAnnotating = false;
  try { s.resizeObserver?.disconnect?.(); } catch {}
  try { s.overlayEl?.remove?.(); } catch {}
  const target = s.returnFocus;
  if (target && document.contains(target)) {
    target.focus?.({ preventScroll: true });
  }
  if (!skipPendingFlush && ui.pendingState && !ui.recording && !isRecBusy()) {
    const next = ui.pendingState;
    ui.pendingState = null;
    if (!next.revision || next.revision !== runtime.lastAppliedRevision) {
      applyState(next, { force: true });
    }
  }
  return true;
}

export async function saveFrameAnnotator() {
  const s = frameAnnSession;
  if (!s || s.saving) return;
  const proj = currentProject();
  if (!proj || proj.id !== s.projectId) {
    closeFrameAnnotator();
    return;
  }
  s.saving = true;
  const saveBtn = s.overlayEl?.querySelector("#btnFaSave");
  const saveOrig = saveBtn ? saveBtn.innerHTML : "";
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = tr("saving");
  }
  syncFrameAnnotatorControls();

  try {
    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = s.capW;
    exportCanvas.height = s.capH;
    const ectx = exportCanvas.getContext("2d");
    ectx.drawImage(s.frameCanvas, 0, 0, s.capW, s.capH);
    for (const stroke of s.strokes) drawStroke(ectx, stroke, { x: 0, y: 0, w: s.capW, h: s.capH });
    drawFrameTimestampPill(ectx, s.capW, s.capH, fmtSec(s.timeSec));

    let frameDataUrl = exportCanvas.toDataURL("image/png");
    const commaIdx = frameDataUrl.indexOf(",");
    const approxBytes = commaIdx >= 0 ? Math.floor((frameDataUrl.length - commaIdx - 1) * 0.75) : frameDataUrl.length;
    if (approxBytes > 3.2 * 1024 * 1024) {
      frameDataUrl = exportCanvas.toDataURL("image/jpeg", 0.86);
    }

    const r4 = (n) => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
    const frameStrokes = s.strokes.map((st) => {
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const p of st.points) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return {
        tool: st.tool,
        pointsCount: st.points.length,
        bbox: {
          x: r4(minX),
          y: r4(minY),
          w: r4(Math.max(0, maxX - minX)),
          h: r4(Math.max(0, maxY - minY)),
        },
      };
    });

    const captionInput = s.overlayEl?.querySelector("#faCaptionInput");
    const captionVal = String(captionInput?.value || "").trim();
    const noteTa = document.getElementById("reelNoteInput");
    const usedNoteTa = !captionVal && Boolean(noteTa && !reelLiveNote.created && noteTa.value.trim());
    const text = captionVal || (usedNoteTa ? noteTa.value.trim() : "");

    const res = await send(projPath(proj, "/annotations"), "POST", {
      targetType: "reel",
      targetId: s.reelId,
      timeSec: s.timeSec,
      text,
      frameDataUrl,
      frameStrokes,
    });

    if (usedNoteTa && noteTa) {
      noteTa.value = "";
      const reelDraftKey = `reel:${proj.id}::${s.reelId}`;
      registerDraftBaseline(reelDraftKey, "");
      clearDraft(reelDraftKey);
    }
    if (res?.annotation?.id) {
      pushAnnotationUndo("reels", proj.id, { kind: "create", annId: res.annotation.id });
    }
    const savedTime = s.timeSec;
    closeFrameAnnotator({ skipPendingFlush: true });
    ui.reelTab = "notes";
    ui.reelPanelOpen = true;
    toast(tr("annotatedFrameSaved", { value: fmtSec(savedTime) }));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  } catch (err) {
    if (frameAnnSession === s) {
      s.saving = false;
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.innerHTML = saveOrig;
      }
      syncFrameAnnotatorControls();
    }
    toast(err?.message || tr("couldNotSaveAnnotatedFrame"));
  }
}

export async function openReelFrameAnnotator() {
  const proj = currentProject();
  const active = (proj?.reels || []).find((r) => r.id === ui.reelId);
  const v = document.getElementById("reelPlayer");
  const wrap = document.getElementById("reelPlayerWrap");
  if (!proj || !active || !v || !wrap) {
    toast(tr("noVideoLoadedToAnnotate"));
    return;
  }
  if (frameAnnSession) {
    frameAnnSession.overlayEl?.querySelector("#faCaptionInput")?.focus?.({ preventScroll: true });
    return;
  }
  const returnFocus = document.activeElement;
  if (!v.paused) v.pause();
  const prevV = document.getElementById("reelPrevPlayer");
  if (prevV && !prevV.paused) prevV.pause();

  const ready = await waitVideoFrameReady(v, 1500);
  if (!ready || !v.videoWidth || !v.videoHeight) {
    toast(tr("frameLoadingHint"));
    return;
  }

  const srcW = v.videoWidth;
  const srcH = v.videoHeight;
  const maxEdge = 1600;
  const scale = Math.max(srcW, srcH) > maxEdge ? maxEdge / Math.max(srcW, srcH) : 1;
  const capW = Math.max(1, Math.round(srcW * scale));
  const capH = Math.max(1, Math.round(srcH * scale));

  const frameCanvas = document.createElement("canvas");
  frameCanvas.width = capW;
  frameCanvas.height = capH;
  const fctx = frameCanvas.getContext("2d");
  if (!fctx) {
    toast(tr("canvasUnavailableInThisBrowser"));
    return;
  }
  try {
    fctx.drawImage(v, 0, 0, capW, capH);
  } catch (err) {
    toast(tr("couldNotCaptureFrame", { value: err?.message || tr("error") }));
    return;
  }

  const timeSec = Math.round(Number(v.currentTime || 0) * 100) / 100;
  const timeLabel = fmtSec(timeSec);

  const overlay = document.createElement("div");
  overlay.className = "frame-annotator";
  overlay.id = "reelFrameAnnotator";
  overlay.setAttribute("role", "region");
  overlay.setAttribute("aria-label", tr("annotateFrameAt", { timeLabel }));
  overlay.innerHTML = `
    <canvas class="fa-canvas" aria-label="${tr("drawingSurfaceOverTheFrame")}"></canvas>
    <div class="fa-bar-top" role="toolbar" aria-label="${tr("drawingToolsOnTheFrame")}">
      <div class="fa-tool-seg" role="radiogroup" aria-label="${tr("tool")}">
        <button type="button" class="fa-tool-btn on" role="radio" aria-checked="true" data-fa-tool="arrow" title="${tr("arrow")}" aria-label="${tr("arrow")}">${ic("arrowUpRight")}<span>${tr("arrow")}</span></button>
        <button type="button" class="fa-tool-btn" role="radio" aria-checked="false" data-fa-tool="pen" title="${tr("pen")}" aria-label="${tr("pen")}">${ic("pencil")}<span>${tr("pen")}</span></button>
        <button type="button" class="fa-tool-btn" role="radio" aria-checked="false" data-fa-tool="rect" title="${tr("box")}" aria-label="${tr("box")}">${ic("rect")}<span>${tr("box")}</span></button>
      </div>
      <span class="fa-sep" aria-hidden="true"></span>
      <button type="button" id="btnFaUndo" class="fa-tool-btn" disabled title="${tr("undoLastStrokeZ")}" aria-label="${tr("undoStroke")}">${ic("undo")}<span>${tr("undo")}</span></button>
      <button type="button" id="btnFaClear" class="fa-tool-btn" disabled title="${tr("clearStrokes")}" aria-label="${tr("clearStrokes")}">${ic("trash")}<span>${tr("clearStrokesLabel")}</span></button>
      <span class="fa-time mono" aria-label="${tr("capturedTime")}">@${esc(timeLabel)}</span>
    </div>
    <div class="fa-bar-bottom">
      <input type="text" id="faCaptionInput" class="fa-caption" placeholder="${tr("optionalNoteOrJustSaveTheImage")}" autocomplete="off" aria-label="${tr("optionalNoteForTheFrame")}">
      <div class="fa-actions">
        <button type="button" id="btnFaCancel" class="btn fa-cancel" title="${tr("cancelEsc")}">${tr("cancel")}</button>
        <button type="button" id="btnFaSave" class="btn primary fa-save" title="${tr("saveAnnotatedImage")}">${ic("check")}<span>${tr("saveImage")}</span><kbd>⌘↵</kbd></button>
      </div>
    </div>
  `;

  wrap.appendChild(overlay);
  const canvas = overlay.querySelector(".fa-canvas");

  const session = {
    projectId: proj.id,
    reelId: active.id,
    timeSec,
    capW,
    capH,
    frameCanvas,
    overlayEl: overlay,
    canvas,
    tool: "arrow",
    strokes: [],
    activeStroke: null,
    pointerId: null,
    box: { ox: 0, oy: 0, rw: 1, rh: 1 },
    saving: false,
    returnFocus,
    resizeObserver: null,
  };
  frameAnnSession = session;
  ui.frameAnnotating = true;

  const toNorm = (clientX, clientY) => {
    const r = canvas.getBoundingClientRect();
    const b = session.box;
    const x = (clientX - r.left - b.x) / Math.max(1, b.w);
    const y = (clientY - r.top - b.y) / Math.max(1, b.h);
    return {
      x: Math.max(0, Math.min(1, x)),
      y: Math.max(0, Math.min(1, y)),
    };
  };

  canvas.addEventListener("pointerdown", (ev) => {
    if (session.saving) return;
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    ev.preventDefault();
    ev.stopPropagation();
    const pt = toNorm(ev.clientX, ev.clientY);
    session.pointerId = ev.pointerId;
    session.activeStroke = { tool: session.tool, points: [pt] };
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
    redrawFrameAnnotator();
  });

  canvas.addEventListener("pointermove", (ev) => {
    if (!session.activeStroke || session.pointerId !== ev.pointerId) return;
    ev.preventDefault();
    const pt = toNorm(ev.clientX, ev.clientY);
    const pts = session.activeStroke.points;
    if (session.activeStroke.tool === "pen") {
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.0025) {
        pts.push(pt);
      }
    } else {
      if (pts.length === 1) pts.push(pt);
      else pts[1] = pt;
    }
    redrawFrameAnnotator();
  });

  const finishStroke = (ev) => {
    if (!session.activeStroke || session.pointerId !== ev.pointerId) return;
    const st = session.activeStroke;
    session.activeStroke = null;
    session.pointerId = null;
    try { if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId); } catch {}
    if (ev.type !== "pointercancel" && st.points.length >= 2) {
      const p0 = st.points[0];
      const p1 = st.points[st.points.length - 1];
      const dx = (p1.x - p0.x) * session.box.w;
      const dy = (p1.y - p0.y) * session.box.h;
      if (st.tool === "pen" || Math.hypot(dx, dy) >= 4) {
        session.strokes.push(st);
      }
    }
    redrawFrameAnnotator();
    syncFrameAnnotatorControls();
  };
  canvas.addEventListener("pointerup", finishStroke);
  canvas.addEventListener("pointercancel", finishStroke);

  overlay.querySelectorAll("[data-fa-tool]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      session.tool = btn.dataset.faTool || "arrow";
      syncFrameAnnotatorControls();
    });
  });
  overlay.querySelector("#btnFaUndo")?.addEventListener("click", (e) => {
    e.stopPropagation();
    undoFrameAnnotatorStroke();
  });
  overlay.querySelector("#btnFaClear")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (session.saving) return;
    session.strokes = [];
    redrawFrameAnnotator();
    syncFrameAnnotatorControls();
  });
  overlay.querySelector("#btnFaCancel")?.addEventListener("click", (e) => {
    e.stopPropagation();
    closeFrameAnnotator();
  });
  overlay.querySelector("#btnFaSave")?.addEventListener("click", (e) => {
    e.stopPropagation();
    saveFrameAnnotator();
  });
  overlay.querySelector("#faCaptionInput")?.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      saveFrameAnnotator();
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => redrawFrameAnnotator());
    ro.observe(overlay);
    session.resizeObserver = ro;
  }
  redrawFrameAnnotator();
  syncFrameAnnotatorControls();
}
