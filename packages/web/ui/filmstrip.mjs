import { renderAll } from "../core/runtime.mjs";
import { textItemsForProject } from "../modules/texts/model.mjs";
import { resetItemState } from "../modules/design/stage.mjs";
import { activeBuckets, bucketOf, isItemUnread, normalizeBucketFilter } from "../core/buckets.mjs";
import { t as tr } from "../core/i18n.mjs";
import { esc, safeSet, toggleInstantNoAnim, ui } from "../core/context.mjs";
import { allQueueItems, itemHasAlerts } from "../modules/design/model.mjs";
import { finalizeReelLiveNote, flushActiveVaTextNoteAutoSave } from "../modules/reels/live-note.mjs";
import { ic } from "./icons.mjs";

/* ───────── Fila Unificada (4 Baldes), Régua de Situação & Visão Geral (Q) ───────── */
export const BUCKET_META = [
  { id: "todo", get label() { return tr("toDoLower"); }, get title() { return tr("toDo"); } },
  { id: "warn", get label() { return tr("adjustLower"); }, get title() { return tr("adjust"); } },
  { id: "done", get label() { return tr("doneLower"); }, get title() { return tr("done"); } },
  { id: "out", get label() { return tr("excludedLower"); }, get title() { return tr("excluded"); } },
];

/** Regression runs call their diffs "Changed" and split off first captures and failures. */
const REGRESSION_BUCKET_META = [
  { id: "todo", get label() { return tr("changedLower"); }, get title() { return tr("changedBucket"); } },
  { id: "new_baseline", get label() { return tr("newBaselineLower"); }, get title() { return tr("newBaselineBucket"); } },
  ...BUCKET_META.slice(1),
  { id: "error", get label() { return tr("errorsLower"); }, get title() { return tr("errorsBucket"); } },
];

/** `active` is the size of the default queue; `open` is what still waits for a decision or a recapture. */
export function countBuckets(kind, items, ctx = {}) {
  const c = { todo: 0, warn: 0, done: 0, out: 0, unchanged: 0, error: 0, new_baseline: 0, alerts: 0, unread: 0, active: 0, open: 0, total: items.length };
  for (const it of items) {
    const b = bucketOf(kind, it, ctx);
    c[b] = (c[b] || 0) + 1;
    if (["todo", "warn", "new_baseline"].includes(b) || (b === "error" && it.decision !== "rejected")) c.open += 1;
    if (isItemUnread(kind, it)) c.unread += 1;
    if (!ctx.skipAlerts && kind === "design" && !it.isTechnicalPolish && itemHasAlerts(it, ctx.proj, ctx.bundle)) {
      c.alerts += 1;
    }
  }
  c.active = activeBuckets(c, ctx.bundle).reduce((sum, b) => sum + c[b], 0);
  return c;
}

export function activeWorkCountsForProject(p) {
  if (!p) return { design: 0, reels: 0, texts: 0, guide: 0, total: 0 };
  let design = 0;
  for (const b of p.bundles || []) {
    design += countBuckets("design", allQueueItems(b), { proj: p, bundle: b, skipAlerts: true }).open;
  }
  const reelsC = countBuckets("reels", p.reels || [], { proj: p });
  const reels = reelsC.todo + reelsC.warn;
  const textItems = textItemsForProject(p).all;
  const textsC = countBuckets("texts", textItems, { proj: p });
  const texts = textsC.todo + textsC.warn;
  return { design, reels, texts, guide: 0, total: design + reels };
}

