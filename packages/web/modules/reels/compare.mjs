import { t as tr } from "../../core/i18n.mjs";
// Round comparison for reels: previous-round player sync, split/flip/diff modes, heat strip playhead.
import { ui } from "../../core/context.mjs";
import { pauseVideoSilently } from "./live-note.mjs";

export const reelCompare = {
  scope: "",
  mode: "after", // "after" | "split" | "flip" | "diff"
  splitPct: 50,
  flipShowingBefore: false,
  stripFramesOpen: false,
};

let diffOffMain = null;

let diffOffPrev = null;

let diffRenderSeq = 0;

let diffLastDrawAt = 0;

export function syncReelCompareScope(projId, reelId, hasCompareVideo) {
  const scope = projId && reelId ? `${projId}::${reelId}` : "";
  if (scope !== reelCompare.scope) {
    reelCompare.scope = scope;
    reelCompare.mode = "after";
    reelCompare.splitPct = 50;
    reelCompare.flipShowingBefore = false;
    reelCompare.stripFramesOpen = false;
  }
  if (!hasCompareVideo) {
    reelCompare.mode = "after";
    reelCompare.flipShowingBefore = false;
  }
}

function clampPrevTime(prev, t) {
  const target = Math.max(0, Number(t) || 0);
  const dur = prev && Number.isFinite(prev.duration) && prev.duration > 0 ? prev.duration : Infinity;
  return Math.min(dur, target);
}

export function syncPrevPlayerTime(t, { force = false } = {}) {
  const prev = document.getElementById("reelPrevPlayer");
  if (!prev || reelCompare.mode === "after") return;
  const target = clampPrevTime(prev, t);
  if (force || Math.abs((prev.currentTime || 0) - target) > 0.08) {
    try { prev.currentTime = target; } catch {}
  }
}

export function syncReelHeatPlayhead(forcedTime = null) {
  const bar = document.getElementById("reelHeatBar");
  const head = document.getElementById("reelHeatPlayhead");
  if (!bar || !head) return;
  const v = document.getElementById("reelPlayer");
  const t = forcedTime !== null && Number.isFinite(Number(forcedTime))
    ? Number(forcedTime)
    : (v ? Number(v.currentTime || 0) : 0);
  const attrDur = Number(bar.dataset.duration || 0);
  const vDur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
  const dur = attrDur > 0 ? attrDur : vDur;
  const pct = dur > 0 ? Math.max(0, Math.min(100, (t / dur) * 100)) : 0;
  head.style.left = `${pct.toFixed(2)}%`;
  bar.setAttribute("aria-valuenow", String(Math.round(pct)));
}

export function syncReelHeatBarWidth() {
  const wrap = document.getElementById("reelPlayerWrap");
  const center = wrap?.closest(".rcenter");
  if (!wrap || !center) return;
  const w = Math.round(wrap.getBoundingClientRect().width);
  if (w > 0) center.style.setProperty("--player-w", `${w}px`);
}

export function downsampleHeatSamples(samples, maxBars = 120) {
  if (samples.length <= maxBars) return samples;
  const out = [];
  const step = samples.length / maxBars;
  for (let i = 0; i < maxBars; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.min(samples.length, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = start; j < end; j++) {
      if (samples[j] > peak) peak = samples[j];
    }
    out.push(peak);
  }
  return out;
}

export function waitVideoFrameReady(v, timeoutMs = 1500) {
  if (!v) return Promise.resolve(false);
  if (v.readyState >= 2 && !v.seeking && v.videoWidth > 0 && v.videoHeight > 0) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeEventListener("seeked", onReady);
      v.removeEventListener("loadeddata", onReady);
      v.removeEventListener("canplay", onReady);
      resolve(Boolean(v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0));
    };
    const onReady = () => {
      if (v.readyState >= 2 && !v.seeking && v.videoWidth > 0 && v.videoHeight > 0) finish();
    };
    v.addEventListener("seeked", onReady);
    v.addEventListener("loadeddata", onReady);
    v.addEventListener("canplay", onReady);
    timer = setTimeout(finish, timeoutMs);
  });
}

