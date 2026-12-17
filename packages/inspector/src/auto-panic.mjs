import { getAutoPanicPolicy } from "./shortcuts.mjs";

const DIFF_WARMUP_MS = 900;

function isReducedMotion() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

/**
 * Auto-Panic: flips before and after on a timer and shows the pink diff every few seconds.
 * `autoPanicWanted` is the reviewer's intent and survives item changes; `autoPanicActive` is whether the
 * timer runs right now. It idles on single images, other lenses and hidden tabs, then picks up again.
 */
export const withAutoPanic = Base => class InspectorAutoPanic extends Base {
  startAutoPanic({ explicit = true, silent = false } = {}) {
    if (!this._resolveMediaPair().hasPair) return false;
    const policy = getAutoPanicPolicy({ reducedMotion: isReducedMotion(), explicit });
    if (!policy.allowed) return false;
    this._state.lens = "panic";
    this._state.autoPanicWanted = true;
    this._state.autoPanicExplicit = explicit;
    this._haltAutoPanic();
    this._runAutoPanic();
    if (Number.isFinite(policy.maxDurationMs)) {
      this._autoPanicDeadlineTimer = setTimeout(() => this.stopAutoPanic(), policy.maxDurationMs);
    }
    this._syncDomState();
    if (!silent) this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-start" });
    return true;
  }

  /** Stop for good: the reviewer asked for it. */
  stopAutoPanic({ silent = false } = {}) {
    if (!this._state.autoPanicActive && !this._state.autoPanicWanted) return;
    this._state.autoPanicWanted = false;
    this._haltAutoPanic();
    this._syncDomState();
    if (!silent) {
      this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-stop" });
      this._announce(this._t("autoFlipStopped"));
    }
  }

  /** Hold still on this item, keeping the intent for the next one. */
  pauseAutoPanic() {
    if (!this._state.autoPanicActive) return;
    this._haltAutoPanic();
    this._syncDomState();
    this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-pause" });
  }

  _haltAutoPanic() {
    clearTimeout(this._autoPanicTimer);
    clearTimeout(this._autoPanicDeadlineTimer);
    clearTimeout(this._diffWarmupTimer);
    this._state.autoPanicActive = false;
    this._state.autoPanicDiffFlash = false;
  }

  /** Match the timer to the current intent, lens, pair and tab visibility. */
  _syncAutoPanicIntent() {
    const { lens, autoPanicActive, autoPanicWanted, autoPanicExplicit } = this._state;
    const canRun = autoPanicWanted && lens === "panic" && this._resolveMediaPair().hasPair &&
      document.visibilityState !== "hidden" && (autoPanicExplicit || !isReducedMotion());
    if (canRun && !autoPanicActive) this._runAutoPanic();
    else if (!canRun && autoPanicActive) this._haltAutoPanic();
  }

  _runAutoPanic() {
    this._state.autoPanicActive = true;
    this._autoPanicFlashAt = performance.now() + this._state.autoPanicDiffEveryMs;
    this._diffWarmupTimer = setTimeout(() => this._syncDiffLayer({ prepare: true }), DIFF_WARMUP_MS);
    this._scheduleAutoPanicTick();
  }

  _scheduleAutoPanicTick() {
    const { autoPanicDiffFlash, autoPanicDiffDurationMs, autoPanicMs } = this._state;
    const delay = autoPanicDiffFlash
      ? autoPanicDiffDurationMs
      : getAutoPanicPolicy({ requestedMs: autoPanicMs, reducedMotion: isReducedMotion() }).intervalMs;
    clearTimeout(this._autoPanicTimer);
    this._autoPanicTimer = setTimeout(() => this._autoPanicTick(), delay);
  }

  _autoPanicTick() {
    const state = this._state;
    if (this._pairLoaded()) {
      const now = performance.now();
      if (state.autoPanicDiffFlash) {
        state.autoPanicDiffFlash = false;
        state.show = "before";
        this._autoPanicFlashAt = now + state.autoPanicDiffEveryMs;
      } else if (now >= this._autoPanicFlashAt && this._syncDiffLayer({ prepare: true })) {
        state.autoPanicDiffFlash = true;
        state.show = "after";
      } else {
        state.show = state.show === "after" ? "before" : "after";
      }
      // Only these two attributes change on a tick, so skip the full DOM sync.
      const { root } = this._els;
      root.dataset.show = state.show;
      root.dataset.autoPanicFlash = String(state.autoPanicDiffFlash);
      this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-tick" });
    }
    if (state.autoPanicActive) this._scheduleAutoPanicTick();
  }
};
