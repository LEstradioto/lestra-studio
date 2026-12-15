// Press-and-hold on any interactive <video controls> player for temporary 2x playback (YouTube-style).
import { ui } from "../core/context.mjs";

const HOLD_DELAY_MS = 260;
const MOVE_CANCEL_PX = 10;
const HOLD_RATE = 2;
const CLICK_SUPPRESS_MS = 450;

let bound = false;
let session = null;
let suppressClick = null;
let pillEl = null;

/** Returns the active temporary hold playback rate on a video, or null when idle. */
export function getHoldPlaybackRate(video) {
  const raw = video?.dataset?.holdSpeedRate;
  if (!raw) return null;
  const rate = Number(raw);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function isEligibleVideo(target) {
  if (!target || target.tagName !== "VIDEO") return false;
  if (!target.hasAttribute("controls") || target.hasAttribute("data-no-hold-speed")) return false;
  if (!target.currentSrc && !target.getAttribute("src")) return false;
  if (target.ended) return false;
  if (ui.frameAnnotating || ui.rec?.drawMode) return false;
  return true;
}

/** Excludes the native bottom media controls bar (scrubber, play, volume, fullscreen). */
export function isInNativeControlsZone(rect, clientY) {
  if (!rect || rect.height <= 0) return true;
  const controlsH = Math.min(Math.max(48, rect.height * 0.14), 68, rect.height * 0.4);
  return clientY >= rect.bottom - controlsH;
}

function showHoldPill(video, rate) {
  if (!pillEl) {
    pillEl = document.createElement("div");
    pillEl.id = "videoHoldSpeedPill";
    pillEl.className = "video-hold-speed-pill";
    pillEl.setAttribute("aria-hidden", "true");
    document.body.appendChild(pillEl);
  }
  const rect = video.getBoundingClientRect();
  const label = `${Number.isInteger(rate) ? rate : Number(rate.toFixed(2))}×`;
  pillEl.innerHTML = `<span class="vhsp-rate mono">${label}</span><span class="vhsp-arrows" aria-hidden="true">▸▸</span>`;
  pillEl.style.left = `${Math.round(rect.left + rect.width / 2)}px`;
  const hasTopDecisionTab = document.documentElement.dataset.decisionFrame !== "off"
    && Boolean(video.closest?.("[data-decision-state]"));
  pillEl.style.top = `${Math.max(8, Math.round(rect.top + (hasTopDecisionTab ? 32 : 12)))}px`;
  pillEl.classList.add("show");
}

function hideHoldPill() {
  if (!pillEl) return;
  pillEl.classList.remove("show");
}

function clearSessionListeners(s) {
  if (!s) return;
  clearTimeout(s.timer);
  if (s.endedHandler && s.video) {
    s.video.removeEventListener("ended", s.endedHandler);
  }
}

function activateHold() {
  const s = session;
  if (!s) return;
  s.timer = null;
  const v = s.video;
  if (!v || !v.isConnected || v.ended || ui.frameAnnotating || ui.rec?.drawMode) {
    clearSessionListeners(s);
    session = null;
    return;
  }
  s.active = true;
  const currentRate = Number.isFinite(v.playbackRate) && v.playbackRate > 0 ? v.playbackRate : 1;
  s.prevRate = currentRate;
  s.holdRate = currentRate >= HOLD_RATE ? currentRate : HOLD_RATE;
  s.startedPlayback = Boolean(v.paused);

  v.dataset.holdSpeedRate = String(s.holdRate);
  v.dataset.holdSpeedActive = "1";
  v.playbackRate = s.holdRate;
  if (s.startedPlayback) {
    v.play().catch(() => {});
  }
  s.endedHandler = () => releaseHold({ suppressFollowingClick: false });
  v.addEventListener("ended", s.endedHandler, { once: true });
  showHoldPill(v, s.holdRate);
}

function releaseHold({ suppressFollowingClick = true } = {}) {
  const s = session;
  if (!s) return;
  session = null;
  clearSessionListeners(s);
  if (!s.active) return;

  const v = s.video;
  hideHoldPill();
  if (!v) return;
  delete v.dataset.holdSpeedRate;
  delete v.dataset.holdSpeedActive;
  v.playbackRate = s.prevRate;
  if (s.startedPlayback && !v.paused) {
    v.pause();
  }
  if (suppressFollowingClick) {
    suppressClick = { video: v, until: performance.now() + CLICK_SUPPRESS_MS };
  }
}

export function bindVideoHoldSpeed() {
  if (bound) return;
  bound = true;

  document.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (session) releaseHold({ suppressFollowingClick: false });
    const target = e.target;
    if (!isEligibleVideo(target)) return;
    if (isInNativeControlsZone(target.getBoundingClientRect(), e.clientY)) return;

    session = {
      video: target,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      timer: setTimeout(activateHold, HOLD_DELAY_MS),
      active: false,
      prevRate: 1,
      holdRate: HOLD_RATE,
      startedPlayback: false,
      endedHandler: null,
    };
  }, true);

  document.addEventListener("pointermove", (e) => {
    if (!session || session.active || e.pointerId !== session.pointerId) return;
    if (Math.hypot(e.clientX - session.startX, e.clientY - session.startY) > MOVE_CANCEL_PX) {
      releaseHold({ suppressFollowingClick: false });
    }
  }, true);

  window.addEventListener("pointerup", (e) => {
    if (!session || e.pointerId !== session.pointerId) return;
    releaseHold({ suppressFollowingClick: true });
  }, true);

  window.addEventListener("pointercancel", (e) => {
    if (!session || e.pointerId !== session.pointerId) return;
    releaseHold({ suppressFollowingClick: false });
  }, true);

  document.addEventListener("click", (e) => {
    if (!suppressClick) return;
    const sc = suppressClick;
    if (performance.now() > sc.until) {
      suppressClick = null;
      return;
    }
    if (e.target === sc.video) {
      suppressClick = null;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
    }
  }, true);

  document.addEventListener("contextmenu", (e) => {
    if (session && e.target === session.video) {
      e.preventDefault();
    }
  }, true);

  window.addEventListener("blur", () => releaseHold({ suppressFollowingClick: false }));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") releaseHold({ suppressFollowingClick: false });
  });
}