async function renderReelDiffFrame() {
  if (reelCompare.mode !== "diff") return;
  const main = document.getElementById("reelPlayer");
  const prev = document.getElementById("reelPrevPlayer");
  const canvas = document.getElementById("reelDiffCanvas");
  if (!main || !prev || !canvas) return;
  const seq = ++diffRenderSeq;
  if (prev.preload !== "auto") prev.preload = "auto";
  const targetTime = clampPrevTime(prev, main.currentTime || 0);
  if (Math.abs((prev.currentTime || 0) - targetTime) > 0.015) {
    try { prev.currentTime = targetTime; } catch {}
  }
  const [mainOk, prevOk] = await Promise.all([
    waitVideoFrameReady(main),
    waitVideoFrameReady(prev),
  ]);
  if (seq !== diffRenderSeq || reelCompare.mode !== "diff") return;
  if (!mainOk || !prevOk) return;
  const srcW = main.videoWidth || prev.videoWidth;
  const srcH = main.videoHeight || prev.videoHeight;
  if (!srcW || !srcH) return;
  const scale = srcW > 960 ? 960 / srcW : 1;
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  if (!diffOffMain) diffOffMain = document.createElement("canvas");
  if (!diffOffPrev) diffOffPrev = document.createElement("canvas");
  if (diffOffMain.width !== w || diffOffMain.height !== h) {
    diffOffMain.width = w;
    diffOffMain.height = h;
  }
  if (diffOffPrev.width !== w || diffOffPrev.height !== h) {
    diffOffPrev.width = w;
    diffOffPrev.height = h;
  }
  const ctxMain = diffOffMain.getContext("2d", { willReadFrequently: true });
  const ctxPrev = diffOffPrev.getContext("2d", { willReadFrequently: true });
  const ctxOut = canvas.getContext("2d");
  if (!ctxMain || !ctxPrev || !ctxOut) return;
  try {
    ctxMain.clearRect(0, 0, w, h);
    ctxPrev.clearRect(0, 0, w, h);
    ctxMain.drawImage(main, 0, 0, w, h);
    ctxPrev.drawImage(prev, 0, 0, w, h);
    const dMain = ctxMain.getImageData(0, 0, w, h).data;
    const dPrev = ctxPrev.getImageData(0, 0, w, h).data;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const outImg = ctxOut.createImageData(w, h);
    const out = outImg.data;
    const len = dMain.length;
    for (let i = 0; i < len; i += 4) {
      const r1 = dPrev[i], g1 = dPrev[i + 1], b1 = dPrev[i + 2];
      const r2 = dMain[i], g2 = dMain[i + 1], b2 = dMain[i + 2];
      const delta = Math.abs(r2 - r1) + Math.abs(g2 - g1) + Math.abs(b2 - b1);
      const luma = r2 * 0.299 + g2 * 0.587 + b2 * 0.114;
      if (delta > 28) {
        const t = 0.55 + 0.45 * Math.min(1, (delta - 28) / 120);
        const base = luma * 0.35;
        out[i] = Math.round(base * (1 - t) + 255 * t);
        out[i + 1] = Math.round(base * (1 - t) + 46 * t);
        out[i + 2] = Math.round(base * (1 - t) + 147 * t);
        out[i + 3] = 255;
      } else {
        const mono = Math.round(luma * 0.38);
        out[i] = mono;
        out[i + 1] = mono;
        out[i + 2] = mono;
        out[i + 3] = 255;
      }
    }
    ctxOut.putImageData(outImg, 0, 0);
    diffLastDrawAt = performance.now();
  } catch {}
}

export function scheduleReelDiffRender({ throttleMs = 0 } = {}) {
  if (reelCompare.mode !== "diff") return;
  if (throttleMs > 0 && performance.now() - diffLastDrawAt < throttleMs) return;
  renderReelDiffFrame();
}

