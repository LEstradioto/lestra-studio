import { applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// The reel live note: timed note autosave, pause-to-note, the notes drawer and voice dictation into the note.
import {
  apiUrl, clearDraft, currentProject, fmtSec, getDraft, makeClientAnnId, projPath, registerDraftBaseline, req,
  runtime, send, toast, toggleInstantNoAnim, ui,
} from "../../core/context.mjs";
import { pushAnnotationUndo } from "../../ui/annotations.mjs";
import { notifyRecContextChange } from "../../ui/recorder/telemetry.mjs";
import { startVoiceDictation } from "../../ui/voice.mjs";

export function flushActiveVaTextNoteAutoSave(opts = {}) {
  if (typeof runtime.activeVaTextNoteFlusher === "function") {
    try { runtime.activeVaTextNoteFlusher(opts); } catch {}
  }
}

/** After undoing a note the live editor still holds, resync it to the restored server text. */
function syncLiveNoteAfterUndo(projectId, annId, restoredText) {
  return () => {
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

export function syncReelLiveTimeChip() {
  const v = document.getElementById("reelPlayer");
  const t = reelLiveNote.timeSec !== null ? reelLiveNote.timeSec : (v ? Number(v.currentTime || 0) : 0);
  const chip = document.getElementById("reelLiveTime");
  if (chip) chip.textContent = `@${fmtSec(t)}`;
  const dockPin = document.getElementById("reelDockPinTime");
  if (dockPin) dockPin.textContent = `@${fmtSec(t)}`;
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
    reelLiveNote.dirty = false;
    reelLiveNote.source = existingAnn.source || "text";
    syncReelLiveTimeChip();
    return;
  }
  if (!reelLiveNote.annId || reelLiveNote.projectId !== proj.id || reelLiveNote.reelId !== ui.reelId) {
    reelLiveNote.projectId = proj.id;
    reelLiveNote.reelId = ui.reelId;
    reelLiveNote.annId = makeClientAnnId();
    reelLiveNote.timeSec = forcedTimeSec !== undefined ? forcedTimeSec : (v ? Number(v.currentTime || 0) : null);
    reelLiveNote.created = false;
    reelLiveNote.lastSavedText = "";
    reelLiveNote.dirty = false;
    reelLiveNote.source = "text";
    syncReelLiveTimeChip();
  }
}

export async function persistReelLiveNote(proj, rawText, { keepalive = false, source = null } = {}) {
  if (!proj || !ui.reelId) return;
  const text = String(rawText ?? "").trim();
  if (!reelLiveNote.annId && !text) return;
  if (!reelLiveNote.annId) ensureReelLiveNoteBound(proj, { pauseVideo: false });
  if (source) reelLiveNote.source = source;
  const annId = reelLiveNote.annId;
  const reelId = reelLiveNote.reelId || ui.reelId;
  const timeSec = reelLiveNote.timeSec;
  const wasCreated = reelLiveNote.created;
  const prevText = reelLiveNote.lastSavedText;

  if (!text) {
    if (!wasCreated) {
      reelLiveNote.dirty = false;
      setReelSaveState("", tr("autoSaveActive"));
      return;
    }
    const seq = ++reelLiveNote.seq;
    setReelSaveState("saving", tr("removing"));
    const delUrl = projPath(proj, `/annotations/${encodeURIComponent(annId)}`);
    if (keepalive) {
      req(delUrl, { method: "DELETE", keepalive: true }).catch(() => {});
      resetReelLiveNoteState();
      return;
    }
    try {
      const existing = (proj.annotations || []).find((a) => a.id === annId) || { id: annId, targetType: "reel", targetId: reelId, text: prevText, timeSec, source: reelLiveNote.source };
      const res = await req(delUrl, { method: "DELETE" });
      if (seq !== reelLiveNote.seq) return;
      pushAnnotationUndo("reels", proj.id, { kind: "delete", ann: existing });
      resetReelLiveNoteState();
      clearDraft(`reel:${proj.id}::${reelId}`);
      setReelSaveState("saved", tr("noteRemovedZToUndo"));
      if (res?.state) applyState(res.state, { force: true });
      else await refreshState();
    } catch (err) {
      setReelSaveState("err", err.message || tr("couldNotRemove"));
    }
    return;
  }

  if (wasCreated && text === prevText) {
    reelLiveNote.dirty = false;
    setReelSaveState("saved", tr("saved"));
    return;
  }

  const seq = ++reelLiveNote.seq;
  setReelSaveState("saving", tr("saving"));
  const isCreate = !wasCreated;
  const endpoint = isCreate
    ? projPath(proj, "/annotations")
    : projPath(proj, `/annotations/${encodeURIComponent(annId)}`);
  const method = isCreate ? "POST" : "PATCH";
  const body = isCreate
    ? { id: annId, targetType: "reel", targetId: reelId, text, source: reelLiveNote.source, timeSec }
    : { text };

  if (keepalive) {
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
    } catch {}
    return;
  }

  try {
    const res = await send(endpoint, method, body);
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
    if (res?.state) {
      if (isFocusedOnSameReel) {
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
            const bodyDiv = card.querySelector(":scope > div:not(.note-head):not(.quote-chip)");
            if (bodyDiv) bodyDiv.textContent = text;
          }
        }
      } else {
        applyState(res.state, { force: true });
      }
    } else if (!isFocusedOnSameReel) {
      await refreshState();
    }
  } catch (err) {
    if (reelLiveNote.annId === annId) {
      setReelSaveState("err", err.message || tr("couldNotSave"));
    } else {
      toast(tr("couldNotSavePreviousNote", { value: err.message || tr("networkError") }));
    }
  }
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

