import { session, compactContextSnapshot, nowMs, pushEvent, round3 } from "./session.mjs";
import { getLang, t as tr } from "../../core/i18n.mjs";
// Recording HUD and telestrator: the SVG drawing layer, click ripples, HUD controls and draw tools.
import { fmtSec, toast, ui } from "../../core/context.mjs";
import { ic } from "../icons.mjs";
import { strokeSvg } from "../strokes.mjs";
import {
  LASER_SOLID_MS, LASER_TOTAL_MS, RIPPLE_TOTAL_MS, captureAnnotatedKeyframe, resolveMediaRect,
} from "./compositor.mjs";
import { getActiveRecContext } from "./context.mjs";

const DRAW_TOOLS = ["pen", "rect", "arrow"];

export let hudEl = null;

let drawPopEl = null;

let layerEl = null;

export let svgEl = null;

export let rippleBoxEl = null;

let stageResizeObserver = null;

let hudResizeObserver = null;

/* ───────── Telestrator SVG Rendering & Pointer Handlers ───────── */
function ensureOverlayNodes() {
  if (!layerEl) {
    layerEl = document.createElement("div");
    layerEl.id = "recLayer";
    layerEl.className = "rec-layer";
    layerEl.innerHTML = `<svg class="rec-svg" id="recSvg" aria-hidden="true"></svg><div class="rec-ripples" id="recRipples" aria-hidden="true"></div>`;
    svgEl = layerEl.querySelector("#recSvg");
    rippleBoxEl = layerEl.querySelector("#recRipples");
    bindTelestratorDrawing(layerEl);
  }
  return layerEl;
}

export function positionRecLayer() {
  if (!session || !layerEl) return;
  const ctx = getActiveRecContext() || session.lastContextObj;
  const rect = resolveMediaRect(ctx);
  if (!rect) return;
  const stageEl = ctx?.stageEl || document.querySelector("#main .dz");
  if (stageEl && layerEl.parentElement !== stageEl) {
    stageEl.appendChild(layerEl);
  }
  const sRect = rect.stageRect;
  const relLeft = Math.round(rect.left - sRect.left);
  const relTop = Math.round(rect.top - sRect.top);
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));

  layerEl.style.left = `${relLeft}px`;
  layerEl.style.top = `${relTop}px`;
  layerEl.style.width = `${w}px`;
  layerEl.style.height = `${h}px`;
  if (svgEl) {
    svgEl.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svgEl.setAttribute("width", String(w));
    svgEl.setAttribute("height", String(h));
  }
  session.lastLayerBox = { left: rect.left, top: rect.top, width: w, height: h };
  renderSvgStrokes();
}

function renderSvgStrokes() {
  if (!svgEl || !session) return;
  const w = session.lastLayerBox?.width || svgEl.clientWidth || 1;
  const h = session.lastLayerBox?.height || svgEl.clientHeight || 1;
  const list = [...session.strokes];
  if (session.activeStroke) list.push(session.activeStroke);
  svgEl.innerHTML = list.map((s) => strokeSvg(s, w, h, { className: `rec-stroke${s.fading ? " fading" : ""}`, id: s.id })).join("");
}

