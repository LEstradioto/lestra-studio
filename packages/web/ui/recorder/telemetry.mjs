import { clamp01, compactContextSnapshot, pushEvent, round3, session } from "./session.mjs";
// Recording telemetry: the event log, DOM descriptors for clicks, document pointer tracking,
// sandboxed-iframe and reel-video listeners, and context-change events.
import { fmtSec, ui } from "../../core/context.mjs";
import { captureAnnotatedKeyframe, resolveMediaRect } from "./compositor.mjs";
import { getActiveRecContext } from "./context.mjs";
import { positionRecLayer, spawnClickRipple, syncHudControls, updateHudLayout } from "./hud.mjs";

/* ───────── DOM / Selector Extraction (for Interactive HTML Preview & Texts) ───────── */
function buildDomDescriptor(el, doc) {
  if (!el || el.nodeType !== 1) return null;
  try {
    const tag = String(el.tagName || "").toLowerCase();
    let selector = tag;
    if (el.id) {
      selector = `#${el.id}`;
    } else {
      const cls = typeof el.className === "string"
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".")
        : "";
      if (cls) selector = `${tag}.${cls}`;
    }
    const text = String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 140);
    const ariaLabel = String(el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "").trim().slice(0, 100);
    const rect = el.getBoundingClientRect();
    const win = doc?.defaultView || window;
    const vw = Math.max(1, win.innerWidth || 1);
    const vh = Math.max(1, win.innerHeight || 1);
    const cs = win.getComputedStyle ? win.getComputedStyle(el) : null;
    return {
      selector,
      tag,
      text,
      ariaLabel,
      bbox: {
        x: round3(rect.left / vw),
        y: round3(rect.top / vh),
        w: round3(rect.width / vw),
        h: round3(rect.height / vh),
      },
      styles: cs
        ? {
            color: cs.color || "",
            backgroundColor: cs.backgroundColor || "",
            fontSize: cs.fontSize || "",
          }
        : undefined,
    };
  } catch {
    return null;
  }
}

/* ───────── Global Stage Click, PointerMove, Iframe & Video Telemetry Hooks ───────── */
const IGNORED_CHROME_SEL = ".rec-hud, .rec-draw-pop, .dock, .dock-stack, .tool-rail, .tools-trigger, #btnRecQuick, .drawer, .hdr, .modal, .pop, .sys-pop, .mob-proj-pop, .rev-pop, .rf-undo-bar, .va-pop, .interactive-fs-pill";

let downTrack = null;

export function onDocPointerDown(e) {
  if (!session || ui.rec.tool !== "interact") return;
  if (e.target?.closest?.(IGNORED_CHROME_SEL)) {
    downTrack = null;
    return;
  }
  downTrack = { x: e.clientX, y: e.clientY, t: performance.now(), target: e.target };
}

export function onDocPointerUp(e) {
  if (!session || ui.rec.tool !== "interact" || !downTrack) return;
  const dt = performance.now() - downTrack.t;
  const dist = Math.hypot(e.clientX - downTrack.x, e.clientY - downTrack.y);
  const startTarget = downTrack.target;
  downTrack = null;
  if (dt >= 350 || dist >= 8) return;
  if (e.target?.closest?.(IGNORED_CHROME_SEL)) return;

  const ctx = getActiveRecContext() || session.lastContextObj;
  const rect = resolveMediaRect(ctx);
  if (!rect) return;
  if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;

  const nx = clamp01((e.clientX - rect.left) / Math.max(1, rect.width));
  const ny = clamp01((e.clientY - rect.top) / Math.max(1, rect.height));
  session.clickSeq += 1;

  let label = ctx?.getClickLabel?.(nx, ny, startTarget) || "";
  if (!label) {
    if (ctx?.mode === "reels") {
      label = `@${fmtSec(ctx.videoTimeSec || 0)}`;
    } else if (ctx?.mode === "texts") {
      const sel = String(window.getSelection?.()?.toString?.() || "").trim();
      const raw = sel || String(startTarget?.closest?.(".doc-sent, .doc-block")?.innerText || startTarget?.innerText || "").replace(/\s+/g, " ").trim();
      label = raw ? `“${raw.slice(0, 56)}${raw.length > 56 ? "…" : ""}”` : `x ${Math.round(nx * 100)}% · y ${Math.round(ny * 100)}%`;
    } else {
      label = `x ${Math.round(nx * 100)}% · y ${Math.round(ny * 100)}%`;
    }
  }
  const dom = ctx?.mode === "texts" ? buildDomDescriptor(startTarget?.closest?.(".doc-sent, .doc-block") || startTarget, document) : null;
  spawnClickRipple(nx, ny, session.clickSeq, label, dom);
}