export function statusRulerHtml(counts, activeFilter, { mode = "design", compact = false, showAlerts = false, regression = false } = {}) {
  const meta = regression ? REGRESSION_BUCKET_META : BUCKET_META;
  const cur = normalizeBucketFilter(activeFilter);
  const pills = [];
  if ((counts.unread || 0) > 0 || cur === "unread") {
    const n = counts.unread || 0;
    const on = cur === "unread";
    pills.push(`<button type="button" class="sr-pill unread ${on ? "on" : ""}" data-sr-mode="${esc(mode)}" data-sr-bucket="unread" aria-pressed="${on}" title="${on ? tr("clearUpdatedFilter") : tr("filterUpdatedByAgent", { value: n })}" aria-label="${tr("updatedBucketCount", { value: n })}">
      <span class="dot unread" aria-hidden="true"></span><span class="sr-lbl">${tr("updatedBucket")}</span><span class="sr-n">(${n})</span>${on ? `<span class="sr-x" aria-hidden="true">×</span>` : ""}
    </button>`);
  }
  for (const b of meta) {
    const n = counts[b.id] || 0;
    if (n === 0 && cur !== b.id) continue;
    const on = cur === b.id;
    const tip = b.id === "out"
      ? (on ? tr("returnToActiveQueueHideExcluded") : tr("showExcludedItemsRejectedOrDiscarded", { value: n }))
      : (on ? tr("removeFilter", { value: b.title }) : tr("filter", { first: b.title, second: n }));
    pills.push(`<button type="button" class="sr-pill ${b.id} ${on ? "on" : ""}" data-sr-mode="${esc(mode)}" data-sr-bucket="${b.id}" aria-pressed="${on}" title="${esc(tip)}" aria-label="${esc(`${n} ${b.label}`)}">
      <span class="dot ${b.id}" aria-hidden="true"></span><span class="sr-n">${n}</span><span class="sr-lbl">${b.label}</span>${on ? `<span class="sr-x" aria-hidden="true">×</span>` : ""}
    </button>`);
  }
  if (showAlerts && (counts.alerts > 0 || cur === "alerts")) {
    const on = cur === "alerts";
    pills.push(`<button type="button" class="sr-pill alerts ${on ? "on" : ""}" data-sr-mode="${esc(mode)}" data-sr-bucket="alerts" aria-pressed="${on}" title="${on ? tr("clearAlertsFilter") : tr("filterWithAlerts", { value: counts.alerts })}" aria-label="${tr("withAlertsCount", { value: counts.alerts })}">
      <span class="sr-n" style="color:var(--red)">! ${counts.alerts}</span><span class="sr-lbl">${tr("alertsLower")}</span>${on ? `<span class="sr-x" aria-hidden="true">×</span>` : ""}
    </button>`);
  }
  if ((counts.unchanged || 0) > 0 || cur === "unchanged") {
    const n = counts.unchanged || 0;
    const on = cur === "unchanged";
    const tip = on
      ? tr("returnToActiveQueueHideUnchanged")
      : tr("showUnchangedItems", { value: n });
    pills.push(`<button type="button" class="sr-pill unchanged ${on ? "on" : ""}" data-sr-mode="${esc(mode)}" data-sr-bucket="unchanged" aria-pressed="${on}" title="${esc(tip)}" aria-label="${esc(tr("unchangedCount", { unchanged: n }))}">
      <span class="dot unchanged" aria-hidden="true"></span><span class="sr-n">${n}</span><span class="sr-lbl">${tr("unchangedBucket")}</span>${on ? `<span class="sr-x" aria-hidden="true">×</span>` : ""}
    </button>`);
  }
  const segs = meta.filter((b) => (counts[b.id] || 0) > 0).map((b) => {
    const dim = cur !== "active" && cur !== "all" && cur !== b.id;
    return `<span class="sr-seg ${b.id} ${dim ? "dim" : ""}" style="flex:${counts[b.id]} 1 0%"></span>`;
  }).join("");
  return `<div class="sruler ${compact ? "compact" : ""}" role="group" aria-label="${tr("queueStatusAndFilters")}">
    <div class="sruler-pills">${pills.join("")}</div>
    ${segs ? `<div class="sruler-bar" aria-hidden="true">${segs}</div>` : ""}
  </div>`;
}

export function setBucketFilter(mode, bucket) {
  const cur = normalizeBucketFilter(ui.bucketFilter[mode]);
  const next = cur === bucket ? "active" : normalizeBucketFilter(bucket);
  if (mode === "reels") {
    finalizeReelLiveNote({ clearInput: true });
    ui.reelTimeCursor = -1;
  } else if (mode === "texts") {
    flushActiveVaTextNoteAutoSave();
  }
  ui.bucketFilter[mode] = next;
  if (ui.pinnedInFilter[mode] !== undefined) ui.pinnedInFilter[mode] = null;
  if (mode === "design") {
    ui.filter.status = next;
    ui.designIdx = 0;
    ui.filterOpen = false;
    resetItemState();
  }
  renderAll();
}