function bindTelestratorDrawing(el) {
  let activePointerId = null;

  const toNorm = (clientX, clientY) => {
    const box = el.getBoundingClientRect();
    return {
      x: round3((clientX - box.left) / Math.max(1, box.width)),
      y: round3((clientY - box.top) / Math.max(1, box.height)),
    };
  };

  el.addEventListener("pointerdown", (e) => {
    if (!session || ui.rec.tool === "interact" || e.button > 0) return;
    e.preventDefault();
    e.stopPropagation();
    activePointerId = e.pointerId;
    try { el.setPointerCapture(e.pointerId); } catch {}
    const pt = toNorm(e.clientX, e.clientY);
    session.strokeCounter += 1;
    session.activeStroke = {
      id: `st-${session.strokeCounter}`,
      tool: ui.rec.tool,
      pinned: Boolean(ui.rec.pinned),
      points: [pt, pt],
      startedAt: performance.now(),
      endedAt: 0,
      fading: false,
    };
    renderSvgStrokes();
  });

  el.addEventListener("pointermove", (e) => {
    if (!session || !session.activeStroke || e.pointerId !== activePointerId) return;
    e.preventDefault();
    const pt = toNorm(e.clientX, e.clientY);
    const pts = session.activeStroke.points;
    if (session.activeStroke.tool === "pen") {
      const last = pts[pts.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 0.004) {
        pts.push(pt);
        if (pts.length > 120) pts.splice(1, 1);
      }
    } else {
      pts[1] = pt;
    }
    renderSvgStrokes();
  });

  const finishStroke = (e) => {
    if (!session || !session.activeStroke || e.pointerId !== activePointerId) return;
    activePointerId = null;
    try { el.releasePointerCapture(e.pointerId); } catch {}
    const st = session.activeStroke;
    session.activeStroke = null;
    st.endedAt = performance.now();

    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const p of st.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const bbox = { x: round3(minX), y: round3(minY), w: round3(maxX - minX), h: round3(maxY - minY) };
    if (bbox.w < 0.004 && bbox.h < 0.004) {
      renderSvgStrokes();
      return;
    }

    session.strokes.push(st);
    renderSvgStrokes();
    syncHudControls();

    const ctx = getActiveRecContext() || session.lastContextObj;
    const snap = compactContextSnapshot(ctx);
    const sampledPoints = st.points.length > 32
      ? st.points.filter((_, i) => i === 0 || i === st.points.length - 1 || i % Math.ceil(st.points.length / 32) === 0)
      : st.points;
    pushEvent({
      type: "draw",
      tool: st.tool,
      pinned: st.pinned,
      bbox,
      points: sampledPoints,
      ...snap,
    });
    captureAnnotatedKeyframe("draw");

    if (!st.pinned) {
      st.fadeTimer = setTimeout(() => {
        if (!session) return;
        st.fading = true;
        const g = svgEl?.querySelector(`[data-stroke-id="${st.id}"]`);
        if (g) g.classList.add("fading");
      }, LASER_SOLID_MS);
      st.removeTimer = setTimeout(() => {
        if (!session) return;
        session.strokes = session.strokes.filter((x) => x.id !== st.id);
        renderSvgStrokes();
      }, LASER_TOTAL_MS);
    }
  };

  el.addEventListener("pointerup", finishStroke);
  el.addEventListener("pointercancel", finishStroke);
}

export function spawnClickRipple(nx, ny, seq, label, dom = null) {
  if (!session) return;
  const nowPerf = performance.now();
  const ripple = { seq, x: round3(nx), y: round3(ny), createdAt: nowPerf };
  session.ripples.push(ripple);

  if (rippleBoxEl) {
    const node = document.createElement("div");
    node.className = "rec-ripple-pt";
    node.style.left = `${(ripple.x * 100).toFixed(2)}%`;
    node.style.top = `${(ripple.y * 100).toFixed(2)}%`;
    node.innerHTML = `<span class="rec-ripple-ring"></span><span class="rec-ripple-badge">${seq}</span>`;
    rippleBoxEl.appendChild(node);
    setTimeout(() => node.classList.add("fading"), 2200);
    setTimeout(() => {
      node.remove();
      if (session) session.ripples = session.ripples.filter((r) => r !== ripple);
    }, RIPPLE_TOTAL_MS);
  }

  const ctx = getActiveRecContext() || session.lastContextObj;
  const snap = compactContextSnapshot(ctx);
  pushEvent({
    type: "click",
    seq,
    x: ripple.x,
    y: ripple.y,
    label: String(label || "").slice(0, 120),
    ...snap,
    ...(dom ? { dom } : {}),
  });
  captureAnnotatedKeyframe("click", seq);
}

