import { applyState, refreshState } from "../../core/runtime.mjs";
import { t as tr, tCount as trCount } from "../../core/i18n.mjs";
// Inline drawing: shapes go straight onto the paused video, with one floating bar under the player for
// tools, colors, an optional note and Save. The notes panel stays wherever the reviewer left it.
// Saving stores the frame with its shapes burned in, plus the vector shapes for replay.
import {
  clearDraft, currentProject, esc, makeClientAnnId, projPath, registerDraftBaseline, send, toast, ui,
} from "../../core/context.mjs";
import { pushAnnotationUndo } from "../../ui/annotations.mjs";
import { ic } from "../../ui/icons.mjs";
import { containRect, drawStroke } from "../../ui/strokes.mjs";
import { waitVideoFrameReady } from "./compare.mjs";
import { drawFrameTimestampPill } from "./frame-annotator.mjs";
import {
  reelLiveNote, reelNoteTags, rememberReelAnnotationCache, resetReelLiveNoteState, setReelDrawer,
  settleReelNoteSaves, syncReelLiveTimeChip,
} from "./live-note.mjs";
import { DRAW_COLORS, DRAW_TOOLS, fmtTimecode, reelFps, reelReview } from "./review-state.mjs";

const MAX_POINTS = 96;
const TOOL_ICON = { arrow: "arrowUpRight", line: "line", rect: "rect", pen: "pencil" };
const TOOL_LABEL = { arrow: "arrow", line: "lineTool", rect: "box", pen: "pen" };
const COLOR_LABEL = ["colorMagenta", "colorYellow", "colorGreen", "colorOrange"];

let session = null; // { projectId, reelId, tool, color, strokes, redo, text, active, pointerId, canvas, box, observer, saving }

export const isReelDrawing = () => Boolean(session);
export const reelDrawShapeCount = () => session?.strokes.length || 0;

/** The draw bar sits under the player in place of the quick bar. Always rendered, shown only while drawing. */
export function drawBarHtml() {
  const s = session;
  const tool = s?.tool || "arrow";
  const color = s?.color || DRAW_COLORS[0];
  return `<div class="reel-drawbar" id="reelDrawBar" role="toolbar" aria-label="${tr("drawingToolsOnTheFrame")}" ${s ? "" : "hidden"}>
    <div class="rdb-group" role="radiogroup" aria-label="${tr("tool")}">
      ${DRAW_TOOLS.map((id) => `<button type="button" class="rdb-tool ${id === tool ? "on" : ""}" role="radio" aria-checked="${id === tool}" data-draw-tool="${id}" title="${tr(TOOL_LABEL[id])}" aria-label="${tr(TOOL_LABEL[id])}">${ic(TOOL_ICON[id])}</button>`).join("")}
    </div>
    <span class="rdb-sep" aria-hidden="true"></span>
    <div class="rdb-group rdb-swatches" role="radiogroup" aria-label="${tr("shapeColor")}">
      ${DRAW_COLORS.map((hex, i) => `<button type="button" class="rdb-swatch ${hex === color ? "on" : ""}" role="radio" aria-checked="${hex === color}" data-draw-color="${hex}" style="--sw:${hex}" title="${tr(COLOR_LABEL[i])}" aria-label="${tr(COLOR_LABEL[i])}"></button>`).join("")}
    </div>
    <span class="rdb-sep" aria-hidden="true"></span>
    <div class="rdb-group">
      <button type="button" class="rdb-tool" id="btnDrawUndo" title="${tr("undoLastStrokeZ")}" aria-label="${tr("undoStroke")}" disabled>${ic("undo")}</button>
      <button type="button" class="rdb-tool" id="btnDrawRedo" title="${tr("redoStroke")}" aria-label="${tr("redoStroke")}" disabled>${ic("redo")}</button>
      <button type="button" class="rdb-tool rdb-clear" id="btnDrawClear" title="${tr("clearStrokes")}" aria-label="${tr("clearStrokes")}" hidden>${ic("eraser")}</button>
      <span class="sr-only" id="reelDrawCount" aria-live="polite"></span>
    </div>
    <span class="rdb-sep rdb-sep-note" aria-hidden="true"></span>
    <div class="rdb-note">
      <input type="text" id="reelDrawNote" class="rdb-input" maxlength="2000" autocomplete="off" enterkeyhint="done" placeholder="${tr("drawNotePlaceholder")}" aria-label="${tr("drawNotePlaceholder")}" value="${esc(s?.text || "")}">
      <button type="button" class="btn primary rdb-save" id="btnDrawSave">${tr("saveDrawing")} <kbd>↵</kbd></button>
      <button type="button" class="rdb-tool" id="btnDrawCancel" title="${tr("closeDrawing")}" aria-label="${tr("closeDrawing")}">${ic("x")}</button>
    </div>
  </div>`;
}