export function applyReelCompareUi({ prevRound = 1, curRound = 2, pauseOnDiff = false } = {}) {
  const wrap = document.getElementById("reelPlayerWrap");
  const main = document.getElementById("reelPlayer");
  const prev = document.getElementById("reelPrevPlayer");
  const handle = document.getElementById("reelSplitHandle");
  const canvas = document.getElementById("reelDiffCanvas");
  const bar = document.getElementById("reelCompareBar");
  if (!wrap || !prev) return;

  const mode = reelCompare.mode;
  wrap.dataset.compareMode = mode;
  wrap.dataset.flipBefore = reelCompare.flipShowingBefore ? "1" : "0";
  wrap.style.setProperty("--reel-split", `${reelCompare.splitPct.toFixed(2)}%`);

  prev.hidden = mode === "after";
  if (mode !== "after" && prev.preload !== "auto") prev.preload = "auto";
  if (handle) {
    handle.hidden = mode !== "split";
    handle.setAttribute("aria-valuenow", String(Math.round(reelCompare.splitPct)));
  }
  if (canvas) canvas.hidden = mode !== "diff";

  const tagLeft = document.getElementById("reelCmpTagLeft");
  const tagRight = document.getElementById("reelCmpTagRight");
  const tagFlip = document.getElementById("reelCmpTagFlip");
  if (tagLeft) tagLeft.hidden = mode !== "split";
  if (tagRight) tagRight.hidden = mode !== "split";
  if (tagFlip) {
    tagFlip.hidden = mode !== "flip" && mode !== "diff";
    if (mode === "diff") tagFlip.textContent = `Diff r${prevRound} ↔ r${curRound}`;
    else if (mode === "flip") tagFlip.textContent = reelCompare.flipShowingBefore ? tr("rBeforeClickToSwitch", { prevRound }) : tr("rAfterClickToSwitch", { curRound });
  }

  if (bar) {
    bar.querySelectorAll("[data-reel-cmp]").forEach((btn) => {
      const active = btn.dataset.reelCmp === mode;
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-checked", String(active));
    });
    const flipToggleBtn = bar.querySelector("#btnReelFlipToggle");
    if (mode === "flip") {
      const txt = tr("showingSwitch", { value: reelCompare.flipShowingBefore ? tr("rBefore", { prevRound }) : tr("rAfter", { curRound }) });
      if (flipToggleBtn) {
        flipToggleBtn.textContent = txt;
      } else {
        const lbl = bar.querySelector("#reelCompareRoundLabel");
        if (lbl) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "rcb-btn rcb-flip-btn";
          btn.id = "btnReelFlipToggle";
          btn.title = tr("switchBetweenBeforeRAndAfterR", { prevRound, curRound });
          btn.textContent = txt;
          btn.onclick = (e) => {
            e.stopPropagation();
            reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
            applyReelCompareUi({ prevRound, curRound });
          };
          lbl.replaceWith(btn);
        }
      }
    } else if (flipToggleBtn) {
      const span = document.createElement("span");
      span.className = "rcb-round mono";
      span.id = "reelCompareRoundLabel";
      span.textContent = `r${prevRound} ↔ r${curRound}`;
      flipToggleBtn.replaceWith(span);
    }
  }

  if (!main) return;
  if (mode === "after") {
    if (!prev.paused) prev.pause();
    return;
  }
  prev.playbackRate = main.playbackRate || ui.reelSpeed || 1;
  if (mode === "diff") {
    if (pauseOnDiff) {
      pauseVideoSilently(main);
      if (!prev.paused) prev.pause();
    } else if (main.paused && !prev.paused) {
      prev.pause();
    }
    syncPrevPlayerTime(main.currentTime || 0, { force: true });
    scheduleReelDiffRender();
    return;
  }
  syncPrevPlayerTime(main.currentTime || 0, { force: true });
  if (!main.paused) {
    prev.play().catch(() => {});
  } else if (!prev.paused) {
    prev.pause();
  }
}