/* ───────── Persistent Recording HUD (#recHud) ───────── */
function ensureHudNodes() {
  if (hudEl && hudEl.lang !== getLang()) {
    hudEl.remove();
    drawPopEl?.remove();
    hudEl = drawPopEl = null;
  }
  if (!hudEl) {
    hudEl = document.createElement("div");
    hudEl.id = "recHud";
    hudEl.lang = getLang();
    hudEl.className = "rec-hud";
    hudEl.setAttribute("role", "toolbar");
    hudEl.setAttribute("aria-label", tr("reviewRecording"));
    hudEl.innerHTML = `
      <span class="rec-hud-status">
        <span class="va-rec-dot" aria-hidden="true"></span>
        <span class="rec-timer mono" id="recTimer">00:00</span>
        <span class="rec-ctx-tag" id="recCtxTag" hidden></span>
        <span class="rec-audio-tag" id="recAudioTag" hidden>${tr("audio")}</span>
      </span>
      <span class="rec-hud-sep" aria-hidden="true"></span>
      <div class="rec-tools-full" role="radiogroup" aria-label="${tr("drawingTools")}">
        <button type="button" class="rh-btn" role="radio" data-rec-tool="interact" aria-checked="true" data-tip="${tr("interact")}" data-kbd="T" aria-label="${tr("interact")}">${ic("cursor")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="pen" aria-checked="false" data-tip="${tr("pen")}" data-kbd="T" aria-label="${tr("pen")}">${ic("pencil")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="rect" aria-checked="false" data-tip="${tr("box")}" data-kbd="⇧T" aria-label="${tr("box")}">${ic("rect")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="arrow" aria-checked="false" data-tip="${tr("arrow")}" data-kbd="⇧T" aria-label="${tr("arrow")}">${ic("arrowUpRight")}</button>
      </div>
      <button type="button" class="rh-btn rec-tools-compact-btn" id="btnRecToolsCompact" aria-haspopup="true" aria-expanded="false" aria-label="${tr("drawingTools")}" title="${tr("drawingToolsTT")}">
        <span id="recCompactToolIc">${ic("pencil")}</span><span class="rh-chev" aria-hidden="true">▾</span>
      </button>
      <span class="rec-hud-sep rec-full-only" aria-hidden="true"></span>
      <div class="rec-pin-full">
        <button type="button" class="rh-btn" id="btnRecLaserPin" aria-pressed="false" data-tip="${tr("laserPinHint")}" aria-label="${tr("toggleLaserOrPinnedStroke")}">${ic("laser")}</button>
        <button type="button" class="rh-btn" id="btnRecClear" disabled data-tip="${tr("clearPinnedStrokes")}" aria-label="${tr("clearPinnedStrokes")}">${ic("eraser")}</button>
      </div>
      <span class="rec-hud-sep" aria-hidden="true"></span>
      <button type="button" class="rh-btn" id="btnRecMark" data-tip="${tr("markMoment")}" data-kbd="M" aria-label="${tr("markMoment")}">${ic("flag")}</button>
      <button type="button" class="rh-btn rec-mic-btn" id="btnRecMic" aria-pressed="false" data-tip="${tr("microphoneOnClickToMute")}" aria-label="${tr("toggleMicrophone")}">${ic("mic")}</button>
      <span class="rec-hud-sep" aria-hidden="true"></span>
      <button type="button" class="rh-stop-btn" id="btnRecStop" data-tip="${tr("stopAndSave")}" data-kbd="⇧R" aria-label="${tr("stopRecording")}">${ic("stop")}<span class="rh-stop-lbl">${tr("stop")}</span></button>
    `;

    drawPopEl = document.createElement("div");
    drawPopEl.id = "recDrawPop";
    drawPopEl.className = "rec-draw-pop";
    drawPopEl.setAttribute("role", "toolbar");
    drawPopEl.setAttribute("aria-label", tr("drawingTools"));
    drawPopEl.innerHTML = `
      <div class="rec-pop-row" role="radiogroup" aria-label="${tr("tool")}">
        <button type="button" class="rh-btn" role="radio" data-rec-tool="interact" aria-checked="true" title="${tr("interactT")}" aria-label="${tr("interact")}">${ic("cursor")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="pen" aria-checked="false" title="${tr("penT")}" aria-label="${tr("pen")}">${ic("pencil")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="rect" aria-checked="false" title="${tr("boxT")}" aria-label="${tr("box")}">${ic("rect")}</button>
        <button type="button" class="rh-btn" role="radio" data-rec-tool="arrow" aria-checked="false" title="${tr("arrowT")}" aria-label="${tr("arrow")}">${ic("arrowUpRight")}</button>
      </div>
      <span class="rec-hud-sep" aria-hidden="true"></span>
      <button type="button" class="rh-btn" data-rec-pin-btn="1" aria-pressed="false" title="${tr("laserPinStrokes")}" aria-label="${tr("laserPinStrokes")}">${ic("laser")}</button>
      <button type="button" class="rh-btn" data-rec-clear-btn="1" disabled title="${tr("clearPinnedStrokes")}" aria-label="${tr("clearPinnedStrokes")}">${ic("eraser")}</button>
    `;

    const bindToolButtons = (root) => {
      root.querySelectorAll("[data-rec-tool]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          setRecTool(btn.dataset.recTool);
          if (ui.rec.compactToolsOpen) {
            ui.rec.compactToolsOpen = false;
            syncHudControls();
          }
        });
      });
    };
    bindToolButtons(hudEl);
    bindToolButtons(drawPopEl);

    hudEl.querySelector("#btnRecToolsCompact")?.addEventListener("click", (e) => {
      e.stopPropagation();
      ui.rec.compactToolsOpen = !ui.rec.compactToolsOpen;
      syncHudControls();
    });
    hudEl.querySelector("#btnRecLaserPin")?.addEventListener("click", (e) => { e.stopPropagation(); toggleRecPinned(); });
    drawPopEl.querySelector("[data-rec-pin-btn]")?.addEventListener("click", (e) => { e.stopPropagation(); toggleRecPinned(); });
    hudEl.querySelector("#btnRecClear")?.addEventListener("click", (e) => { e.stopPropagation(); clearRecPinnedStrokes(); });
    drawPopEl.querySelector("[data-rec-clear-btn]")?.addEventListener("click", (e) => { e.stopPropagation(); clearRecPinnedStrokes(); });
    hudEl.querySelector("#btnRecMark")?.addEventListener("click", (e) => { e.stopPropagation(); markRecMoment(); });
    hudEl.querySelector("#btnRecMic")?.addEventListener("click", (e) => { e.stopPropagation(); toggleRecMute(); });
    hudEl.querySelector("#btnRecStop")?.addEventListener("click", (e) => { e.stopPropagation(); session?.stop(); });
  }
  return { hudEl, drawPopEl };
}