function redraw() {
  const s = session;
  const canvas = s?.canvas;
  const video = document.getElementById("reelPlayer");
  if (!canvas || !canvas.isConnected) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width));
  const cssH = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const c2d = canvas.getContext("2d");
  if (!c2d) return;
  s.box = containRect(cssW, cssH, video?.videoWidth || cssW, video?.videoHeight || cssH) || { x: 0, y: 0, w: cssW, h: cssH };
  c2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  c2d.clearRect(0, 0, cssW, cssH);
  for (const stroke of s.active ? [...s.strokes, s.active] : s.strokes) drawStroke(c2d, stroke, s.box);
}

function syncControls() {
  const s = session;
  const on = Boolean(s);
  const bar = document.getElementById("reelDrawBar");
  const quick = document.getElementById("reelQuickBar");
  if (bar) bar.hidden = !on;
  if (quick) quick.hidden = on;
  const toggle = document.getElementById("btnReelDrawToggle");
  if (toggle) {
    toggle.classList.toggle("on", on);
    toggle.setAttribute("aria-pressed", String(on));
  }
  document.getElementById("reelComposer")?.classList.toggle("is-drawing", on);
  document.getElementById("reelPlayerWrap")?.classList.toggle("is-drawing", on);
  if (!s || !bar) return;
  bar.querySelectorAll("[data-draw-tool]").forEach((btn) => {
    const active = btn.dataset.drawTool === s.tool;
    btn.classList.toggle("on", active);
    btn.setAttribute("aria-checked", String(active));
  });
  bar.querySelectorAll("[data-draw-color]").forEach((btn) => {
    const active = btn.dataset.drawColor === s.color;
    btn.classList.toggle("on", active);
    btn.setAttribute("aria-checked", String(active));
  });
  const set = (id, disabled) => { const el = document.getElementById(id); if (el) el.disabled = disabled || s.saving; };
  set("btnDrawUndo", !s.strokes.length && !s.cleared);
  set("btnDrawRedo", !s.redo.length);
  set("btnDrawSave", false);
  const clear = document.getElementById("btnDrawClear");
  if (clear) clear.hidden = !s.strokes.length;
  const count = document.getElementById("reelDrawCount");
  if (count) count.textContent = s.strokes.length ? trCount("shapeCount", { count: s.strokes.length }) : "";
}