let lastMoveTrack = { t: 0, x: -1, y: -1 };

export function onDocPointerMove(e) {
  if (!session) return;
  const t = performance.now();
  if (t - lastMoveTrack.t < 260) return;
  const box = session.lastLayerBox;
  if (!box || box.width < 20 || box.height < 20) return;
  if (e.clientX < box.left || e.clientX > box.left + box.width || e.clientY < box.top || e.clientY > box.top + box.height) return;
  const nx = round3((e.clientX - box.left) / box.width);
  const ny = round3((e.clientY - box.top) / box.height);
  if (Math.hypot(nx - lastMoveTrack.x, ny - lastMoveTrack.y) < 0.08) return;
  lastMoveTrack = { t, x: nx, y: ny };
  pushEvent({ type: "pointermove", x: nx, y: ny });
}

export function attachIframeTelemetry(iframe) {
  if (!session || !iframe) return;
  if (session.boundIframe === iframe) return;
  detachIframeTelemetry();
  session.boundIframe = iframe;
  // Sandboxed previews run in an opaque origin: their DOM is unreachable by design, so skip in-frame
  // listeners instead of touching contentWindow/contentDocument and tripping a SecurityError.
  if (iframe.sandbox?.length && !iframe.sandbox.contains("allow-same-origin")) return;

  const wire = () => {
    if (!session || session.boundIframe !== iframe) return;
    try {
      const win = iframe.contentWindow;
      const doc = iframe.contentDocument;
      if (!win || !doc) return;
      let iDown = null;
      const onDown = (ev) => {
        if (!session || ui.rec.tool !== "interact") return;
        iDown = { x: ev.clientX, y: ev.clientY, t: performance.now(), target: ev.target };
      };
      const onUp = (ev) => {
        if (!session || ui.rec.tool !== "interact" || !iDown) return;
        const dt = performance.now() - iDown.t;
        const dist = Math.hypot(ev.clientX - iDown.x, ev.clientY - iDown.y);
        const tgt = iDown.target;
        iDown = null;
        if (dt >= 350 || dist >= 8) return;
        const fRect = iframe.getBoundingClientRect();
        const nx = clamp01(ev.clientX / Math.max(1, fRect.width));
        const ny = clamp01(ev.clientY / Math.max(1, fRect.height));
        session.clickSeq += 1;
        const dom = buildDomDescriptor(tgt, doc);
        const label = dom?.ariaLabel || dom?.text?.slice(0, 48) || dom?.selector || `x ${Math.round(nx * 100)}% · y ${Math.round(ny * 100)}%`;
        spawnClickRipple(nx, ny, session.clickSeq, label, dom);
      };
      const onErr = (ev) => {
        if (!session) return;
        const ctx = getActiveRecContext() || session.lastContextObj;
        pushEvent({
          type: "console_error",
          message: String(ev.message || "Error").slice(0, 240),
          source: String(ev.filename || "").slice(0, 120),
          ...compactContextSnapshot(ctx),
        });
      };
      const onRej = (ev) => {
        if (!session) return;
        const ctx = getActiveRecContext() || session.lastContextObj;
        pushEvent({
          type: "console_error",
          message: String(ev.reason?.message || ev.reason || "Unhandled rejection").slice(0, 240),
          source: "unhandledrejection",
          ...compactContextSnapshot(ctx),
        });
      };
      doc.addEventListener("pointerdown", onDown, true);
      doc.addEventListener("pointerup", onUp, true);
      win.addEventListener("error", onErr);
      win.addEventListener("unhandledrejection", onRej);
      session.iframeCleanup = () => {
        try {
          doc.removeEventListener("pointerdown", onDown, true);
          doc.removeEventListener("pointerup", onUp, true);
          win.removeEventListener("error", onErr);
          win.removeEventListener("unhandledrejection", onRej);
        } catch {}
      };
    } catch {
      // Cross-origin iframe: safely skip DOM listeners
    }
  };
  iframe.addEventListener("load", wire);
  session.iframeLoadCleanup = () => iframe.removeEventListener("load", wire);
  wire();
}