export function updateHudLayout() {
  if (!session || !hudEl) return;
  const dz = document.querySelector("#main .dz");
  const isFs = Boolean(ui.interactiveFullscreen && ui.mode === "design");
  hudEl.classList.toggle("is-fs", isFs);
  if (drawPopEl) drawPopEl.classList.toggle("is-fs", isFs);

  let avail = window.innerWidth;
  if (dz && !isFs) {
    const dwStr = getComputedStyle(dz).getPropertyValue("--dw").trim();
    const dw = parseFloat(dwStr) || 0;
    avail = Math.max(0, dz.clientWidth - dw);
  }
  const compact = avail < 640;
  hudEl.classList.toggle("compact", compact);
  if (dz) {
    dz.classList.toggle("rec-compact", compact);
    const w = Math.ceil(hudEl.offsetWidth || (compact ? 210 : 410));
    dz.style.setProperty("--rec-w", `${w}px`);
  }
  if (!compact && ui.rec.compactToolsOpen) {
    ui.rec.compactToolsOpen = false;
    drawPopEl?.classList.remove("open");
  }
}

export function syncHudControls() {
  if (!hudEl) return;
  const tool = ui.rec.tool;
  const isDrawing = tool !== "interact";
  const hasPinned = Boolean(session?.strokes?.some((s) => s.pinned));

  for (const root of [hudEl, drawPopEl].filter(Boolean)) {
    root.querySelectorAll("[data-rec-tool]").forEach((btn) => {
      const on = btn.dataset.recTool === tool;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-checked", String(on));
    });
  }

  const compactBtn = hudEl.querySelector("#btnRecToolsCompact");
  const compactIc = hudEl.querySelector("#recCompactToolIc");
  if (compactBtn) {
    compactBtn.classList.toggle("on", isDrawing || ui.rec.compactToolsOpen);
    compactBtn.setAttribute("aria-expanded", String(Boolean(ui.rec.compactToolsOpen)));
  }
  if (compactIc) {
    const iconMap = { interact: "cursor", pen: "pencil", rect: "rect", arrow: "arrowUpRight" };
    compactIc.innerHTML = ic(iconMap[tool] || "pencil");
  }
  if (drawPopEl) drawPopEl.classList.toggle("open", Boolean(ui.rec.compactToolsOpen));

  const pinBtns = [hudEl.querySelector("#btnRecLaserPin"), drawPopEl?.querySelector("[data-rec-pin-btn]")].filter(Boolean);
  for (const b of pinBtns) {
    b.classList.toggle("on", Boolean(ui.rec.pinned));
    b.setAttribute("aria-pressed", String(Boolean(ui.rec.pinned)));
    b.innerHTML = ic(ui.rec.pinned ? "pin" : "laser");
    b.dataset.tip = ui.rec.pinned ? tr("pinnedStrokesClickFor3SLaser") : tr("label3SLaserClickToPinStrokes");
  }

  const clearBtns = [hudEl.querySelector("#btnRecClear"), drawPopEl?.querySelector("[data-rec-clear-btn]")].filter(Boolean);
  for (const b of clearBtns) b.disabled = !hasPinned;

  const micBtn = hudEl.querySelector("#btnRecMic");
  if (micBtn) {
    const off = Boolean(ui.rec.muted || ui.rec.noMic);
    micBtn.classList.toggle("muted-mic", off);
    micBtn.classList.toggle("silent", !off && Boolean(ui.rec.micSilent));
    micBtn.setAttribute("aria-pressed", String(off));
    micBtn.innerHTML = ic(off ? "micOff" : "mic");
    micBtn.dataset.tip = ui.rec.noMic
      ? tr("noMicrophone")
      : ui.rec.muted
        ? tr("microphoneMutedClickToUnmute")
        : ui.rec.micSilent
          ? tr("noMicrophoneSignal")
          : tr("microphoneOnClickToMute");
  }

  const ctxTag = hudEl.querySelector("#recCtxTag");
  if (ctxTag && session) {
    const live = session.lastContextObj;
    const crossedProject = Boolean(live?.projectId && live.projectId !== session.projectId);
    const crossedMode = Boolean(live?.mode && live.mode !== session.mode);
    const isGlobalStart = session.mode === "hq" || session.targetType === "project";
    if (crossedProject || crossedMode || isGlobalStart) {
      const modeLbl = { design: "Design", reels: tr("videos"), texts: tr("copy"), guide: tr("guide"), hq: "HQ" }[live?.mode || ui.mode] || "";
      const projLbl = live?.projectName || live?.projectId || "";
      ctxTag.textContent = [projLbl, modeLbl].filter(Boolean).join(" · ");
      ctxTag.hidden = !ctxTag.textContent;
    } else {
      ctxTag.hidden = true;
    }
  }
  const audioTag = hudEl.querySelector("#recAudioTag");
  if (audioTag) audioTag.hidden = Boolean(ui.rec.hasVideo || !ui.rec.hasAudio);

  if (layerEl) {
    layerEl.classList.toggle("drawing", isDrawing);
  }
  const dz = document.querySelector("#main .dz");
  if (dz) {
    dz.classList.toggle("is-rec", Boolean(ui.rec.active));
    dz.classList.toggle("is-rec-drawing", Boolean(ui.rec.active && isDrawing));
  }
  const insp = document.getElementById("designInspector");
  if (insp) {
    if (ui.rec.active) insp.setAttribute("data-recording", "true");
    else insp.removeAttribute("data-recording");
  }
  const btnRec = document.getElementById("btnRec");
  if (btnRec) {
    const active = Boolean(ui.rec.active);
    const lbl = active ? tr("stopRecording") : tr("recordReview");
    btnRec.classList.toggle("on", active);
    btnRec.setAttribute("aria-pressed", String(active));
    btnRec.setAttribute("aria-label", lbl);
    btnRec.dataset.tip = lbl;
    const icEl = btnRec.querySelector(".tr-ic");
    if (icEl) icEl.innerHTML = active ? '<span class="va-rec-dot" aria-hidden="true"></span>' : ic("rec");
    const lblEl = btnRec.querySelector(".tr-lbl");
    if (lblEl) lblEl.textContent = lbl;
    btnRec.closest(".tr-rec-wrap")?.classList.toggle("is-rec", active);
  }
  const btnQuick = document.getElementById("btnRecQuick");
  if (btnQuick) {
    const active = Boolean(ui.rec.active);
    const lbl = active ? tr("stopRecording") : tr("recordReview");
    btnQuick.classList.toggle("on", active);
    btnQuick.setAttribute("aria-pressed", String(active));
    btnQuick.setAttribute("aria-label", lbl);
    btnQuick.innerHTML = active ? '<span class="va-rec-dot" aria-hidden="true"></span>' : ic("rec");
  }
  updateHudLayout();
}