const STRIP_ROOT_IDS = { design: "dz", reels: "reelStageRoot", texts: "textStageRoot" };
const STRIP_BTN_IDS = { design: ["btnDesignCounter"], reels: ["btnReelCounter", "reelTitleBtn"], texts: ["btnTextCounter", "textTitleBtn"] };
const STRIP_TRACK_IDS = { design: "designStripTrack", reels: "reelStripTrack", texts: "textStripTrack" };
const STRIP_PIN_BTN_IDS = { design: "btnPinDesignStrip", reels: "btnPinReelStrip", texts: "btnPinTextStrip" };
const STRIP_CLOSE_BTN_IDS = { design: "btnCloseDesignStrip", reels: "btnCloseReelStrip", texts: "btnCloseTextStrip" };
const STRIP_PIN_KEY = { design: "ls_design_strip_pin", reels: "ls_reel_strip_pin", texts: "ls_text_strip_pin" };
const stripPeekTimers = {};
const stripHovered = { design: false, reels: false, texts: false };
const stripPointerMovedSincePeek = { design: true, reels: true, texts: true };
const stripLastPointerPos = { x: -1, y: -1 };
const stripPeekOriginPos = { design: { x: -1, y: -1 }, reels: { x: -1, y: -1 }, texts: { x: -1, y: -1 } };

let filmstripTrackingBound = false;
export function initFilmstripTracking() {
  if (filmstripTrackingBound) return;
  filmstripTrackingBound = true;
  document.addEventListener("pointermove", (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    stripLastPointerPos.x = ev.clientX;
    stripLastPointerPos.y = ev.clientY;
  }, { passive: true, capture: true });
}

let hoverCardOpenTimer = null;
let hoverCardLastHideTs = 0;

export function bucketFilterShortLabel(filter, { regression = false } = {}) {
  const f = normalizeBucketFilter(filter);
  if (f === "todo") return regression ? tr("changedBucket") : tr("toDo");
  if (f === "new_baseline") return tr("newBaselineBucket");
  if (f === "error") return tr("errorsBucket");
  if (f === "warn") return tr("adjust");
  if (f === "done") return tr("done");
  if (f === "out") return tr("excluded");
  if (f === "unread") return tr("updatedBucket");
  if (f === "alerts") return tr("alerts");
  if (f === "unchanged") return tr("unchangedBucket");
  if (f === "all") return tr("all");
  return "";
}

export function isStripOpenOrPinned(mode) {
  return Boolean(ui.stripOpen[mode] || ui.stripPinned[mode]);
}

export function hideFsHoverCard() {
  clearTimeout(hoverCardOpenTimer);
  hoverCardOpenTimer = null;
  const card = document.getElementById("fsHoverCard");
  if (card && card.classList.contains("show")) {
    card.classList.remove("show");
    hoverCardLastHideTs = Date.now();
  }
}

