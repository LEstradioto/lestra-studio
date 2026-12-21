import { applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Event wiring for the video review surfaces rendered by review-view.mjs.
import { currentProject, esc, projPath, send, toast, ui } from "../../core/context.mjs";
import { pushAnnotationUndo } from "../../ui/annotations.mjs";
import { containRect, strokeSvg } from "../../ui/strokes.mjs";
import {
  reelCompare, scheduleReelDiffRender, syncPrevPlayerTime, syncReelHeatBarWidth, syncReelHeatPlayhead,
} from "./compare.mjs";
import { closeReelDraw, isReelDrawing, postReelDrawing } from "./inline-draw.mjs";
import {
  finalizeReelLiveNote, flushActiveReelNoteAutoSave, isReelNoteGeneral, openReelLiveNoteTimePin, reelLiveNote,
  reelNoteTags, setReelNoteTime, syncReelLiveTimeChip,
} from "./live-note.mjs";
import { activeVersion, canCompareReel, fmtTimecode, isLatestVersion, reelFps, reelReview } from "./review-state.mjs";

const player = () => document.getElementById("reelPlayer");
const activeReel = (proj = currentProject()) => (proj?.reels || []).find((r) => r.id === ui.reelId) || null;

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  ta.remove();
  return ok;
}

/** Pause and move every synced surface to `t`. */
export function seekReelTo(t, { pause = true } = {}) {
  const v = player();
  if (!v || !Number.isFinite(t)) return;
  if (pause && !v.paused) v.pause();
  const prev = document.getElementById("reelPrevPlayer");
  if (pause && prev && !prev.paused) prev.pause();
  v.currentTime = Math.max(0, t);
  syncPrevPlayerTime(t, { force: true });
  syncReelLiveTimeChip();
  syncReelHeatPlayhead(t);
  syncNoteStrip();
  if (reelCompare.mode === "diff") scheduleReelDiffRender();
}

/** Post from the composer: the text note being written, or the drawing in progress. */
export async function postReelComposer() {
  if (isReelDrawing()) return postReelDrawing();
  const ta = document.getElementById("reelNoteInput");
  if (!(ta?.value.trim() || reelLiveNote.created || reelLiveNote.dirty)) {
    ta?.focus();
    return false;
  }
  closeReelDraw();
  reelReview.noteFilter = "open";
  finalizeReelLiveNote({ clearInput: true, blur: true });
  toast(tr("noteDoneReadyForTheNext"));
  return true;
}

/** ⌘K: bring the before/after comparison onto the stage, or take it away again. */
export function toggleReelCompare() {
  const reel = activeReel();
  if (!reel || !canCompareReel(reel)) return false;
  closeReelDraw();
  reelReview.compareOn = !reelReview.compareOn;
  // Open straight into the split view: turning it on is asking to see both cuts.
  reelReview.restoreCompare = reelReview.compareOn ? "split" : "";
  renderAll();
  return true;
}

/** ⌘K: the script, for reels where the transcript holds its tab. */
export function openReelScript() {
  flushActiveReelNoteAutoSave();
  ui.reelTab = "script";
  ui.reelPanelOpen = true;
  renderAll();
}

export async function regenerateReelDraft() {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  const res = await send(projPath(proj, `/reels/${encodeURIComponent(ui.reelId)}/render-draft`), "POST");
  toast(tr("regeneratingDraft"));
  if (res?.state) applyState(res.state, { force: true });
  else await refreshState();
}

/** Link that reopens this reel paused on the current frame. */
export function reelTimeLink(proj, reel, timeSec) {
  const params = new URLSearchParams({ project: proj.id, mode: "reels", reel: reel.id, t: String(Number(timeSec.toFixed(2))) });
  const version = activeVersion(reel);
  if (version && !isLatestVersion(reel, version)) params.set("rev", String(version.version));
  return `${location.origin}${location.pathname}?${params}`;
}

/* ───────── Saved shapes over the paused frame ───────── */

function shapesNote() {
  return (currentProject()?.annotations || []).find((a) => a.id === reelReview.shapesFor) || null;
}