export function reattachRecorderUi() {
  const dz = document.querySelector("#main .dz");
  const isFs = Boolean(ui.interactiveFullscreen && ui.mode === "design");
  if (!ui.rec.active || !session) {
    hudEl?.remove();
    drawPopEl?.remove();
    layerEl?.remove();
    stageResizeObserver?.disconnect();
    hudResizeObserver?.disconnect();
    document.querySelectorAll(".dz.is-rec, .dz.is-rec-drawing, .dz.rec-compact").forEach((el) => {
      el.classList.remove("is-rec", "is-rec-drawing", "rec-compact");
      el.style.removeProperty("--rec-w");
    });
    document.getElementById("designInspector")?.removeAttribute("data-recording");
    document.body.classList.remove("is-rec-active");
    return;
  }

  document.body.classList.add("is-rec-active");
  document.getElementById("designInspector")?.setAttribute("data-recording", "true");
  ensureHudNodes();
  ensureOverlayNodes();

  const hudHost = isFs || !dz ? document.body : dz;
  if (hudHost && hudEl.parentElement !== hudHost) hudHost.appendChild(hudEl);
  if (hudHost && drawPopEl.parentElement !== hudHost) hudHost.appendChild(drawPopEl);
  hudEl.classList.toggle("is-global", Boolean(!dz && !isFs));
  if (dz && layerEl.parentElement !== dz) dz.appendChild(layerEl);
  else if (!dz && layerEl.parentElement) layerEl.remove();

  stageResizeObserver?.disconnect();
  if (dz && typeof ResizeObserver !== "undefined") {
    stageResizeObserver = new ResizeObserver(() => {
      updateHudLayout();
      positionRecLayer();
    });
    stageResizeObserver.observe(dz);
  }
  hudResizeObserver?.disconnect();
  if (hudEl && typeof ResizeObserver !== "undefined") {
    hudResizeObserver = new ResizeObserver(() => updateHudLayout());
    hudResizeObserver.observe(hudEl);
  }

  syncHudControls();
  requestAnimationFrame(() => {
    updateHudLayout();
    positionRecLayer();
  });
}