export function showFsHoverCard(anchorEl, html) {
  if (!anchorEl || !html) return;
  if (window.matchMedia && !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  const card = document.getElementById("fsHoverCard");
  if (!card) return;
  const paint = () => {
    if (!document.contains(anchorEl)) return;
    card.innerHTML = html;
    const rect = anchorEl.getBoundingClientRect();
    const cardW = 244;
    const cx = Math.max(cardW / 2 + 12, Math.min(window.innerWidth - cardW / 2 - 12, rect.left + rect.width / 2));
    card.style.left = `${cx}px`;
    card.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 10)}px`;
    card.style.top = "auto";
    card.classList.add("show");
  };
  clearTimeout(hoverCardOpenTimer);
  // Instant switch across sibling tiles while warm; 150ms warmup delay on first hover
  if (card.classList.contains("show") || Date.now() - hoverCardLastHideTs < 250) {
    paint();
  } else {
    hoverCardOpenTimer = setTimeout(() => {
      hoverCardOpenTimer = null;
      paint();
    }, 150);
  }
}

const stripImageObservers = new WeakMap();

export function hydrateStripImages(mode) {
  const track = document.getElementById(STRIP_TRACK_IDS[mode]);
  if (!track) return;
  const pending = [...track.querySelectorAll("img[data-src]")];
  if (!pending.length) return;
  const loadImg = (img) => {
    const src = img.dataset.src;
    if (src) {
      img.src = src;
      delete img.dataset.src;
    }
  };
  if (typeof IntersectionObserver === "undefined" || track.clientWidth === 0) {
    pending.forEach(loadImg);
    return;
  }
  let observer = stripImageObservers.get(track);
  if (!observer) {
    observer = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const img = entry.target;
          obs.unobserve(img);
          loadImg(img);
        }
      },
      { root: track, rootMargin: "0px 240px 0px 240px", threshold: 0 }
    );
    stripImageObservers.set(track, observer);
  }
  pending.forEach((img) => observer.observe(img));
}

export function clearStripPeekTimer(mode) {
  clearTimeout(stripPeekTimers[mode]);
  stripPeekTimers[mode] = null;
}

export function scheduleStripPeekHide(mode, delayMs = 2200) {
  clearStripPeekTimer(mode);
  stripPeekTimers[mode] = setTimeout(() => {
    stripPeekTimers[mode] = null;
    if (isStripOpenOrPinned(mode)) return;
    if (stripHovered[mode]) {
      scheduleStripPeekHide(mode, 1000);
      return;
    }
    ui.stripPeek[mode] = false;
    syncStripClasses(mode);
  }, delayMs);
}

export function syncStripClasses(mode, { instant = false } = {}) {
  const root = document.getElementById(STRIP_ROOT_IDS[mode]);
  if (!root) return;
  const open = isStripOpenOrPinned(mode);
  const peek = Boolean(ui.stripPeek[mode] && !open);
  const pinned = Boolean(ui.stripPinned[mode]);
  if (instant) toggleInstantNoAnim(root);
  root.classList.toggle("strip-open", open);
  root.classList.toggle("strip-peek", peek);
  root.classList.toggle("strip-pinned", pinned);
  for (const id of STRIP_BTN_IDS[mode] || []) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.classList.toggle("on", open);
    b.setAttribute("aria-expanded", String(open));
  }
  const pinBtn = document.getElementById(STRIP_PIN_BTN_IDS[mode]);
  if (pinBtn) {
    pinBtn.classList.toggle("on", pinned);
    pinBtn.setAttribute("aria-pressed", String(pinned));
    pinBtn.innerHTML = `${ic("pin")} ${pinned ? tr("pinned") : tr("pin")}`;
  }
  const closeBtn = document.getElementById(STRIP_CLOSE_BTN_IDS[mode]);
  if (closeBtn) closeBtn.hidden = pinned;
  if (open || peek) hydrateStripImages(mode);
  if (!open && !peek) {
    stripHovered[mode] = false;
    hideFsHoverCard();
  }
}

export function setModeStrip(mode, open, { instant = false } = {}) {
  if (!["design", "reels", "texts"].includes(mode)) return;
  clearStripPeekTimer(mode);
  ui.stripPeek[mode] = false;
  stripPointerMovedSincePeek[mode] = true;
  if (!open && ui.stripPinned[mode]) {
    ui.stripPinned[mode] = false;
    safeSet(STRIP_PIN_KEY[mode], "0");
  }
  ui.stripOpen[mode] = Boolean(open);
  syncStripClasses(mode, { instant });
  if (ui.stripOpen[mode]) {
    const trackId = STRIP_TRACK_IDS[mode];
    requestAnimationFrame(() => document.querySelector(`#${trackId} .fs-tile.on`)?.scrollIntoView({ inline: "center", block: "nearest" }));
  }
}

export function toggleModeStrip(mode = ui.mode, { instant = false } = {}) {
  if (!["design", "reels", "texts"].includes(mode)) return;
  setModeStrip(mode, !isStripOpenOrPinned(mode), { instant });
}