function drawShapes(note) {
  document.getElementById("reelShapesOverlay")?.remove();
  const wrap = document.getElementById("reelPlayerWrap");
  const v = player();
  const strokes = Array.isArray(note?.frameStrokes) ? note.frameStrokes : [];
  if (!wrap || !v || !strokes.length || isReelDrawing()) return;
  const rect = wrap.getBoundingClientRect();
  const box = containRect(rect.width, rect.height, v.videoWidth || rect.width, v.videoHeight || rect.height) || { x: 0, y: 0, w: rect.width, h: rect.height };
  const shapes = strokes.map((stroke) => {
    if (Array.isArray(stroke.points) && stroke.points.length >= 2) return stroke;
    const b = stroke.bbox;
    // Notes saved before vector paths existed still outline where the shape was.
    return b && Number.isFinite(b.x) ? { tool: "rect", color: stroke.color, points: [{ x: b.x, y: b.y }, { x: b.x + (b.w || 0), y: b.y + (b.h || 0) }] } : null;
  }).filter(Boolean);
  const pct = (n, total) => `${((n / Math.max(1, total)) * 100).toFixed(3)}%`;
  wrap.insertAdjacentHTML("beforeend", `<svg id="reelShapesOverlay" class="reel-shapes-overlay" data-note="${esc(note.id)}" viewBox="0 0 ${box.w.toFixed(1)} ${box.h.toFixed(1)}" preserveAspectRatio="none" style="left:${pct(box.x, rect.width)};top:${pct(box.y, rect.height)};width:${pct(box.w, rect.width)};height:${pct(box.h, rect.height)}" aria-hidden="true">${shapes.map((stroke) => strokeSvg(stroke, box.w, box.h, { className: "rs-shape" })).join("")}</svg>`);
}