function attachCanvas() {
  const s = session;
  const wrap = document.getElementById("reelPlayerWrap");
  if (!s || !wrap) return;
  if (s.canvas) {
    // A re-render rebuilt the stage: move the same surface across, so a stroke in progress survives.
    if (s.canvas.parentNode !== wrap) wrap.appendChild(s.canvas);
    redraw();
    return;
  }
  const canvas = document.createElement("canvas");
  canvas.id = "reelDrawCanvas";
  canvas.className = "reel-draw-canvas";
  canvas.setAttribute("aria-label", tr("drawingSurfaceOverTheFrame"));
  wrap.appendChild(canvas);
  s.canvas = canvas;
  s.active = null;
  s.pointerId = null;

  const toNorm = (ev) => {
    const r = canvas.getBoundingClientRect();
    const b = s.box || { x: 0, y: 0, w: r.width, h: r.height };
    return {
      x: Math.max(0, Math.min(1, (ev.clientX - r.left - b.x) / Math.max(1, b.w))),
      y: Math.max(0, Math.min(1, (ev.clientY - r.top - b.y) / Math.max(1, b.h))),
    };
  };
  canvas.addEventListener("pointerdown", (ev) => {
    if (s.saving || (ev.button !== 0 && ev.pointerType === "mouse")) return;
    ev.preventDefault();
    ev.stopPropagation();
    s.pointerId = ev.pointerId;
    s.active = { tool: s.tool, color: s.color, points: [toNorm(ev)] };
    try { canvas.setPointerCapture(ev.pointerId); } catch {}
    redraw();
  });
  canvas.addEventListener("pointermove", (ev) => {
    if (!s.active || s.pointerId !== ev.pointerId) return;
    ev.preventDefault();
    const pt = toNorm(ev);
    const pts = s.active.points;
    if (s.active.tool === "pen") {
      const last = pts[pts.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.0025) pts.push(pt);
    } else {
      pts[1] = pt;
    }
    redraw();
  });
  const finish = (ev) => {
    if (!s.active || s.pointerId !== ev.pointerId) return;
    const stroke = s.active;
    s.active = null;
    s.pointerId = null;
    try { if (canvas.hasPointerCapture(ev.pointerId)) canvas.releasePointerCapture(ev.pointerId); } catch {}
    if (ev.type !== "pointercancel" && stroke.points.length >= 2) {
      const first = stroke.points[0];
      const last = stroke.points[stroke.points.length - 1];
      const moved = Math.hypot((last.x - first.x) * s.box.w, (last.y - first.y) * s.box.h);
      if (stroke.tool === "pen" || moved >= 4) {
        s.strokes.push(stroke);
        s.redo = [];
        s.cleared = null;
      }
    }
    redraw();
    syncControls();
  };
  canvas.addEventListener("pointerup", finish);
  canvas.addEventListener("pointercancel", finish);
  if (typeof ResizeObserver !== "undefined") {
    s.observer = new ResizeObserver(() => redraw());
    s.observer.observe(canvas);
  }
  redraw();
}

/** Re-attach the canvas and wire the draw bar after every render of the Videos view. */
export function mountReelDraw(proj) {
  if (session && (ui.mode !== "reels" || session.projectId !== proj?.id || session.reelId !== ui.reelId || !document.getElementById("reelPlayer"))) {
    closeReelDraw();
  }
  const bar = document.getElementById("reelDrawBar");
  bar?.querySelectorAll("[data-draw-tool]").forEach((btn) => {
    btn.onclick = () => { if (session) { session.tool = btn.dataset.drawTool; syncControls(); } };
  });
  bar?.querySelectorAll("[data-draw-color]").forEach((btn) => {
    btn.onclick = () => { if (session) { session.color = btn.dataset.drawColor; syncControls(); } };
  });
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = (ev) => { ev.stopPropagation(); fn(); }; };
  on("btnDrawUndo", undoReelDrawStroke);
  on("btnDrawRedo", redoReelDrawStroke);
  on("btnDrawClear", clearReelDraw);
  on("btnDrawSave", postReelDrawing);
  on("btnDrawCancel", closeReelDraw);
  on("btnReelDrawToggle", () => toggleReelDraw());
  on("btnReelQuickDraw", () => toggleReelDraw());
  const note = document.getElementById("reelDrawNote");
  if (note) {
    note.oninput = () => { if (session) session.text = note.value; };
    note.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        postReelDrawing();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeReelDraw();
      }
    };
    // A re-render mid-drawing (a state update) rebuilds the input: keep its caret where it was.
    if (session?.noteFocused) {
      note.focus({ preventScroll: true });
      note.setSelectionRange(note.value.length, note.value.length);
    }
    note.onfocus = () => { if (session) session.noteFocused = true; };
    note.onblur = () => { if (session && note.isConnected) session.noteFocused = false; };
  }
  if (session) attachCanvas();
  syncControls();
}