export function triggerStripPeek(mode = ui.mode, durationMs = 2200) {
  if (!["design", "reels", "texts"].includes(mode)) return;
  if (isStripOpenOrPinned(mode)) {
    const trackId = STRIP_TRACK_IDS[mode];
    requestAnimationFrame(() => document.querySelector(`#${trackId} .fs-tile.on`)?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }));
    return;
  }
  // Ignore synthetic pointerenter/pointermove under a resting cursor until real pointermove (>=2px) occurs
  stripPointerMovedSincePeek[mode] = false;
  stripPeekOriginPos[mode] = { x: stripLastPointerPos.x, y: stripLastPointerPos.y };
  stripHovered[mode] = false;
  hideFsHoverCard();
  ui.stripPeek[mode] = true;
  syncStripClasses(mode);
  const trackId = STRIP_TRACK_IDS[mode];
  requestAnimationFrame(() => document.querySelector(`#${trackId} .fs-tile.on`)?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }));
  scheduleStripPeekHide(mode, durationMs);
}

export function bindStatusRuler(root = document.getElementById("main")) {
  if (!root) return;
  root.querySelectorAll("[data-sr-bucket]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      setBucketFilter(btn.dataset.srMode || ui.mode, btn.dataset.srBucket);
    };
  });
}

export function bindFilmstripInteractions(mode, { drawerId, trackId, pinBtnId, closeBtnId, onHoverHtml }) {
  const drawer = document.getElementById(drawerId);
  const track = document.getElementById(trackId);
  if (!drawer || !track) return;
  bindStatusRuler(drawer);
  if (isStripOpenOrPinned(mode) || ui.stripPeek[mode]) hydrateStripImages(mode);
  document.getElementById(pinBtnId)?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    ui.stripPinned[mode] = !ui.stripPinned[mode];
    ui.stripOpen[mode] = ui.stripPinned[mode];
    ui.stripPeek[mode] = false;
    clearStripPeekTimer(mode);
    safeSet(STRIP_PIN_KEY[mode], ui.stripPinned[mode] ? "1" : "0");
    syncStripClasses(mode);
  });
  document.getElementById(closeBtnId)?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    setModeStrip(mode, false);
  });
  drawer.addEventListener("pointermove", (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    const ref = !stripPointerMovedSincePeek[mode] && stripPeekOriginPos[mode].x >= 0
      ? stripPeekOriginPos[mode]
      : stripLastPointerPos;
    const dx = ref.x >= 0 ? ev.clientX - ref.x : 99;
    const dy = ref.y >= 0 ? ev.clientY - ref.y : 99;
    stripLastPointerPos.x = ev.clientX;
    stripLastPointerPos.y = ev.clientY;
    if (Math.hypot(dx, dy) < 2) return;
    stripPointerMovedSincePeek[mode] = true;
    stripHovered[mode] = true;
    clearStripPeekTimer(mode);
  });
  drawer.addEventListener("pointerenter", (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    if (!stripPointerMovedSincePeek[mode]) return;
    stripHovered[mode] = true;
    clearStripPeekTimer(mode);
  });
  drawer.addEventListener("pointerleave", (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    stripHovered[mode] = false;
    hideFsHoverCard();
    if (ui.stripPeek[mode] && !isStripOpenOrPinned(mode)) {
      scheduleStripPeekHide(mode, 900);
    }
  });
  track.onscroll = () => {
    hideFsHoverCard();
    // Touch/wheel scrolling a peeked strip keeps it alive cleanly
    if (ui.stripPeek[mode] && !isStripOpenOrPinned(mode) && !stripHovered[mode]) {
      scheduleStripPeekHide(mode, 2200);
    }
  };
  let hoveredTile = null;
  track.onpointerover = (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    if (!stripPointerMovedSincePeek[mode]) return;
    const tile = ev.target?.closest?.(".fs-tile");
    if (!tile || !track.contains(tile) || tile === hoveredTile) return;
    hoveredTile = tile;
    const html = onHoverHtml?.(tile);
    if (html) showFsHoverCard(tile, html);
  };
  track.onpointermove = (ev) => {
    if (ev.pointerType && ev.pointerType !== "mouse" && ev.pointerType !== "pen") return;
    if (!stripPointerMovedSincePeek[mode]) return;
    const tile = ev.target?.closest?.(".fs-tile");
    if (!tile || !track.contains(tile)) return;
    hoveredTile = tile;
    const card = document.getElementById("fsHoverCard");
    if (card && !card.classList.contains("show") && !hoverCardOpenTimer) {
      const html = onHoverHtml?.(tile);
      if (html) showFsHoverCard(tile, html);
    }
  };
  track.onpointerout = (ev) => {
    if (!hoveredTile) return;
    const nextTile = ev.relatedTarget?.closest?.(".fs-tile");
    if (nextTile && nextTile === hoveredTile) return;
    hoveredTile = null;
    hideFsHoverCard();
  };
  if (isStripOpenOrPinned(mode) || ui.stripPeek[mode]) {
    requestAnimationFrame(() => track.querySelector(".fs-tile.on")?.scrollIntoView({ inline: "center", block: "nearest" }));
  }
}

