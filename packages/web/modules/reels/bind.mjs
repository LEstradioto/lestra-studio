import { bucketOf } from "../../core/buckets.mjs";
import { renderAll } from "../../core/runtime.mjs";
import { t as tr, tCount as trCount } from "../../core/i18n.mjs";
// Event wiring for the rendered Vídeos view: players, compare controls, notes drawer and resize.
import { STATUS_LABEL, esc, toast, ui } from "../../core/context.mjs";
import { undoLast } from "../../core/undo.mjs";
import { exitUpdatesQueue } from "../../core/updates-queue.mjs";
import { openCommandPalette } from "../../shell/command-palette.mjs";
import {
  bindFilmstripInteractions, bindStripDots, clearStripPeekTimer, hideFsHoverCard, setBucketFilter,
  syncStripClasses, toggleModeStrip,
} from "../../ui/filmstrip.mjs";
import { openHistoryModal } from "../../ui/history.mjs";
import { ic } from "../../ui/icons.mjs";
import { attachTextVoiceAnnotations } from "../../ui/text-annotations.mjs";
import { bindToolRailTrigger, setToolsOpen } from "../../ui/tool-rail.mjs";
import { getHoldPlaybackRate } from "../../ui/video-hold-speed.mjs";
import {
  applyReelCompareUi, reelCompare, scheduleReelDiffRender, syncPrevPlayerTime, syncReelHeatBarWidth,
  syncReelHeatPlayhead,
} from "./compare.mjs";
import { closeFrameAnnotator, openReelFrameAnnotator } from "./frame-annotator.mjs";
import { mountReelDraw } from "./inline-draw.mjs";
import {
  ensureReelLiveNoteBound, finalizeReelLiveNote, flushActiveReelNoteAutoSave, flushPendingReelStateIfSafe,
  openReelLiveNoteTimePin, reelLiveNote, scheduleReelNoteAutoSave, setReelDrawer, syncReelLiveTimeChip,
} from "./live-note.mjs";
import {
  openReelLiveNoteForAdjust, cycleReelSpeed, decideReel, filteredReels, gotoReel, seekReel,
  startReelVoiceDictationWithAdjust, stepReelFrame, toggleReelPlay,
} from "./playback.mjs";
import { bindReelReview, postReelComposer, syncNoteStrip, syncShapesOverlay, syncTranscriptActive } from "./review-bind.mjs";
import { buildReelStripFramesHtml, classifyVideoAspect, mediaRel, reelAspectCache } from "./view.mjs";

let reelResizeBound = false;
let reelPointerBound = false;
let reelPointerDown = false;
let pendingBlurFlush = false;

function ensureReelPointerTracking() {
  if (reelPointerBound) return;
  reelPointerBound = true;
  document.addEventListener("pointerdown", () => { reelPointerDown = true; }, true);
  const onRelease = () => {
    reelPointerDown = false;
    if (pendingBlurFlush) {
      pendingBlurFlush = false;
      setTimeout(() => {
        if (document.activeElement?.id !== "reelNoteInput") {
          flushPendingReelStateIfSafe();
        }
      }, 0);
    }
  };
  window.addEventListener("pointerup", onRelease, true);
  window.addEventListener("pointercancel", onRelease, true);
}

function scheduleBlurPendingFlush() {
  const run = () => {
    pendingBlurFlush = false;
    if (document.activeElement?.id !== "reelNoteInput") {
      flushPendingReelStateIfSafe();
    }
  };
  if (reelPointerDown) {
    pendingBlurFlush = true;
    return;
  }
  setTimeout(run, 0);
}