export function undoReelDrawStroke() {
  if (!session || session.saving) return false;
  if (!session.strokes.length && session.cleared) {
    // One Undo brings back everything Clear removed.
    session.strokes = session.cleared;
    session.cleared = null;
  } else if (session.strokes.length) {
    session.redo.push(session.strokes.pop());
  } else {
    return false;
  }
  redraw();
  syncControls();
  return true;
}

export function redoReelDrawStroke() {
  if (!session || session.saving || !session.redo.length) return false;
  session.strokes.push(session.redo.pop());
  redraw();
  syncControls();
  return true;
}

export function clearReelDraw() {
  if (!session || session.saving || !session.strokes.length) return false;
  session.redo = [];
  session.cleared = session.strokes;
  session.strokes = [];
  redraw();
  syncControls();
  return true;
}

export function closeReelDraw() {
  const s = session;
  if (!s) return false;
  session = null;
  ui.reelDrawing = false;
  s.observer?.disconnect?.();
  s.canvas?.remove?.();
  syncControls();
  syncReelLiveTimeChip();
  return true;
}

/** Turn inline drawing on or off. Starting it never opens the notes panel. */
export function toggleReelDraw(force) {
  const next = force === undefined ? !session : Boolean(force);
  if (!next) return closeReelDraw();
  if (session) return true;
  const proj = currentProject();
  const video = document.getElementById("reelPlayer");
  if (!proj || !ui.reelId || !video || !video.videoWidth) {
    toast(tr(video ? "frameLoadingHint" : "noVideoLoadedToAnnotate"));
    return false;
  }
  if (!video.paused) video.pause();
  const prev = document.getElementById("reelPrevPlayer");
  if (prev && !prev.paused) prev.pause();
  // Where the panel covers the stage (narrow screens), step it aside so the frame is reachable.
  if (ui.reelPanelOpen && window.matchMedia?.("(max-width: 900px)").matches) setReelDrawer(false);
  reelReview.shapesFor = "";
  reelReview.general = false;
  document.getElementById("reelShapesOverlay")?.remove();
  const typed = document.getElementById("reelNoteInput");
  session = {
    projectId: proj.id, reelId: ui.reelId, tool: "arrow", color: DRAW_COLORS[0], text: String(typed?.value || "").trim(),
    strokes: [], redo: [], cleared: null, active: null, pointerId: null, canvas: null, box: null, observer: null,
    saving: false, noteFocused: false,
  };
  ui.reelDrawing = true;
  if (typed && document.activeElement === typed) typed.blur();
  const note = document.getElementById("reelDrawNote");
  if (note) note.value = session.text;
  attachCanvas();
  syncControls();
  syncReelLiveTimeChip();
  return true;
}

function strokePayload(stroke) {
  const r4 = (n) => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
  const xs = stroke.points.map((p) => p.x);
  const ys = stroke.points.map((p) => p.y);
  const step = Math.max(1, (stroke.points.length - 1) / (MAX_POINTS - 1));
  const points = [];
  for (let i = 0; points.length < MAX_POINTS && Math.round(i) < stroke.points.length; i += step) points.push(stroke.points[Math.round(i)]);
  points[points.length - 1] = stroke.points[stroke.points.length - 1];
  return {
    tool: stroke.tool,
    color: stroke.color,
    pointsCount: stroke.points.length,
    bbox: { x: r4(Math.min(...xs)), y: r4(Math.min(...ys)), w: r4(Math.max(...xs) - Math.min(...xs)), h: r4(Math.max(...ys) - Math.min(...ys)) },
    points: points.map((p) => ({ x: r4(p.x), y: r4(p.y) })),
  };
}