/* ───────── Unpinned Filmstrip Micro-Dots (Design, Vídeos & Textos) ───────── */
export function stripDotsHtml(mode, items, activeIdx, getBucket, { getLabel = null, isUnread = null, maxVisible = 21 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const total = list.length;
  if (total <= 1) return "";

  const cur = Math.max(0, Math.min(total - 1, Number(activeIdx) || 0));
  const cap = Math.max(5, Number(maxVisible) || 21);
  let start = 0;
  let end = total;
  if (total > cap) {
    const half = Math.floor(cap / 2);
    start = Math.max(0, Math.min(total - cap, cur - half));
    end = start + cap;
  }
  const clippedLeft = start > 0;
  const clippedRight = end < total;

  const dots = [];
  for (let i = start; i < end; i++) {
    const it = list[i];
    const isActive = i === cur;
    const bkt = (typeof getBucket === "function" ? getBucket(it, i) : "todo") || "todo";
    const unread = typeof isUnread === "function" ? Boolean(isUnread(it, i)) : isItemUnread(mode, it);
    let edgeCls = "";
    if (!isActive) {
      if ((clippedLeft && i === start) || (clippedRight && i === end - 1)) {
        edgeCls = "edge-xs";
      } else if ((clippedLeft && i === start + 1) || (clippedRight && i === end - 2)) {
        edgeCls = "edge-sm";
      }
    }
    const rawLabel = typeof getLabel === "function" ? String(getLabel(it, i) || "").trim() : "";
    const aria = rawLabel ? tr("jumpToItem", { first: i + 1, total, rawLabel, fourth: unread ? ` (${tr("updatedLower")})` : "" }) : tr("goToItemOf", { first: i + 1, total });
    const dist = Math.abs(i - cur);
    dots.push(`<button type="button" class="strip-dot-btn strip-dot ${isActive ? "on" : ""} ${esc(bkt)} ${unread ? "is-unread" : ""} ${edgeCls}" data-strip-dot-idx="${i}" data-dist="${dist}" aria-label="${esc(aria)}" aria-current="${isActive ? "true" : "false"}" title="${esc(aria)}"><span class="strip-dot-pill" aria-hidden="true"></span></button>`);
  }

  return `<div class="strip-dots" id="${esc(mode)}StripDots" data-strip-dots-mode="${esc(mode)}" role="group" aria-label="${tr("quickNavigationOf", { first: cur + 1, total })}" title="${tr("filmstripNavigationHint")}">${dots.join("")}</div>`;
}

export function bindStripDots(mode, onSelectIdx) {
  const box = document.getElementById(`${mode}StripDots`);
  if (!box) return;
  box.onclick = (e) => {
    const dot = e.target?.closest?.("[data-strip-dot-idx]");
    if (dot) {
      e.stopPropagation();
      const idx = Number(dot.dataset.stripDotIdx);
      if (Number.isInteger(idx) && idx >= 0) onSelectIdx?.(idx);
      return;
    }
    e.stopPropagation();
    toggleModeStrip(mode);
  };
}