export function detachIframeTelemetry() {
  if (!session) return;
  try { session.iframeCleanup?.(); } catch {}
  try { session.iframeLoadCleanup?.(); } catch {}
  session.iframeCleanup = null;
  session.iframeLoadCleanup = null;
  session.boundIframe = null;
}

export function attachReelVideoTelemetry(videoEl) {
  if (!session) return;
  if (session.boundVideo === videoEl) return;
  detachReelVideoTelemetry();
  if (!videoEl) return;
  session.boundVideo = videoEl;

  const emitVideo = (type, { captureKf = false } = {}) => {
    if (!session) return;
    const ctx = getActiveRecContext() || session.lastContextObj;
    const videoTimeSec = Number.isFinite(videoEl.currentTime) ? Math.round(videoEl.currentTime * 20) / 20 : 0;
    const playbackRate = Number.isFinite(videoEl.playbackRate) && videoEl.playbackRate > 0 ? Math.round(videoEl.playbackRate * 100) / 100 : 1;
    pushEvent({
      type,
      ...compactContextSnapshot(ctx),
      videoTimeSec,
      videoPaused: Boolean(videoEl.paused),
      playbackRate,
    });
    if (captureKf) captureAnnotatedKeyframe(type);
  };
  const onPlay = () => emitVideo("video_play");
  const onPause = () => emitVideo("video_pause", { captureKf: true });
  const onSeeked = () => emitVideo("video_seek", { captureKf: true });
  videoEl.addEventListener("play", onPlay);
  videoEl.addEventListener("pause", onPause);
  videoEl.addEventListener("seeked", onSeeked);
  session.videoCleanup = () => {
    videoEl.removeEventListener("play", onPlay);
    videoEl.removeEventListener("pause", onPause);
    videoEl.removeEventListener("seeked", onSeeked);
  };
}

export function detachReelVideoTelemetry() {
  if (!session) return;
  try { session.videoCleanup?.(); } catch {}
  session.videoCleanup = null;
  session.boundVideo = null;
}

export function notifyRecContextChange() {
  if (!session || !ui.rec.active) return;
  const ctx = getActiveRecContext();
  if (!ctx) return;
  attachContextTelemetry(ctx);
  const snap = compactContextSnapshot(ctx);
  const sig = JSON.stringify(snap);
  if (sig !== session.lastContextSig) {
    session.lastContextSig = sig;
    pushEvent({ type: "context_change", ...snap });
    captureAnnotatedKeyframe("context_change");
    syncHudControls();
  }
  updateHudLayout();
  positionRecLayer();
}

export function attachContextTelemetry(ctx = getActiveRecContext()) {
  if (!session || !ctx) return;
  session.lastContextObj = ctx;
  if (ctx.iframeEl) attachIframeTelemetry(ctx.iframeEl);
  else detachIframeTelemetry();
  if (ctx.videoEl) attachReelVideoTelemetry(ctx.videoEl);
  else detachReelVideoTelemetry();
}