function markShapePills() {
  document.querySelectorAll("[data-shapes]").forEach((btn) => {
    const on = btn.dataset.shapes === reelReview.shapesFor;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

/** Keep the pinned shapes honest: they belong to one frame, so playing or seeking away clears them. */
export function syncShapesOverlay() {
  const note = shapesNote();
  const v = player();
  const away = !note || !v || !v.paused || Math.abs(Number(v.currentTime || 0) - Number(note.timeSec ?? 0)) > 0.06;
  if (away) {
    reelReview.shapesFor = "";
    document.getElementById("reelShapesOverlay")?.remove();
  } else {
    drawShapes(note);
  }
  markShapePills();
}

/** Esc clears shapes pinned over the frame. Returns true when there was something to clear. */
export function dismissReelShapes() {
  if (!reelReview.shapesFor) return false;
  reelReview.shapesFor = "";
  document.getElementById("reelShapesOverlay")?.remove();
  markShapePills();
  return true;
}

function bindShapePills(proj) {
  document.querySelectorAll("[data-shapes]").forEach((btn) => {
    const note = (proj.annotations || []).find((a) => a.id === btn.dataset.shapes);
    if (!note) return;
    btn.onclick = (ev) => {
      ev.stopPropagation();
      if (reelReview.shapesFor === note.id) {
        reelReview.shapesFor = "";
        document.getElementById("reelShapesOverlay")?.remove();
        markShapePills();
        return;
      }
      closeReelDraw();
      reelReview.shapesFor = note.id;
      if (Number.isFinite(note.timeSec)) seekReelTo(Number(note.timeSec));
      drawShapes(note);
      markShapePills();
    };
    btn.onmouseenter = () => {
      const v = player();
      if (!v || !v.paused || reelReview.shapesFor || isReelDrawing()) return;
      const composing = Boolean(reelLiveNote.annId || document.getElementById("reelNoteInput")?.value.trim());
      if (!composing && Number.isFinite(note.timeSec)) seekReelTo(Number(note.timeSec));
      drawShapes(note);
    };
    btn.onmouseleave = () => {
      if (reelReview.shapesFor !== note.id) document.getElementById("reelShapesOverlay")?.remove();
    };
  });
}

/* ───────── Note strip under the player ───────── */

/** Place each dot along the real duration and keep the playhead tick with the video. */
export function syncNoteStrip() {
  const strip = document.getElementById("reelTimesRow");
  const v = player();
  if (!strip || !v) return;
  const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Number(strip.dataset.duration) || 0;
  if (!duration) return;
  const left = (t) => `${(Math.max(0, Math.min(1, t / duration)) * 100).toFixed(3)}%`;
  if (strip.dataset.laidOut !== String(duration)) {
    strip.dataset.laidOut = String(duration);
    strip.querySelectorAll("[data-jump]").forEach((dot) => { dot.style.left = left(Number(dot.dataset.jump)); });
  }
  const head = document.getElementById("reelStripHead");
  if (head) head.style.left = left(Number(v.currentTime || 0));
}

function bindNoteStrip(proj) {
  const strip = document.getElementById("reelTimesRow");
  if (!strip) return;
  strip.querySelectorAll("[data-jump]").forEach((dot) => {
    dot.onclick = (ev) => {
      ev.stopPropagation();
      const note = (proj.annotations || []).find((a) => a.id === dot.dataset.note);
      // A note with a drawing shows its shapes on the frame it was made on.
      reelReview.shapesFor = note?.frameStrokes?.length && !isReelDrawing() ? note.id : "";
      seekReelTo(Number(dot.dataset.jump));
      if (reelReview.shapesFor) drawShapes(note);
      markShapePills();
      syncNoteStrip();
    };
  });
  strip.onclick = (ev) => {
    const v = player();
    if (ev.target.closest("[data-jump]") || !v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    const rect = strip.getBoundingClientRect();
    seekReelTo(Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width))) * v.duration, { pause: false });
    syncNoteStrip();
  };
  syncNoteStrip();
}

/* ───────── Transcript ───────── */

let transcriptHover = false;

export function syncTranscriptActive(timeSec) {
  const list = document.getElementById("reelTranscript");
  if (!list) return;
  const t = Number(timeSec) || 0;
  let current = null;
  for (const line of list.children) {
    if (t + 0.001 >= Number(line.dataset.start)) current = line;
    line.classList.toggle("past", t >= Number(line.dataset.end));
    line.classList.remove("on");
  }
  // The last line that has started stays lit through pauses between lines.
  if (current && t <= Number(current.dataset.end) + 0.75) {
    current.classList.add("on");
    if (!transcriptHover && list.dataset.following !== current.dataset.tline) {
      list.dataset.following = current.dataset.tline;
      current.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
}

function bindTranscript() {
  const list = document.getElementById("reelTranscript");
  if (!list) return;
  list.onmouseenter = () => { transcriptHover = true; };
  list.onmouseleave = () => { transcriptHover = false; };
  list.querySelectorAll("[data-tseek]").forEach((btn) => {
    btn.onclick = () => {
      const v = player();
      seekReelTo(Number(btn.dataset.tseek), { pause: false });
      syncTranscriptActive(Number(btn.dataset.tseek));
      if (v && v.paused) syncShapesOverlay();
    };
  });
  list.querySelectorAll("[data-tnote]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      seekReelTo(Number(btn.dataset.tnote));
      openReelLiveNoteTimePin();
    };
  });
  syncTranscriptActive(player()?.currentTime || 0);
}

/* ───────── Threaded replies ───────── */

async function sendReply(proj, parentId) {
  const input = document.getElementById("reelReplyInput");
  const text = String(input?.value || "").trim();
  const parent = (proj.annotations || []).find((a) => a.id === parentId);
  if (!text || !parent) { input?.focus(); return; }
  input.disabled = true;
  try {
    const res = await send(projPath(proj, "/annotations"), "POST", {
      targetType: "reel", targetId: parent.targetId, parentId, text,
      ...(Number.isFinite(parent.timeSec) ? { timeSec: parent.timeSec } : {}), ...reelNoteTags(activeReel(proj)),
    });
    if (res?.annotation?.id) pushAnnotationUndo("reels", proj.id, { kind: "create", annId: res.annotation.id });
    reelReview.replyTo = "";
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  } catch (err) {
    input.disabled = false;
    toast(err.message || tr("couldNotSave"));
  }
}

function bindReplies(proj) {
  const main = document.getElementById("main");
  main.querySelectorAll("[data-reply]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      flushActiveReelNoteAutoSave();
      reelReview.replyTo = btn.dataset.reply;
      renderAll();
      document.getElementById("reelReplyInput")?.focus({ preventScroll: false });
    };
  });
  const closeReply = () => { reelReview.replyTo = ""; renderAll(); };
  main.querySelectorAll("[data-reply-cancel]").forEach((btn) => { btn.onclick = (ev) => { ev.stopPropagation(); closeReply(); }; });
  main.querySelectorAll("[data-reply-send]").forEach((btn) => {
    btn.onclick = (ev) => { ev.stopPropagation(); sendReply(proj, btn.dataset.replySend); };
  });
  const input = document.getElementById("reelReplyInput");
  if (input) {
    input.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        sendReply(proj, reelReview.replyTo);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeReply();
      }
    };
  }
  main.querySelectorAll("[data-reopen]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const res = await send(projPath(proj, `/annotations/${encodeURIComponent(btn.dataset.reopen)}`), "PATCH", { status: "open" });
      toast(tr("noteReopened"));
      if (res?.state) applyState(res.state, { force: true });
      else await refreshState();
    };
  });
}

/* ───────── Final delivery ───────── */

function bindDelivery() {
  const root = document.getElementById("reelDelivery");
  if (!root) return;
  const label = (w, h) => (w && h ? `${w} × ${h} · ` : "");
  const setDim = (ref, w, h) => {
    root.querySelectorAll("[data-delivery-dim]").forEach((el) => { if (el.dataset.deliveryDim === ref) el.textContent = label(w, h); });
  };
  root.querySelectorAll("[data-delivery-preview]").forEach((btn) => {
    btn.onclick = () => { reelReview.deliveryPreview = btn.dataset.deliveryPreview; renderAll(); };
  });
  root.querySelectorAll("[data-delivery-img]").forEach((img) => {
    const report = () => setDim(img.dataset.deliveryImg, img.naturalWidth, img.naturalHeight);
    if (img.complete && img.naturalWidth) report();
    else img.addEventListener("load", report, { once: true });
  });
  // Real pixel sizes, read from each file's own metadata.
  root.querySelectorAll("[data-delivery-row] .rd-dl").forEach((link) => {
    const ref = link.dataset.deliveryDownload || "";
    if (!/\.(mp4|webm|mov)$/i.test(ref)) return;
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.muted = true;
    probe.addEventListener("loadedmetadata", () => { setDim(ref, probe.videoWidth, probe.videoHeight); probe.removeAttribute("src"); probe.load(); }, { once: true });
    probe.src = link.getAttribute("href");
  });
}