/** Burn the shapes into the paused frame and return it as a data URL. */
function composeFrame(video, strokes, timecode) {
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(video.videoWidth * scale));
  out.height = Math.max(1, Math.round(video.videoHeight * scale));
  const c2d = out.getContext("2d");
  c2d.drawImage(video, 0, 0, out.width, out.height);
  for (const stroke of strokes) drawStroke(c2d, stroke, { x: 0, y: 0, w: out.width, h: out.height });
  drawFrameTimestampPill(c2d, out.width, out.height, timecode);
  const png = out.toDataURL("image/png");
  return png.length * 0.75 > 3.2 * 1024 * 1024 ? out.toDataURL("image/jpeg", 0.86) : png;
}

/**
 * Save from the draw bar: a timecoded note with the frame and its shapes, with or without words.
 * Words alone save as a plain timecoded note. Resolves true when something was saved.
 */
export async function postReelDrawing() {
  const s = session;
  const proj = currentProject();
  const video = document.getElementById("reelPlayer");
  if (!s || s.saving || !proj || proj.id !== s.projectId || !video) return false;
  const text = String(document.getElementById("reelDrawNote")?.value ?? s.text ?? "").trim();
  if (!s.strokes.length && !text) {
    toast(tr("drawNothingYet"));
    return false;
  }
  s.saving = true;
  syncControls();
  try {
    if (!(await waitVideoFrameReady(video, 1500)) || !video.videoWidth) throw new Error(tr("frameLoadingHint"));
    const reel = (proj.reels || []).find((r) => r.id === s.reelId) || null;
    const timeSec = Math.round(Number(video.currentTime || 0) * 100) / 100;
    const timecode = fmtTimecode(timeSec, reelFps(reel));
    const bound = Boolean(reelLiveNote.annId && reelLiveNote.reelId === s.reelId);
    const annId = bound ? reelLiveNote.annId : makeClientAnnId();
    const existed = bound && reelLiveNote.created;
    if (bound) await settleReelNoteSaves(annId);
    const res = await send(projPath(proj, "/annotations"), "POST", {
      id: annId, targetType: "reel", targetId: s.reelId, timeSec, text, ...reelNoteTags(reel),
      ...(s.strokes.length ? { frameDataUrl: composeFrame(video, s.strokes, timecode), frameStrokes: s.strokes.map(strokePayload) } : {}),
    });
    const saved = res?.annotation;
    if (saved && !existed) pushAnnotationUndo("reels", proj.id, { kind: "create", annId: saved.id });
    if (saved) rememberReelAnnotationCache(saved.id, saved.text || "");
    resetReelLiveNoteState();
    const typed = document.getElementById("reelNoteInput");
    if (typed) {
      typed.value = "";
      typed.dataset.focusBaseline = "";
      typed.dataset.editedSinceFocus = "0";
    }
    const draftKey = `reel:${proj.id}::${s.reelId}`;
    registerDraftBaseline(draftKey, "");
    clearDraft(draftKey);
    closeReelDraw();
    reelReview.noteFilter = "open";
    toast(tr("drawingSaved", { timecode }));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
    return true;
  } catch (err) {
    if (session === s) {
      s.saving = false;
      syncControls();
    }
    toast(err?.message || tr("couldNotSaveAnnotatedFrame"));
    return false;
  }
}

/** Shape pill for a saved note card. */
export function shapesPillHtml(note) {
  const count = Array.isArray(note.frameStrokes) ? note.frameStrokes.length : 0;
  if (!count) return "";
  const on = reelReview.shapesFor === note.id;
  return `<button type="button" class="rn-shapes ${on ? "on" : ""}" data-shapes="${esc(note.id)}" aria-pressed="${on}" title="${tr("showShapesHint")}">${ic("pencil")}<span>${trCount("shapeCount", { count })}</span></button>`;
}