export function bindReels(proj) {
  ensureReelPointerTracking();
  const main = document.getElementById("main");
  const media = (f) => mediaRel(proj.id, f);
  const toggleReelStrip = (e) => { e?.stopPropagation?.(); toggleModeStrip("reels"); };
  document.getElementById("btnReelCounter")?.addEventListener("click", toggleReelStrip);
  document.getElementById("reelTitleBtn")?.addEventListener("click", toggleReelStrip);
  document.getElementById("chipActiveReelFilter")?.addEventListener("click", (e) => { e.stopPropagation(); setBucketFilter("reels", "active"); });
  document.getElementById("btnShowOutReels")?.addEventListener("click", () => setBucketFilter("reels", "out"));
  document.getElementById("btnResetReelFilter")?.addEventListener("click", () => setBucketFilter("reels", "active"));
  document.getElementById("btnOpenHistoryReels")?.addEventListener("click", () => openHistoryModal({ tab: "archived" }));
  document.getElementById("btnCloseReelDrawer")?.addEventListener("click", () => setReelDrawer(false));

  bindFilmstripInteractions("reels", {
    drawerId: "reelStripDrawer",
    trackId: "reelStripTrack",
    pinBtnId: "btnPinReelStrip",
    closeBtnId: "btnCloseReelStrip",
    onHoverHtml: (tile) => {
      const r = (proj.reels || []).find((x) => x.id === tile.dataset.reel);
      if (!r) return "";
      const bkt = bucketOf("reels", r, { proj });
      const nAnns = (proj.annotations || []).filter((a) => a.targetType === "reel" && a.targetId === r.id && a.status === "open").length;
      return `<div class="fhc-reel-row">
        ${r.thumbReady ? `<div class="fhc-poster"><img src="${media(r.thumbnail)}" alt=""></div>` : ""}
        <div class="fhc-meta">
          <div class="fhc-sub"><span class="dot ${bkt}"></span><span class="mono">${esc(r.id)}</span><span>· ${esc(STATUS_LABEL[r.status] || r.status)}</span><span>· ${r.durationSec || 30}s</span>${r.unread ? `<span style="color:var(--st-unread)">${tr("rNew", { value: r.round || 1 })}</span>` : ""}</div>
          <div class="fhc-title">${esc(r.title)}</div>
          ${r.hook ? `<div class="fhc-desc">${esc(r.hook)}</div>` : ""}
          ${nAnns ? `<div class="fhc-sub" style="color:var(--st-warn)">${trCount("openNote", { count: nAnns })}</div>` : ""}
        </div>
      </div>`;
    },
  });

  bindStripDots("reels", (nextIdx) => {
    const list = filteredReels(proj);
    const target = list[nextIdx];
    if (!target || target.id === ui.reelId) return;
    hideFsHoverCard();
    closeFrameAnnotator({ skipPendingFlush: true });
    exitUpdatesQueue({ silent: true });
    ui.pinnedInFilter.reels = null;
    finalizeReelLiveNote({ clearInput: true });
    ui.reelId = target.id;
    ui.reelTimeCursor = -1;
    renderAll();
  });

  const player = () => document.getElementById("reelPlayer");
  main.querySelectorAll("[data-reel]").forEach((b) => {
    b.onclick = () => {
      const same = b.dataset.reel === ui.reelId;
      hideFsHoverCard();
      if (!ui.stripPinned.reels) ui.stripOpen.reels = false;
      ui.stripPeek.reels = false;
      clearStripPeekTimer("reels");
      if (same) { syncStripClasses("reels"); return; }
      exitUpdatesQueue({ silent: true });
      closeFrameAnnotator({ skipPendingFlush: true });
      ui.pinnedInFilter.reels = null;
      finalizeReelLiveNote({ clearInput: true });
      ui.reelId = b.dataset.reel;
      ui.reelTimeCursor = -1;
      renderAll();
    };
  });
  main.querySelectorAll("[data-reel-nav]").forEach((b) => {
    b.onclick = () => gotoReel(Number(b.dataset.reelNav));
  });
  document.getElementById("btnReelPlay")?.addEventListener("click", toggleReelPlay);
  document.getElementById("btnReelSpeed")?.addEventListener("click", cycleReelSpeed);
  document.getElementById("btnReelFramePrev")?.addEventListener("click", () => stepReelFrame(-1));
  document.getElementById("btnReelFrameNext")?.addEventListener("click", () => stepReelFrame(1));
  bindToolRailTrigger();
  document.getElementById("btnReelRailCmd")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setToolsOpen(false);
    openCommandPalette("commands");
  });
  main.querySelectorAll("[data-rtab]").forEach((b) => {
    b.onclick = () => {
      flushActiveReelNoteAutoSave();
      ui.reelTab = b.dataset.rtab;
      renderAll();
    };
  });
  const bindJumpButtons = (root) => {
    root?.querySelectorAll("[data-jump]").forEach((b) => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const v = player();
        if (!v) return;
        const t = Number(b.dataset.jump);
        if (!Number.isFinite(t)) return;
        if (reelCompare.mode === "diff") {
          v.pause();
          const prev = document.getElementById("reelPrevPlayer");
          if (prev && !prev.paused) prev.pause();
          v.currentTime = t;
          syncPrevPlayerTime(t, { force: true });
          syncReelLiveTimeChip();
          syncReelHeatPlayhead(t);
          scheduleReelDiffRender();
        } else {
          v.currentTime = t;
          syncPrevPlayerTime(t, { force: true });
          syncReelLiveTimeChip();
          syncReelHeatPlayhead(t);
          v.play().catch(() => {});
        }
      };
    });
  };
  bindJumpButtons(main);

  const pv = player();
  const prevV = document.getElementById("reelPrevPlayer");
  const cmpBar = document.getElementById("reelCompareBar");
  const activeReelObj = (proj.reels || []).find((r) => r.id === ui.reelId) || null;
  const curRound = Number(cmpBar?.dataset?.curRound) || Math.max(1, Number(activeReelObj?.round || 2));
  const prevRound = Number(cmpBar?.dataset?.prevRound) || (Number.isFinite(Number(activeReelObj?.previousRound)) && Number(activeReelObj.previousRound) > 0 ? Number(activeReelObj.previousRound) : Math.max(1, curRound - 1));

  const syncPlayBtn = () => {
    const btn = document.getElementById("btnReelPlay");
    if (!btn || !pv) return;
    const icWrap = btn.querySelector(".tr-ic");
    if (icWrap) icWrap.innerHTML = ic(pv.paused ? "play" : "pause");
    const lbl = btn.querySelector(".tr-lbl");
    if (lbl) lbl.textContent = pv.paused ? tr("play") : tr("pause");
    btn.dataset.tip = pv.paused ? tr("play") : tr("pause");
    btn.title = pv.paused ? tr("playSpace") : tr("pauseSpace");
    btn.setAttribute("aria-label", pv.paused ? tr("playVideo") : tr("pauseVideo"));
  };
  if (pv) {
    const applyVideoAspect = () => {
      if (!pv.videoWidth || !pv.videoHeight) return;
      const info = classifyVideoAspect(pv.videoWidth, pv.videoHeight);
      if (!info) return;
      const key = `${proj.id}::${pv.dataset.reelId || ui.reelId}::${pv.dataset.mediaSrc || pv.dataset.src || ""}`;
      reelAspectCache.set(key, info);
      const wrap = pv.closest(".player") || document.getElementById("reelPlayerWrap");
      if (wrap) {
        wrap.classList.remove("landscape", "square", "portrait");
        wrap.classList.add(info.shape);
        wrap.style.setProperty("--vid-ar", info.arCss);
      }
      for (const id of ["reelHeatBar"]) {
        const bar = document.getElementById(id);
        if (!bar) continue;
        bar.classList.remove("landscape", "square", "portrait");
        bar.classList.add(info.shape);
      }
      requestAnimationFrame(syncReelHeatBarWidth);
    };
    pv.playbackRate = getHoldPlaybackRate(pv) ?? ui.reelSpeed;
    pv.onloadedmetadata = () => {
      pv.playbackRate = getHoldPlaybackRate(pv) ?? ui.reelSpeed;
      applyVideoAspect();
      syncReelHeatPlayhead();
      syncNoteStrip();
      if (reelCompare.mode === "diff") scheduleReelDiffRender();
    };
    if (pv.videoWidth > 0 && pv.videoHeight > 0) {
      applyVideoAspect();
    } else {
      requestAnimationFrame(syncReelHeatBarWidth);
    }
    pv.ontimeupdate = () => {
      syncReelLiveTimeChip();
      syncReelHeatPlayhead();
      syncNoteStrip();
      syncTranscriptActive(pv.currentTime || 0);
      if (prevV && reelCompare.mode !== "after") {
        syncPrevPlayerTime(pv.currentTime || 0);
        if (reelCompare.mode === "diff") scheduleReelDiffRender({ throttleMs: 120 });
      }
    };
    pv.onplay = () => {
      if (ui.reelDrawing) {
        // Shapes belong to the paused frame; playing would slide the picture out from under them.
        pv.pause();
        toast(tr("finishDrawingToPlay"));
        return;
      }
      syncShapesOverlay();
      pv.playbackRate = getHoldPlaybackRate(pv) ?? ui.reelSpeed;
      if (reelLiveNote.annId) finalizeReelLiveNote({ clearInput: true });
      const activeTa = document.getElementById("reelNoteInput");
      if (activeTa && document.activeElement === activeTa) activeTa.blur();
      syncPlayBtn();
      if (prevV && reelCompare.mode !== "after") {
        prevV.playbackRate = pv.playbackRate;
        syncPrevPlayerTime(pv.currentTime || 0);
        prevV.play().catch(() => {});
      }
    };
    pv.onpause = () => {
      syncPlayBtn();
      syncReelLiveTimeChip();
      if (prevV && !prevV.paused) prevV.pause();
      if (prevV && reelCompare.mode !== "after") {
        syncPrevPlayerTime(pv.currentTime || 0, { force: true });
        if (reelCompare.mode === "diff") scheduleReelDiffRender();
      }
    };
    pv.onseeking = () => {
      syncReelHeatPlayhead();
      syncNoteStrip();
      if (prevV && reelCompare.mode !== "after") {
        syncPrevPlayerTime(pv.currentTime || 0, { force: true });
      }
    };
    pv.onseeked = () => {
      if (!ui.reelDrawing && reelLiveNote.created && !document.activeElement?.isSameNode?.(document.getElementById("reelNoteInput"))) {
        finalizeReelLiveNote({ clearInput: true });
      }
      syncShapesOverlay();
      syncTranscriptActive(pv.currentTime || 0);
      syncReelLiveTimeChip();
      syncReelHeatPlayhead();
      if (prevV && reelCompare.mode !== "after") {
        syncPrevPlayerTime(pv.currentTime || 0, { force: true });
        if (reelCompare.mode === "diff") scheduleReelDiffRender();
      }
    };
    pv.onratechange = () => {
      if (prevV) prevV.playbackRate = pv.playbackRate;
    };
    syncPlayBtn();
    syncReelLiveTimeChip();
    syncReelHeatPlayhead();
  }

  if (prevV) {
    prevV.onloadedmetadata = () => {
      if (!pv) return;
      prevV.playbackRate = pv.playbackRate || ui.reelSpeed || 1;
      if (reelCompare.mode !== "after") {
        syncPrevPlayerTime(pv.currentTime || 0, { force: true });
        if (!pv.paused) prevV.play().catch(() => {});
        else if (reelCompare.mode === "diff") scheduleReelDiffRender();
      }
    };
    prevV.onloadeddata = () => {
      if (reelCompare.mode === "diff") scheduleReelDiffRender();
    };
    prevV.onseeked = () => {
      if (reelCompare.mode === "diff") scheduleReelDiffRender();
    };
    if (reelCompare.mode !== "after") {
      applyReelCompareUi({ prevRound, curRound, pauseOnDiff: false });
    }
  }

  if (cmpBar) {
    let flipHoldDownAt = 0;
    let flipHoldActive = false;
    let flipSkipNextClick = false;
    cmpBar.querySelectorAll("[data-reel-cmp]").forEach((btn) => {
      const targetMode = btn.dataset.reelCmp;
      if (targetMode === "flip") {
        btn.addEventListener("pointerdown", (ev) => {
          if (ev.button && ev.button !== 0) return;
          if (reelCompare.mode === "flip") {
            flipHoldDownAt = performance.now();
            flipHoldActive = true;
            reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
            applyReelCompareUi({ prevRound, curRound });
            try { btn.setPointerCapture(ev.pointerId); } catch {}
          }
        });
        const endFlipHold = (ev) => {
          if (!flipHoldActive) return;
          flipHoldActive = false;
          try { if (btn.hasPointerCapture(ev.pointerId)) btn.releasePointerCapture(ev.pointerId); } catch {}
          const isCancel = ev.type === "pointercancel";
          const heldMs = performance.now() - flipHoldDownAt;
          if ((isCancel || heldMs >= 220) && reelCompare.mode === "flip") {
            reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
            applyReelCompareUi({ prevRound, curRound });
          }
          flipSkipNextClick = !isCancel;
        };
        btn.addEventListener("pointerup", endFlipHold);
        btn.addEventListener("pointercancel", endFlipHold);
      }
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (targetMode === "flip" && flipSkipNextClick) {
          flipSkipNextClick = false;
          return;
        }
        if (targetMode === "flip") {
          if (reelCompare.mode === "flip") {
            reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
          } else {
            reelCompare.mode = "flip";
            reelCompare.flipShowingBefore = true;
          }
          applyReelCompareUi({ prevRound, curRound });
          return;
        }
        reelCompare.mode = targetMode;
        if (targetMode !== "flip") reelCompare.flipShowingBefore = false;
        applyReelCompareUi({ prevRound, curRound, pauseOnDiff: targetMode === "diff" });
      });
    });
  }

  document.getElementById("btnReelFlipToggle")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (reelCompare.mode !== "flip") return;
    reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
    applyReelCompareUi({ prevRound, curRound });
  });
  document.getElementById("reelCmpTagFlip")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (reelCompare.mode !== "flip") return;
    reelCompare.flipShowingBefore = !reelCompare.flipShowingBefore;
    applyReelCompareUi({ prevRound, curRound });
  });

  const splitHandle = document.getElementById("reelSplitHandle");
  const playerWrap = document.getElementById("reelPlayerWrap");
  if (splitHandle && playerWrap) {
    let splitDragging = false;
    const setSplitPct = (pct) => {
      const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
      reelCompare.splitPct = clamped;
      playerWrap.style.setProperty("--reel-split", `${clamped.toFixed(2)}%`);
      splitHandle.setAttribute("aria-valuenow", String(Math.round(clamped)));
    };
    const updateSplitFromX = (clientX) => {
      const rect = playerWrap.getBoundingClientRect();
      if (!rect.width) return;
      setSplitPct(((clientX - rect.left) / rect.width) * 100);
    };
    splitHandle.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      splitDragging = true;
      splitHandle.classList.add("dragging");
      try { splitHandle.setPointerCapture(ev.pointerId); } catch {}
      updateSplitFromX(ev.clientX);
    });
    splitHandle.addEventListener("pointermove", (ev) => {
      if (!splitDragging) return;
      updateSplitFromX(ev.clientX);
    });
    const endSplitDrag = (ev) => {
      if (!splitDragging) return;
      splitDragging = false;
      splitHandle.classList.remove("dragging");
      try { if (splitHandle.hasPointerCapture(ev.pointerId)) splitHandle.releasePointerCapture(ev.pointerId); } catch {}
    };
    splitHandle.addEventListener("pointerup", endSplitDrag);
    splitHandle.addEventListener("pointercancel", endSplitDrag);
    splitHandle.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        ev.stopPropagation();
        setSplitPct(reelCompare.splitPct - (ev.shiftKey ? 10 : 2));
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        ev.stopPropagation();
        setSplitPct(reelCompare.splitPct + (ev.shiftKey ? 10 : 2));
      } else if (ev.key === "Home") {
        ev.preventDefault();
        ev.stopPropagation();
        setSplitPct(0);
      } else if (ev.key === "End") {
        ev.preventDefault();
        ev.stopPropagation();
        setSplitPct(100);
      }
    });
  }

  const heatBar = document.getElementById("reelHeatBar");
  if (heatBar && pv) {
    let heatDragging = false;
    const seekFromClientX = (clientX) => {
      const rect = heatBar.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const attrDur = Number(heatBar.dataset.duration || 0);
      const vDur = Number.isFinite(pv.duration) && pv.duration > 0 ? pv.duration : 0;
      const dur = attrDur > 0 ? attrDur : vDur;
      if (dur <= 0) return;
      const target = ratio * dur;
      pv.currentTime = target;
      syncPrevPlayerTime(target, { force: true });
      syncReelLiveTimeChip();
      syncReelHeatPlayhead(target);
      if (reelCompare.mode === "diff") scheduleReelDiffRender({ throttleMs: 80 });
    };
    heatBar.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      heatDragging = true;
      heatBar.classList.add("scrubbing");
      try { heatBar.setPointerCapture(ev.pointerId); } catch {}
      seekFromClientX(ev.clientX);
    });
    heatBar.addEventListener("pointermove", (ev) => {
      if (!heatDragging) return;
      seekFromClientX(ev.clientX);
    });
    const endHeatDrag = (ev) => {
      if (!heatDragging) return;
      heatDragging = false;
      heatBar.classList.remove("scrubbing");
      try { if (heatBar.hasPointerCapture(ev.pointerId)) heatBar.releasePointerCapture(ev.pointerId); } catch {}
      if (reelCompare.mode === "diff") scheduleReelDiffRender();
    };
    heatBar.addEventListener("pointerup", endHeatDrag);
    heatBar.addEventListener("pointercancel", endHeatDrag);
    heatBar.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        ev.stopPropagation();
        seekReel(ev.shiftKey ? -2 : -0.5);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        ev.stopPropagation();
        seekReel(ev.shiftKey ? 2 : 0.5);
      }
    });
    if (!reelResizeBound) {
      reelResizeBound = true;
      window.addEventListener("resize", syncReelHeatBarWidth, { passive: true });
    }
    requestAnimationFrame(syncReelHeatBarWidth);
  }

  const stripToggle = document.getElementById("btnReelStripToggle");
  if (stripToggle && activeReelObj) {
    const stripFrames = Array.isArray(activeReelObj.videoDiff?.stripFrames)
      ? activeReelObj.videoDiff.stripFrames.filter((f) => f && f.file && Number.isFinite(Number(f.t)))
      : [];
    stripToggle.addEventListener("click", (ev) => {
      ev.stopPropagation();
      reelCompare.stripFramesOpen = !reelCompare.stripFramesOpen;
      stripToggle.classList.toggle("on", reelCompare.stripFramesOpen);
      stripToggle.setAttribute("aria-expanded", String(reelCompare.stripFramesOpen));
      const existing = document.getElementById("reelStripFrames");
      if (reelCompare.stripFramesOpen) {
        if (!existing && stripFrames.length) {
          const anchor = document.getElementById("reelHeatBar") || document.getElementById("reelUnder");
          const html = buildReelStripFramesHtml(proj.id, stripFrames);
          if (anchor && html) {
            anchor.insertAdjacentHTML("afterend", html);
            bindJumpButtons(document.getElementById("reelStripFrames"));
          }
        }
      } else if (existing) {
        existing.remove();
      }
      requestAnimationFrame(syncReelHeatBarWidth);
    });
  }

  const noteTa = document.getElementById("reelNoteInput");
  if (noteTa) {
    if (!Object.prototype.hasOwnProperty.call(noteTa.dataset, "focusBaseline")) {
      noteTa.dataset.focusBaseline = noteTa.value;
      noteTa.dataset.editedSinceFocus = "0";
    }
    noteTa.onfocus = () => {
      if (noteTa.dataset.preservingDom) return;
      noteTa.dataset.focusBaseline = noteTa.value;
      noteTa.dataset.editedSinceFocus = "0";
    };
    noteTa.oninput = (e) => {
      noteTa.dataset.editedSinceFocus = noteTa.value === (noteTa.dataset.focusBaseline ?? "") ? "0" : "1";
      scheduleReelNoteAutoSave(e.target.value);
    };
    noteTa.onblur = () => {
      if (noteTa.dataset.preservingDom || noteTa.dataset.finalizingBlur) return;
      const flushed = flushActiveReelNoteAutoSave();
      if (!flushed) scheduleBlurPendingFlush();
    };
    noteTa.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        postReelComposer();
      }
    };
  }
  document.getElementById("btnVoiceReel")?.addEventListener("click", () => startReelVoiceDictationWithAdjust());
  document.getElementById("btnDictateReelNote")?.addEventListener("click", () => startReelVoiceDictationWithAdjust());
  document.getElementById("btnReelAnnotateFrame")?.addEventListener("click", () => openReelFrameAnnotator());
  document.getElementById("btnReelAdjust")?.addEventListener("click", () => openReelLiveNoteForAdjust().catch((e) => toast(e.message)));
  document.getElementById("btnReelTimePin")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setToolsOpen(false);
    openReelLiveNoteTimePin();
  });
  document.getElementById("btnReelInfo")?.addEventListener("click", () => setReelDrawer(!ui.reelPanelOpen));
  document.getElementById("btnUndoReel")?.addEventListener("click", () => undoLast("reels"));
  main.querySelectorAll("[data-reel-st]").forEach((b) => {
    b.onclick = () => {
      if (b.id === "btnReelFinal") setToolsOpen(false);
      decideReel(b.dataset.reelSt).catch((e) => toast(e.message));
    };
  });
  main.querySelectorAll("[data-reel-edit]").forEach((card) => {
    card.addEventListener("click", (ev) => {
      if (ev.target.closest("button, a, audio, textarea, .rn-replies, .rn-reply-form")) return;
      const ann = (proj.annotations || []).find((a) => a.id === card.dataset.reelEdit);
      if (!ann || ui.reelDrawing) return;
      flushActiveReelNoteAutoSave();
      const v = player();
      if (v && ann.timeSec !== null && ann.timeSec !== undefined) {
        v.pause();
        const prev = document.getElementById("reelPrevPlayer");
        if (prev && !prev.paused) prev.pause();
        const t = Number(ann.timeSec);
        v.currentTime = t;
        syncPrevPlayerTime(t, { force: true });
        syncReelHeatPlayhead(t);
        if (reelCompare.mode === "diff") scheduleReelDiffRender();
      }
      ensureReelLiveNoteBound(proj, { pauseVideo: true, existingAnn: ann });
      const ta = document.getElementById("reelNoteInput");
      if (ta) {
        ta.value = ann.text || "";
        ta.focus();
      }
      renderAll();
    });
  });
  const scriptEl = document.getElementById("reelScriptBody");
  const scriptVa = document.getElementById("reelScriptVa");
  if (scriptEl && scriptVa) {
    const activeReel = (proj.reels || []).find((r) => r.id === ui.reelId) || null;
    const anns = (proj.annotations || []).filter((a) => a.targetType === "reel" && a.targetId === ui.reelId && a.quote);
    attachTextVoiceAnnotations({
      rootEl: scriptEl,
      layerEl: scriptVa,
      proj,
      targetType: "reel",
      targetId: ui.reelId,
      rawBody: activeReel?.script || "",
      annotations: anns,
      sourceMeta: { sourceThreadId: activeReel?.sourceThreadId || "", callbackUrl: activeReel?.callbackUrl || "" },
    });
  }
  bindReelReview(proj);
  mountReelDraw(proj);
}