export function flushActiveReelNoteAutoSave({ keepalive = false } = {}) {
  clearTimeout(reelLiveNote.timer);
  reelLiveNote.timer = null;
  const proj = currentProject();
  const ta = document.getElementById("reelNoteInput");
  if (!proj || !ta) return false;
  if (reelLiveNote.dirty || (ta.value.trim() && !reelLiveNote.created)) {
    persistReelLiveNote(proj, ta.value, { keepalive });
    return true;
  }
  return false;
}

export function finalizeReelLiveNote({ clearInput = true } = {}) {
  const flushed = flushActiveReelNoteAutoSave();
  resetReelLiveNoteState();
  const ta = document.getElementById("reelNoteInput");
  if (clearInput && ta) {
    ta.value = "";
    const proj = currentProject();
    if (proj && ui.reelId && !flushed) {
      const reelDraftKey = `reel:${proj.id}::${ui.reelId}`;
      registerDraftBaseline(reelDraftKey, "");
      clearDraft(reelDraftKey);
    }
  }
  syncReelLiveTimeChip();
  setReelSaveState("", tr("autoSaveActive"));
}

// Pause bookkeeping shared by the live note and the player bindings.
export const reelPause = {
  suppressNextAutoNote: false, // set by pauseVideoSilently(): the next pause must not open an auto note
  suppressTimer: null,
  drawerOpenedByPause: false, // the drawer was opened by a pause, so playing again may close it
};

export function pauseVideoSilently(v) {
  if (!v || v.paused) return;
  reelPause.suppressNextAutoNote = true;
  clearTimeout(reelPause.suppressTimer);
  reelPause.suppressTimer = setTimeout(() => { reelPause.suppressNextAutoNote = false; }, 150);
  v.pause();
}

export function escapeReelNoteToVideo() {
  const ta = document.getElementById("reelNoteInput");
  if (reelLiveNote.annId || reelLiveNote.dirty || (ta && ta.value.trim())) {
    finalizeReelLiveNote({ clearInput: true });
  }
  if (ta && document.activeElement === ta) {
    ta.blur();
  }
  if (reelPause.drawerOpenedByPause && ui.reelPanelOpen) {
    reelPause.drawerOpenedByPause = false;
    setReelDrawer(false, { instant: true });
  }
}

export function focusReelNoteOnPause(v) {
  if (ui.mode !== "reels" || ui.rec?.active || ui.recording) return;
  const proj = currentProject();
  if (!proj || !ui.reelId || !v) return;
  const pausedTime = Number(v.currentTime || 0);
  const wasClosed = !ui.reelPanelOpen;
  const tabChanged = ui.reelTab !== "notes";
  if (wasClosed) reelPause.drawerOpenedByPause = true;
  if (tabChanged) {
    ui.reelTab = "notes";
    ui.reelPanelOpen = true;
    renderAll();
  } else if (wasClosed) {
    setReelDrawer(true, { instant: false, fromPause: true });
  }
  ensureReelLiveNoteBound(proj, { pauseVideo: false, forcedTimeSec: pausedTime });
  const focusTa = () => {
    const ta = document.getElementById("reelNoteInput");
    if (!ta) return;
    ta.placeholder = tr("pausedAtTypeANoteEscReturns", { value: fmtSec(pausedTime) });
    ta.focus({ preventScroll: true });
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch {}
  };
  focusTa();
  requestAnimationFrame(focusTa);
}

export function setReelDrawer(open, { instant = false, fromPause = false } = {}) {
  ui.reelPanelOpen = Boolean(open);
  if (!fromPause) reelPause.drawerOpenedByPause = false;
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
  pauseVideoSilently(v);
  reelPause.drawerOpenedByPause = false;
  ui.reelTab = "notes";
  ui.reelPanelOpen = true;
  finalizeReelLiveNote({ clearInput: true });
  renderAll();
  ensureReelLiveNoteBound(proj, { pauseVideo: true, forcedTimeSec: capturedTime });
  const focusTa = () => {
    const ta = document.getElementById("reelNoteInput");
    if (ta) {
      ta.focus({ preventScroll: true });
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch {}
    }
  };
  focusTa();
  requestAnimationFrame(focusTa);
}

export function startReelVoiceDictation() {
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }
  const v = document.getElementById("reelPlayer");
  const capturedTime = v ? Number(v.currentTime || 0) : null;
  pauseVideoSilently(v);
  reelPause.drawerOpenedByPause = false;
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
    const ta = document.getElementById("reelNoteInput");
    const nextVal = ta ? (ta.value.trim() ? `${ta.value.trim()}\n${clean}` : clean) : clean;
    if (ta) {
      ta.value = nextVal;
      ta.dataset.focusBaseline = nextVal;
      ta.dataset.editedSinceFocus = "0";
    }
    await persistReelLiveNote(proj, nextVal, { source: "voice" });
    toast(capturedTime !== null ? tr("voiceNoteSavedAt", { value: fmtSec(capturedTime) }) : tr("voiceNoteSaved"));
  }, primaryBtn, { mirrorBtns: mirrors });
}
