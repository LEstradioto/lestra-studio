import { applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// The reel live note: timed note autosave, Enter/Shift+C time-pin note, the notes drawer and voice dictation into the note.
import {
  apiUrl, clearDraft, currentProject, fmtSec, getDraft, makeClientAnnId, projPath, registerDraftBaseline, req,
  runtime, send, setDraft, toast, toggleInstantNoAnim, ui,
} from "../../core/context.mjs";
import { pushAnnotationUndo } from "../../ui/annotations.mjs";
import { notifyRecContextChange } from "../../ui/recorder/telemetry.mjs";
import { startVoiceDictation } from "../../ui/voice.mjs";
import { fmtTimecode, noteVersion, reelFps, reelReview } from "./review-state.mjs";

export function flushActiveVaTextNoteAutoSave(opts = {}) {
  if (typeof runtime.activeVaTextNoteFlusher === "function") {
    try { runtime.activeVaTextNoteFlusher(opts); } catch {}
  }
}

/** Forget cached persistence metadata for a deleted or undone reel annotation. */
export function forgetReelAnnotationCache(annId) {
  if (!annId) return;
  createdAnnIds.delete(annId);
  lastSavedTextByAnnId.delete(annId);
  queuedTextByAnnId.delete(annId);
  forceApplyAnnIds.delete(annId);
}

/** Record server-known text for an annotation after Undo restores or reverts it. */
export function rememberReelAnnotationCache(annId, text) {
  if (!annId) return;
  createdAnnIds.add(annId);
  lastSavedTextByAnnId.set(annId, String(text ?? ""));
}

/** After undoing a note the live editor still holds, resync it and its cache to the restored server text. */
function syncLiveNoteAfterUndo(projectId, annId, restoredText) {
  return () => {
    if (restoredText === null) forgetReelAnnotationCache(annId);
    else rememberReelAnnotationCache(annId, restoredText);
    if (reelLiveNote.annId !== annId) return;
    const ta = document.getElementById("reelNoteInput");
    if (restoredText === null) {
      resetReelLiveNoteState();
      if (ta) {
        ta.value = "";
        ta.dataset.focusBaseline = "";
        ta.dataset.editedSinceFocus = "0";
        if (document.activeElement === ta) ta.blur();
      }
      return;
    }
    reelLiveNote.created = true;
    reelLiveNote.lastSavedText = restoredText;
    reelLiveNote.dirty = false;
    if (ta) {
      ta.value = restoredText;
      ta.dataset.focusBaseline = restoredText;
      ta.dataset.editedSinceFocus = "0";
    }
    registerDraftBaseline(`reel:${projectId}::${reelLiveNote.reelId}`, restoredText);
  };
}

export const reelLiveNote = {
  projectId: "",
  reelId: "",
  annId: null,
  timeSec: null,
  created: false,
  lastSavedText: "",
  dirty: false,
  seq: 0,
  timer: null,
  source: "text",
};

const forceApplyAnnIds = new Set();
const createdAnnIds = new Set();
const saveChainsByAnnId = new Map();
const lastSavedTextByAnnId = new Map();
const queuedTextByAnnId = new Map();

function isSameDisplayedReelVersion(nextState, projId, reelId) {
  const disp = runtime.displayedReview;
  if (!disp || disp.id !== reelId) return false;
  const nextProj = (nextState?.projects || []).find((p) => p.id === projId);
  const nextReel = (nextProj?.reels || []).find((r) => r.id === reelId);
  if (!nextReel) return false;
  return (nextReel.contentHash || "") === (disp.contentHash || "") && (nextReel.round ?? 1) === (disp.round ?? 1);
}

export function resetReelLiveNoteState() {
  clearTimeout(reelLiveNote.timer);
  reelLiveNote.timer = null;
  reelLiveNote.seq += 1;
  reelLiveNote.annId = null;
  reelLiveNote.timeSec = null;
  reelLiveNote.created = false;
  reelLiveNote.lastSavedText = "";
  reelLiveNote.dirty = false;
  reelLiveNote.source = "text";
}

export function setReelSaveState(kind, label) {
  const el = document.getElementById("reelSaveState");
  if (!el) return;
  el.className = `save-state ${kind || ""}`.trim();
  el.textContent = label || "";
}

function activeReel() {
  return (currentProject()?.reels || []).find((r) => r.id === ui.reelId) || null;
}

/** Version and frame-rate tags for a new note, sent only when the reel declares them. */
export function reelNoteTags(reel = activeReel()) {
  const version = noteVersion(reel);
  return {
    ...(version ? { reelVersion: version } : {}),
    ...(reel?.fps ? { timecodeFps: reelFps(reel) } : {}),
  };
}

/** True while the composer writes a general note: bound to one with no time, or set to General before typing. */
export function isReelNoteGeneral() {
  const bound = Boolean(reelLiveNote.annId && reelLiveNote.reelId === ui.reelId);
  return bound ? reelLiveNote.timeSec === null && !ui.reelDrawing : reelReview.general && !ui.reelDrawing;
}

/** Keep every time readout in step with the playhead: composer pill, rail pin and the player quick bar. */
export function syncReelLiveTimeChip() {
  const v = document.getElementById("reelPlayer");
  const now = v ? Number(v.currentTime || 0) : 0;
  const pinned = reelLiveNote.timeSec !== null && !ui.reelDrawing;
  const t = pinned ? reelLiveNote.timeSec : now;
  const fps = reelFps(activeReel());
  const general = isReelNoteGeneral();
  const chip = document.getElementById("reelLiveTime");
  if (chip) chip.textContent = general ? tr("addTime") : `@${fmtTimecode(t, fps)}`;
  const timeBtn = document.getElementById("btnReelNoteTime");
  if (timeBtn) {
    timeBtn.classList.toggle("on", !general);
    timeBtn.setAttribute("aria-pressed", String(!general));
    timeBtn.title = general ? tr("addTimeHint") : tr("retimeHint");
    document.getElementById("btnReelNoteGeneral")?.classList.toggle("on", general);
    document.getElementById("btnReelNoteGeneral")?.setAttribute("aria-pressed", String(general));
  }
  const dockPin = document.getElementById("reelDockPinTime");
  if (dockPin) dockPin.textContent = `@${fmtSec(t)}`;
  const quick = document.getElementById("reelQuickTc");
  if (quick) quick.textContent = fmtTimecode(now, fps);
  const commentAt = document.getElementById("reelCommentAtTime");
  if (commentAt) commentAt.textContent = fmtSec(now);
}

/** Wait for a note's queued autosaves, so a follow-up write lands after them. */
export function settleReelNoteSaves(annId) {
  clearTimeout(reelLiveNote.timer);
  reelLiveNote.timer = null;
  return (saveChainsByAnnId.get(annId) || Promise.resolve()).catch(() => {});
}

/** Switch the composer between a general note and one pinned to the playhead ("refresh" re-pins it to now). */
export async function setReelNoteTime(kind) {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  const v = document.getElementById("reelPlayer");
  const now = v ? Math.round(Number(v.currentTime || 0) * 100) / 100 : null;
  const nextTime = kind === "general" ? null : now;
  reelReview.general = kind === "general" || now === null;
  if (kind !== "general" && v && !v.paused) v.pause();
  const annId = reelLiveNote.annId;
  if (annId && reelLiveNote.reelId === ui.reelId) {
    reelLiveNote.timeSec = nextTime;
    if (reelLiveNote.created || createdAnnIds.has(annId)) {
      await settleReelNoteSaves(annId);
      try {
        const res = await send(projPath(proj, `/annotations/${encodeURIComponent(annId)}`), "PATCH", { timeSec: nextTime });
        if (res?.state) applyState(res.state);
      } catch (err) {
        toast(err.message || tr("couldNotSave"));
      }
    }
  }
  syncReelLiveTimeChip();
}

export function ensureReelLiveNoteBound(proj, { pauseVideo = true, forcedTimeSec = undefined, existingAnn = null } = {}) {
  const v = document.getElementById("reelPlayer");
  if (pauseVideo && v && !v.paused) v.pause();
  if (existingAnn) {
    reelLiveNote.projectId = proj.id;
    reelLiveNote.reelId = ui.reelId;
    reelLiveNote.annId = existingAnn.id;
    reelLiveNote.timeSec = existingAnn.timeSec !== null && existingAnn.timeSec !== undefined ? Number(existingAnn.timeSec) : null;
    reelLiveNote.created = true;
    reelLiveNote.lastSavedText = existingAnn.text || "";
    createdAnnIds.add(existingAnn.id);
    lastSavedTextByAnnId.set(existingAnn.id, reelLiveNote.lastSavedText);
    reelLiveNote.dirty = false;
    reelLiveNote.source = existingAnn.source || "text";
    syncReelLiveTimeChip();
    return;
  }
  if (!reelLiveNote.annId || reelLiveNote.projectId !== proj.id || reelLiveNote.reelId !== ui.reelId) {
    reelLiveNote.projectId = proj.id;
    reelLiveNote.reelId = ui.reelId;
    reelLiveNote.annId = makeClientAnnId();
    if (forcedTimeSec !== undefined && forcedTimeSec !== null) reelReview.general = false;
    reelLiveNote.timeSec = forcedTimeSec !== undefined ? forcedTimeSec
      : (reelReview.general && !ui.reelDrawing ? null : (v ? Number(v.currentTime || 0) : null));
    reelLiveNote.created = false;
    reelLiveNote.lastSavedText = "";
    reelLiveNote.dirty = false;
    reelLiveNote.source = "text";
    syncReelLiveTimeChip();
  }
}

export async function persistReelLiveNote(proj, rawText, { keepalive = false, source = null, forceApply = false } = {}) {
  if (!proj || !ui.reelId) return;
  const text = String(rawText ?? "").trim();
  if (!reelLiveNote.annId && !text) return;
  if (!reelLiveNote.annId) ensureReelLiveNoteBound(proj, { pauseVideo: false });
  if (source) reelLiveNote.source = source;
  const annId = reelLiveNote.annId;
  const reelId = reelLiveNote.reelId || ui.reelId;
  const timeSec = reelLiveNote.timeSec;
  const noteSource = reelLiveNote.source;
  const snapshotCreated = reelLiveNote.created || createdAnnIds.has(annId);
  const snapshotPrevText = lastSavedTextByAnnId.has(annId) ? lastSavedTextByAnnId.get(annId) : reelLiveNote.lastSavedText;
  const hasPendingChain = saveChainsByAnnId.has(annId);
  if (forceApply && annId) forceApplyAnnIds.add(annId);

  if (!text) {
    if (!snapshotCreated && !hasPendingChain) {
      reelLiveNote.dirty = false;
      setReelSaveState("", tr("autoSaveActive"));
      return;
    }
    if (!keepalive && hasPendingChain && queuedTextByAnnId.get(annId) === "") {
      return saveChainsByAnnId.get(annId);
    }
    const seq = ++reelLiveNote.seq;
    setReelSaveState("saving", tr("removing"));
    const delUrl = projPath(proj, `/annotations/${encodeURIComponent(annId)}`);
    if (keepalive) {
      req(delUrl, { method: "DELETE", keepalive: true }).catch(() => {});
      forgetReelAnnotationCache(annId);
      resetReelLiveNoteState();
      return;
    }
    const runDelete = async () => {
      const actuallyCreated = createdAnnIds.has(annId) || (reelLiveNote.annId === annId && reelLiveNote.created);
      if (!actuallyCreated) {
        if (reelLiveNote.annId === annId && seq === reelLiveNote.seq) {
          reelLiveNote.dirty = false;
          setReelSaveState("", tr("autoSaveActive"));
        }
        return;
      }
      try {
        const liveProj = (ui.state?.projects || []).find((p) => p.id === proj.id) || proj;
        const prevSavedText = lastSavedTextByAnnId.has(annId) ? lastSavedTextByAnnId.get(annId) : snapshotPrevText;
        const existing = (liveProj.annotations || []).find((a) => a.id === annId)
          || { id: annId, targetType: "reel", targetId: reelId, text: prevSavedText, timeSec, source: noteSource };
        const res = await req(delUrl, { method: "DELETE" });
        createdAnnIds.delete(annId);
        lastSavedTextByAnnId.delete(annId);
        if (reelLiveNote.annId === annId) {
          reelLiveNote.created = false;
          reelLiveNote.lastSavedText = "";
        }
        if (seq !== reelLiveNote.seq && reelLiveNote.annId === annId) return;
        pushAnnotationUndo("reels", proj.id, { kind: "delete", ann: existing }, {
          onUndone: syncLiveNoteAfterUndo(proj.id, annId, existing.text || ""),
        });
        if (reelLiveNote.annId === annId) resetReelLiveNoteState();
        clearDraft(`reel:${proj.id}::${reelId}`);
        setReelSaveState("saved", tr("noteRemovedZToUndo"));
        if (res?.state) applyState(res.state, { force: true });
        else await refreshState();
      } catch (err) {
        setReelSaveState("err", err.message || tr("couldNotRemove"));
      }
    };
    queuedTextByAnnId.set(annId, "");
    const prevChain = saveChainsByAnnId.get(annId) || Promise.resolve();
    const nextChain = prevChain.catch(() => {}).then(runDelete).finally(() => {
      if (saveChainsByAnnId.get(annId) === nextChain) {
        saveChainsByAnnId.delete(annId);
        queuedTextByAnnId.delete(annId);
      }
    });
    saveChainsByAnnId.set(annId, nextChain);
    return nextChain;
  }

  if (snapshotCreated && text === snapshotPrevText && !hasPendingChain) {
    reelLiveNote.dirty = false;
    setReelSaveState("saved", tr("saved"));
    return;
  }

  if (!keepalive && hasPendingChain && queuedTextByAnnId.get(annId) === text) {
    return saveChainsByAnnId.get(annId);
  }

  const seq = ++reelLiveNote.seq;
  setReelSaveState("saving", tr("saving"));

  if (keepalive) {
    const isCreate = !snapshotCreated;
    const endpoint = isCreate ? projPath(proj, "/annotations") : projPath(proj, `/annotations/${encodeURIComponent(annId)}`);
    const method = isCreate ? "POST" : "PATCH";
    const body = isCreate
      ? { id: annId, targetType: "reel", targetId: reelId, text, source: noteSource, timeSec, ...reelNoteTags() }
      : { text };
    try {
      fetch(apiUrl(endpoint), {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive: true,
      });
      reelLiveNote.created = true;
      reelLiveNote.lastSavedText = text;
      reelLiveNote.dirty = false;
      createdAnnIds.add(annId);
      lastSavedTextByAnnId.set(annId, text);
    } catch {}
    return;
  }

  const runSave = async () => {
    const wasCreated = createdAnnIds.has(annId) || (reelLiveNote.annId === annId && reelLiveNote.created);
    const prevText = lastSavedTextByAnnId.has(annId) ? lastSavedTextByAnnId.get(annId) : "";
    if (wasCreated && text === prevText) {
      if (reelLiveNote.annId === annId) {
        reelLiveNote.dirty = false;
        setReelSaveState("saved", tr("saved"));
      }
      const hadQueued = forceApplyAnnIds.delete(annId);
      if ((forceApply || hadQueued) && ui.pendingState) {
        applyState(ui.pendingState, { force: true });
      }
      return;
    }
    const isCreate = !wasCreated;
    const endpoint = isCreate
      ? projPath(proj, "/annotations")
      : projPath(proj, `/annotations/${encodeURIComponent(annId)}`);
    const method = isCreate ? "POST" : "PATCH";
    const body = isCreate
      ? { id: annId, targetType: "reel", targetId: reelId, text, source: noteSource, timeSec, ...reelNoteTags() }
      : { text };
    try {
      const res = await send(endpoint, method, body);
      createdAnnIds.add(annId);
      lastSavedTextByAnnId.set(annId, text);
      const reelDraftKey = `reel:${proj.id}::${reelId}`;
      const isSameLive = reelLiveNote.annId === annId && reelLiveNote.projectId === proj.id && reelLiveNote.reelId === reelId;
      if (isCreate) {
        pushAnnotationUndo("reels", proj.id, { kind: "create", annId }, { onUndone: syncLiveNoteAfterUndo(proj.id, annId, null) });
      } else if (prevText && prevText !== text) {
        pushAnnotationUndo("reels", proj.id, { kind: "edit", annId, prevText }, { onUndone: syncLiveNoteAfterUndo(proj.id, annId, prevText) });
      }
      if (isSameLive) {
        reelLiveNote.created = true;
        reelLiveNote.lastSavedText = text;
        const curTa = document.getElementById("reelNoteInput");
        const stillMatches = !curTa || curTa.value.trim() === text;
        reelLiveNote.dirty = !stillMatches;
        registerDraftBaseline(reelDraftKey, text);
        if (stillMatches) {
          clearDraft(reelDraftKey);
          if (seq === reelLiveNote.seq) {
            setReelSaveState("saved", timeSec !== null ? tr("savedAt", { value: fmtSec(timeSec) }) : tr("saved"));
          }
        }
      } else {
        // Save belonged to a finalized previous note: clear only if draft still holds that old text
        if (getDraft(reelDraftKey)?.trim() === text) clearDraft(reelDraftKey);
      }
      const activeTa = document.getElementById("reelNoteInput");
      const isFocusedOnSameReel = Boolean(
        activeTa &&
        document.activeElement === activeTa &&
        activeTa.dataset.itemKey === `${proj.id}::${reelId}`
      );
      const hadQueuedForce = forceApplyAnnIds.delete(annId);
      const mustApply = forceApply || hadQueuedForce;
      if (res?.state) {
        if (mustApply || !isFocusedOnSameReel) {
          applyState(res.state, { force: true });
        } else {
          ui.state = res.state;
          if (isCreate) {
            // Defer full drawer list re-render until blur/finalize so live textarea scroll & native ⌘Z stay intact
            ui.pendingState = res.state;
          } else {
            runtime.lastAppliedRevision = res.state.revision || "";
            if (ui.pendingState && ui.pendingState.revision === res.state.revision) {
              ui.pendingState = null;
            }
            const card = document.querySelector(`[data-ann-card="${CSS.escape(annId)}"]`);
            if (card) {
              const bodyDiv = card.querySelector(":scope > .note-body") || card.querySelector(":scope > div:not(.note-head):not(.quote-chip)");
              if (bodyDiv) bodyDiv.textContent = text;
            }
          }
        }
      } else if (mustApply || !isFocusedOnSameReel) {
        await refreshState();
      }
    } catch (err) {
      forceApplyAnnIds.delete(annId);
      const reelDraftKey = `reel:${proj.id}::${reelId}`;
      if (reelLiveNote.annId === annId) {
        setReelSaveState("err", err.message || tr("couldNotSave"));
      } else {
        // Preserve failed finalized note in draft & restore into empty textarea so user never loses text
        if (!getDraft(reelDraftKey)?.trim()) setDraft(reelDraftKey, text, "");
        const curTa = document.getElementById("reelNoteInput");
        if (curTa && curTa.dataset.itemKey === `${proj.id}::${reelId}` && !curTa.value.trim()) {
          curTa.value = text;
        }
        toast(tr("couldNotSavePreviousNote", { value: err.message || tr("networkError") }));
      }
    }
  };

  queuedTextByAnnId.set(annId, text);
  const prevChain = saveChainsByAnnId.get(annId) || Promise.resolve();
  const nextChain = prevChain.catch(() => {}).then(runSave).finally(() => {
    if (saveChainsByAnnId.get(annId) === nextChain) {
      saveChainsByAnnId.delete(annId);
      queuedTextByAnnId.delete(annId);
    }
  });
  saveChainsByAnnId.set(annId, nextChain);
  return nextChain;
}

export function scheduleReelNoteAutoSave(val) {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  ensureReelLiveNoteBound(proj, { pauseVideo: true });
  reelLiveNote.dirty = true;
  setReelSaveState("saving", tr("saving"));
  clearTimeout(reelLiveNote.timer);
  reelLiveNote.timer = setTimeout(() => {
    reelLiveNote.timer = null;
    const ta = document.getElementById("reelNoteInput");
    persistReelLiveNote(proj, ta ? ta.value : val);
  }, 450);
}

export function flushActiveReelNoteAutoSave({ keepalive = false, forceApply = false } = {}) {
  clearTimeout(reelLiveNote.timer);
  reelLiveNote.timer = null;
  const proj = currentProject();
  const ta = document.getElementById("reelNoteInput");
  if (!proj || !ta) return false;
  if (reelLiveNote.dirty || (ta.value.trim() && !reelLiveNote.created)) {
    persistReelLiveNote(proj, ta.value, { keepalive, forceApply });
    return true;
  }
  return false;
}

export function flushPendingReelStateIfSafe() {
  const proj = currentProject();
  if (!proj || !ui.reelId || !ui.pendingState) return false;
  if (!isSameDisplayedReelVersion(ui.pendingState, proj.id, ui.reelId)) return false;
  return applyState(ui.pendingState, { force: true });
}

export function finalizeReelLiveNote({ clearInput = true, blur = false, skipRender = false } = {}) {
  const proj = currentProject();
  const reelId = reelLiveNote.reelId || ui.reelId;
  const wasCreated = reelLiveNote.created;
  const activeAnnId = reelLiveNote.annId;
  const hadPendingChain = Boolean(activeAnnId && saveChainsByAnnId.has(activeAnnId));
  const flushed = flushActiveReelNoteAutoSave({ forceApply: true });
  if (hadPendingChain) forceApplyAnnIds.add(activeAnnId);
  resetReelLiveNoteState();
  const ta = document.getElementById("reelNoteInput");
  if (clearInput && ta) {
    ta.value = "";
    ta.dataset.focusBaseline = "";
    ta.dataset.editedSinceFocus = "0";
    if (proj && reelId && !flushed) {
      const reelDraftKey = `reel:${proj.id}::${reelId}`;
      registerDraftBaseline(reelDraftKey, "");
      clearDraft(reelDraftKey);
    }
  }
  if (blur && ta && document.activeElement === ta) {
    ta.dataset.finalizingBlur = "1";
    ta.blur();
    delete ta.dataset.finalizingBlur;
  }
  syncReelLiveTimeChip();
  setReelSaveState("", tr("autoSaveActive"));
  if (!skipRender && !flushed && !hadPendingChain) {
    if (ui.pendingState) {
      applyState(ui.pendingState, { force: true });
    } else if (wasCreated) {
      renderAll();
    }
  }
}

let pendingNoteFocusRaf = 0;

function cancelPendingNoteFocus() {
  if (pendingNoteFocusRaf) {
    cancelAnimationFrame(pendingNoteFocusRaf);
    pendingNoteFocusRaf = 0;
  }
}

export function escapeReelNoteToVideo() {
  cancelPendingNoteFocus();
  const ta = document.getElementById("reelNoteInput");
  if (reelLiveNote.annId || reelLiveNote.dirty || (ta && ta.value.trim())) {
    finalizeReelLiveNote({ clearInput: true, blur: true });
    return;
  }
  if (ta && document.activeElement === ta) {
    ta.blur();
  }
}

export function setReelDrawer(open, { instant = false } = {}) {
  ui.reelPanelOpen = Boolean(open);
  if (!ui.reelPanelOpen) cancelPendingNoteFocus();
  const root = document.getElementById("reelStageRoot");
  if (instant) toggleInstantNoAnim(root);
  root?.classList.toggle("drawer-open", ui.reelPanelOpen);
  const btn = document.getElementById("btnReelInfo");
  if (btn) {
    btn.classList.toggle("on", ui.reelPanelOpen);
    btn.setAttribute("aria-pressed", String(ui.reelPanelOpen));
  }
  if (ui.rec?.active) requestAnimationFrame(() => notifyRecContextChange());
}

export function openReelLiveNoteTimePin() {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  const v = document.getElementById("reelPlayer");
  const capturedTime = v ? Number(v.currentTime || 0) : null;
  if (v && !v.paused) v.pause();
  ui.reelTab = "notes";
  ui.reelPanelOpen = true;
  finalizeReelLiveNote({ clearInput: true, skipRender: true });
  renderAll();
  ensureReelLiveNoteBound(proj, { pauseVideo: true, forcedTimeSec: capturedTime });
  const focusTa = () => {
    pendingNoteFocusRaf = 0;
    const ta = document.getElementById("reelNoteInput");
    if (!ta || !ui.reelPanelOpen || ui.reelTab !== "notes") return;
    void ta.offsetWidth;
    ta.focus({ preventScroll: true });
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch {}
  };
  cancelPendingNoteFocus();
  focusTa();
  const ta = document.getElementById("reelNoteInput");
  if (!ta || document.activeElement !== ta) {
    pendingNoteFocusRaf = requestAnimationFrame(focusTa);
  }
}

export function startReelVoiceDictation({ onRecordingStarted = null, shouldStart = null } = {}) {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  if (ui.rec?.active || ui.rec?.starting) {
    toast(tr("voiceRecordingAlreadyInProgress"));
    return;
  }
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }
  const startProjId = proj.id;
  const startReelId = ui.reelId;
  const v = document.getElementById("reelPlayer");
  const capturedTime = v ? Number(v.currentTime || 0) : null;
  if (v && !v.paused) v.pause();
  if (ui.reelTab !== "notes" || !ui.reelPanelOpen) {
    ui.reelTab = "notes";
    ui.reelPanelOpen = true;
    renderAll();
  }
  ensureReelLiveNoteBound(proj, { pauseVideo: true, forcedTimeSec: capturedTime });
  const dockBtn = document.getElementById("btnVoiceReel");
  const noteBtn = document.getElementById("btnDictateReelNote");
  const primaryBtn = noteBtn || dockBtn;
  const mirrors = [dockBtn, noteBtn].filter((b) => b && b !== primaryBtn);
  startVoiceDictation(async (txt) => {
    const clean = String(txt || "").trim();
    if (!clean) return;
    const stillOnSameReel = ui.mode === "reels" && currentProject()?.id === startProjId && ui.reelId === startReelId;
    if (!stillOnSameReel) {
      const targetProj = (ui.state?.projects || []).find((p) => p.id === startProjId) || proj;
      const res = await send(projPath(targetProj, "/annotations"), "POST", {
        targetType: "reel",
        targetId: startReelId,
        text: clean,
        source: "voice",
        timeSec: capturedTime,
        ...reelNoteTags((targetProj.reels || []).find((r) => r.id === startReelId) || null),
      });
      if (res?.state) applyState(res.state, { force: true });
      toast(capturedTime !== null ? tr("voiceNoteSavedAt", { value: fmtSec(capturedTime) }) : tr("voiceNoteSaved"));
      return;
    }
    const ta = document.getElementById("reelNoteInput");
    const nextVal = ta ? (ta.value.trim() ? `${ta.value.trim()}\n${clean}` : clean) : clean;
    if (ta) {
      ta.value = nextVal;
      ta.dataset.focusBaseline = nextVal;
      ta.dataset.editedSinceFocus = "0";
    }
    await persistReelLiveNote(proj, nextVal, { source: "voice", forceApply: true });
    toast(capturedTime !== null ? tr("voiceNoteSavedAt", { value: fmtSec(capturedTime) }) : tr("voiceNoteSaved"));
  }, primaryBtn, {
    mirrorBtns: mirrors,
    shouldStart: () => {
      if (ui.mode !== "reels") return false;
      const liveProj = currentProject();
      if (!liveProj || liveProj.id !== startProjId || ui.reelId !== startReelId) return false;
      return shouldStart ? Boolean(shouldStart()) : true;
    },
    onRecordingStarted,
  });
}