/* ───────── Public Recording Controls ───────── */
export function setRecTool(tool) {
  if (!["interact", "pen", "rect", "arrow"].includes(tool)) return;
  ui.rec.tool = tool;
  if (tool !== "interact") ui.rec.lastDrawTool = tool;
  syncHudControls();
}

export function toggleRecDrawTool() {
  if (!ui.rec.active) return;
  setRecTool(ui.rec.tool === "interact" ? (ui.rec.lastDrawTool || "pen") : "interact");
}

export function cycleRecDrawTool() {
  if (!ui.rec.active) return;
  const curIdx = DRAW_TOOLS.indexOf(ui.rec.tool);
  const next = DRAW_TOOLS[(curIdx + 1) % DRAW_TOOLS.length];
  setRecTool(next);
}

export function toggleRecPinned() {
  if (!ui.rec.active) return;
  ui.rec.pinned = !ui.rec.pinned;
  syncHudControls();
  toast(ui.rec.pinned ? tr("pinnedStrokesOn") : tr("laserModeFadesIn3S"));
}

export function clearRecPinnedStrokes() {
  if (!session) return;
  for (const s of session.strokes) {
    clearTimeout(s.fadeTimer);
    clearTimeout(s.removeTimer);
  }
  session.strokes = session.strokes.filter((s) => !s.pinned);
  renderSvgStrokes();
  syncHudControls();
}

export function undoRecStroke() {
  if (!session) return false;
  for (let i = session.strokes.length - 1; i >= 0; i--) {
    if (session.strokes[i].pinned) {
      session.strokes.splice(i, 1);
      renderSvgStrokes();
      syncHudControls();
      return true;
    }
  }
  return false;
}

export function cancelRecDrawMode() {
  if (!ui.rec.active) return false;
  if (ui.rec.compactToolsOpen) {
    ui.rec.compactToolsOpen = false;
    syncHudControls();
    return true;
  }
  if (ui.rec.tool !== "interact") {
    setRecTool("interact");
    return true;
  }
  return false;
}

export function toggleRecMute() {
  if (!session) return;
  if (ui.rec.noMic) {
    toast(tr("microphoneUnavailableInThisSession"));
    return;
  }
  ui.rec.muted = !ui.rec.muted;
  if (ui.rec.muted) ui.rec.micSilent = false;
  else session.lastSoundAt = performance.now();
  for (const t of session.micTracks || []) {
    t.enabled = !ui.rec.muted;
  }
  syncHudControls();
}

export function markRecMoment() {
  if (!session) return;
  const ctx = getActiveRecContext() || session.lastContextObj;
  const snap = compactContextSnapshot(ctx);
  pushEvent({ type: "mark", label: tr("markerNumber", { value: fmtSec(nowMs() / 1000) }), ...snap });
  captureAnnotatedKeyframe("mark");
  const btn = hudEl?.querySelector("#btnRecMark");
  if (btn) {
    btn.classList.add("flash");
    setTimeout(() => btn.classList.remove("flash"), 280);
  }
  toast(tr("momentMarked", { value: fmtSec(nowMs() / 1000) }));
}