/* ───────── Player fit ───────── */

let fitObserver = null;

/** Give the player exactly the height the rows around it leave free, so a landscape picture is never pillarboxed. */
export function fitReelPlayer() {
  const wrap = document.getElementById("reelPlayerWrap");
  const center = wrap?.closest(".rcenter");
  if (!center) return;
  const style = getComputedStyle(center);
  const rows = [...center.children].filter((el) => el !== wrap && el.offsetParent !== null);
  const used = rows.reduce((sum, el) => sum + el.offsetHeight, 0) + rows.length * (parseFloat(style.rowGap) || 0);
  const avail = center.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - used;
  if (avail > 0) center.style.setProperty("--rc-avail", `${Math.floor(avail)}px`);
  syncReelHeatBarWidth();
}

function watchPlayerFit() {
  fitObserver?.disconnect();
  fitObserver = null;
  const center = document.getElementById("reelPlayerWrap")?.closest(".rcenter");
  if (!center) return;
  fitReelPlayer();
  if (typeof ResizeObserver === "undefined") return;
  fitObserver = new ResizeObserver(() => fitReelPlayer());
  fitObserver.observe(center);
  for (const el of center.children) if (el.id !== "reelPlayerWrap") fitObserver.observe(el);
}

/* ───────── Entry point ───────── */

export function bindReelReview(proj) {
  const main = document.getElementById("main");
  const reel = activeReel(proj);
  if (!reel) return;
  const rerender = () => {
    closeReelDraw();
    finalizeReelLiveNote({ clearInput: true, skipRender: true });
    reelReview.shapesFor = "";
    renderAll();
  };
  main.querySelectorAll("[data-reel-version]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const version = Number(btn.dataset.reelVersion);
      if (activeVersion(reel)?.version === version) return;
      const v = player();
      if (v) reelReview.seekOnLoad = Number(v.currentTime || 0);
      if (reelCompare.mode !== "after") reelReview.restoreCompare = reelCompare.mode;
      reelReview.version = version;
      reelReview.versionFilter = version;
      rerender();
    };
  });
  main.querySelectorAll("[data-reel-delivery]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const open = btn.dataset.reelDelivery === "1";
      if (open === reelReview.deliveryOpen) return;
      reelReview.deliveryOpen = open;
      rerender();
    };
  });
  const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = (ev) => { ev.stopPropagation(); fn(ev); }; };
  on("btnReelCommentAt", () => openReelLiveNoteTimePin());
  on("btnReelCopyTimeLink", async () => {
    const v = player();
    const t = v ? Number(v.currentTime || 0) : 0;
    const url = reelTimeLink(proj, reel, t);
    const ok = await copyText(url);
    toast(ok ? tr("timeLinkCopied", { timecode: fmtTimecode(t, reelFps(reel)) }) : tr("couldNotCopy"));
  });
  on("btnReelNoteGeneral", () => setReelNoteTime("general"));
  on("btnReelNoteTime", () => setReelNoteTime(isReelNoteGeneral() ? "timed" : "refresh"));
  on("btnReelPost", () => postReelComposer());
  main.querySelectorAll("[data-note-filter]").forEach((btn) => {
    btn.onclick = () => {
      if (reelReview.noteFilter === btn.dataset.noteFilter) return;
      flushActiveReelNoteAutoSave();
      reelReview.noteFilter = btn.dataset.noteFilter;
      reelReview.replyTo = "";
      renderAll();
    };
  });
  const versionFilter = document.getElementById("reelVersionFilter");
  if (versionFilter) {
    versionFilter.onchange = () => {
      reelReview.versionFilter = versionFilter.value === "all" ? "all" : Number(versionFilter.value);
      renderAll();
    };
  }
  watchPlayerFit();
  bindNoteStrip(proj);
  bindReplies(proj);
  bindShapePills(proj);
  bindTranscript();
  bindDelivery();

  const v = player();
  if (v && reelReview.seekOnLoad !== null) {
    const target = reelReview.seekOnLoad;
    const apply = () => {
      if (reelReview.seekOnLoad === null) return;
      reelReview.seekOnLoad = null;
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity;
      seekReelTo(Math.min(target, dur));
    };
    if (v.readyState >= 1) apply();
    else v.addEventListener("loadedmetadata", apply, { once: true });
  }
  syncShapesOverlay();
}
