import { filterByBucket } from "../../core/buckets.mjs";
import { applyResultState, applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import {
  ensureReelLiveNoteBound, setReelDrawer, finalizeReelLiveNote, flushActiveReelNoteAutoSave,
  reelLiveNote, startReelVoiceDictation, syncReelLiveTimeChip,
} from "./live-note.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Reel navigation, playback and status decisions (with undo).
import {
  REEL_SPEEDS, STATUS_LABEL, announce, currentProject, fmtSec, runtime, safeSet, toast, ui,
} from "../../core/context.mjs";
import { decisionChange } from "../../core/decisions.mjs";
import { pushUndo, showUndoBar } from "../../core/undo.mjs";
import { gotoUpdatesQueueEdge, isUpdatesQueueActive, stepUpdatesQueue } from "../../core/updates-queue.mjs";
import { triggerStripPeek } from "../../ui/filmstrip.mjs";
import { reelCompare, scheduleReelDiffRender, syncPrevPlayerTime, syncReelHeatPlayhead } from "./compare.mjs";
import { closeFrameAnnotator } from "./frame-annotator.mjs";
import { activeVersion, isLatestVersion, reelFps, reelVersions } from "./review-state.mjs";

export function pushReelStatusUndo(mode, change, prevStatus) {
  return pushUndo({
    mode,
    undo: async () => {
      const res = await change.undo();
      if (!res) return false;
      const ta = document.getElementById("reelNoteInput");
      if (ta && document.activeElement === ta) ta.blur();
      toast(tr("undoMessage", { value: STATUS_LABEL[prevStatus] || prevStatus }));
      await applyResultState(res);
    },
  });
}

export function filteredReels(proj = currentProject()) {
  const all = proj?.reels || [];
  const filtered = filterByBucket("reels", all, ui.bucketFilter.reels, { proj });
  const pin = ui.pinnedInFilter.reels;
  if (pin && pin.projId === proj?.id && !filtered.some((r) => r.id === pin.reelId)) {
    const kept = all.find((r) => r.id === pin.reelId);
    if (kept) {
      const keptSet = new Set(filtered.map((r) => r.id));
      keptSet.add(kept.id);
      return all.filter((r) => keptSet.has(r.id));
    }
  }
  return filtered;
}

export function gotoReel(delta) {
  if (isUpdatesQueueActive()) {
    closeFrameAnnotator({ skipPendingFlush: true });
    finalizeReelLiveNote({ clearInput: true, skipRender: true });
    stepUpdatesQueue(delta);
    return;
  }
  const proj = currentProject();
  const reels = filteredReels(proj);
  if (!reels.length) return;
  closeFrameAnnotator({ skipPendingFlush: true });
  finalizeReelLiveNote({ clearInput: true, skipRender: true });
  const idx = Math.max(0, reels.findIndex((r) => r.id === ui.reelId));
  const next = Math.max(0, Math.min(reels.length - 1, idx + delta));
  if (next === idx) return;
  ui.pinnedInFilter.reels = null;
  ui.reelId = reels[next].id;
  ui.reelTimeCursor = -1;
  renderAll();
  triggerStripPeek("reels");
}

export function gotoReelEdge(edge) {
  if (isUpdatesQueueActive()) {
    closeFrameAnnotator({ skipPendingFlush: true });
    finalizeReelLiveNote({ clearInput: true, skipRender: true });
    gotoUpdatesQueueEdge(edge);
    return;
  }
  const proj = currentProject();
  const reels = filteredReels(proj);
  if (!reels.length) return;
  closeFrameAnnotator({ skipPendingFlush: true });
  finalizeReelLiveNote({ clearInput: true, skipRender: true });
  ui.pinnedInFilter.reels = null;
  ui.reelId = edge === "last" ? reels[reels.length - 1].id : reels[0].id;
  ui.reelTimeCursor = -1;
  renderAll();
  triggerStripPeek("reels");
}

export function toggleReelPlay() {
  const v = document.getElementById("reelPlayer") || document.getElementById("reelDeliveryPlayer");
  if (!v) return;
  if (v.paused) {
    if (ui.reelDrawing) {
      toast(tr("finishDrawingToPlay"));
      return;
    }
    if (reelLiveNote.annId) finalizeReelLiveNote({ clearInput: true });
    v.play().catch(() => {});
  } else {
    v.pause();
  }
}

export function seekReel(deltaSec) {
  const v = document.getElementById("reelPlayer");
  if (!v) return;
  const dur = Number.isFinite(v.duration) ? v.duration : Infinity;
  const next = Math.max(0, Math.min(dur, (v.currentTime || 0) + deltaSec));
  v.currentTime = next;
  syncPrevPlayerTime(next, { force: true });
  syncReelLiveTimeChip();
  syncReelHeatPlayhead(next);
  if (reelCompare.mode === "diff") scheduleReelDiffRender();
}

export function stepReelFrame(deltaFrames) {
  const v = document.getElementById("reelPlayer");
  if (!v) return;
  if (!v.paused) v.pause();
  const prev = document.getElementById("reelPrevPlayer");
  if (prev && !prev.paused) prev.pause();
  seekReel(deltaFrames / reelFps((currentProject()?.reels || []).find((r) => r.id === ui.reelId)));
}

export function cycleReelSpeed() {
  const idx = REEL_SPEEDS.indexOf(ui.reelSpeed);
  const next = REEL_SPEEDS[(idx + 1) % REEL_SPEEDS.length];
  ui.reelSpeed = next;
  safeSet("ls_reel_speed", String(next));
  const v = document.getElementById("reelPlayer");
  if (v) v.playbackRate = next;
  const prev = document.getElementById("reelPrevPlayer");
  if (prev) prev.playbackRate = next;
  const btn = document.getElementById("btnReelSpeed");
  if (btn) {
    btn.classList.toggle("on", next !== 1);
    const txt = btn.querySelector(".tr-txt-ic");
    if (txt) txt.textContent = `${next}×`;
    const val = btn.querySelector(".tr-val");
    if (val) val.textContent = `${next}×`;
    btn.title = tr("playbackSpeed", { next });
  }
  toast(tr("speed", { next }));
}

export function jumpReelTimeNote(delta) {
  const proj = currentProject();
  const v = document.getElementById("reelPlayer");
  const timed = (proj?.annotations || [])
    .filter((a) => a.targetType === "reel" && a.targetId === ui.reelId && a.timeSec !== null && a.timeSec !== undefined)
    .sort((a, b) => a.timeSec - b.timeSec);
  if (!timed.length) { toast(tr("noTimestampedNotesOnThisVideo")); return; }
  ui.reelTimeCursor = (ui.reelTimeCursor + delta + timed.length) % timed.length;
  const target = timed[ui.reelTimeCursor];
  if (v) {
    const t = Number(target.timeSec);
    v.currentTime = t;
    syncPrevPlayerTime(t, { force: true });
    syncReelHeatPlayhead(t);
    if (reelCompare.mode === "diff") scheduleReelDiffRender();
  }
  toast(`@${fmtSec(target.timeSec)}: ${target.text.slice(0, 60)}`);
}

export async function decideReel(status, { quiet = false, silentConflict = false } = {}) {
  const proj = currentProject();
  const active = runtime.displayedReview;
  if (!proj || !active || active.id !== ui.reelId) return false;
  if (!isLatestVersion(active, activeVersion(active))) {
    toast(tr("latestCutRequired", { version: reelVersions(active).at(-1).version }));
    return false;
  }
  if (status === active.status && status !== "draft") {
    status = status === "ready_for_final" ? "approved_draft" : "draft";
  }
  if (status === "ready_for_final" && !["approved_draft", "ready_for_final", "final"].includes(active.status)) {
    toast(tr("finalRequiresApproval"));
    return;
  }
  flushActiveReelNoteAutoSave();
  const change = decisionChange(proj, active, "status", status, { silentConflict });
  const prevStatus = active.status;
  // When discarding inside active queue, smoothly advance to the next visible Reel
  const advanceInQueue = Boolean(status === "discarded" && isUpdatesQueueActive());
  let nextReelId = ui.reelId;
  if (status === "discarded" && !advanceInQueue && ui.bucketFilter.reels !== "out" && ui.bucketFilter.reels !== "all") {
    const visible = filteredReels(proj);
    const curIdx = visible.findIndex((r) => r.id === active.id);
    if (curIdx >= 0) {
      const candidate = visible[curIdx + 1] || visible[curIdx - 1] || null;
      if (candidate) nextReelId = candidate.id;
    }
  }
  const prevPin = ui.pinnedInFilter.reels;
  const prevReelId = ui.reelId;
  const prevTimeCursor = ui.reelTimeCursor;
  if (nextReelId !== ui.reelId) {
    ui.pinnedInFilter.reels = null;
    ui.reelId = nextReelId;
    ui.reelTimeCursor = -1;
  } else {
    // Pin BEFORE await send() because server broadcasts SSE snapshot before HTTP response returns
    ui.pinnedInFilter.reels = { projId: proj.id, reelId: active.id };
  }
  const res = await change.apply(() => {
    ui.pinnedInFilter.reels = prevPin;
    ui.reelId = prevReelId;
    ui.reelTimeCursor = prevTimeCursor;
  });
  if (!res) return false;
  let undoEntry = null;
  if (prevStatus !== status) {
    undoEntry = pushReelStatusUndo("reels", change, prevStatus);
  }
  const msg = status === "discarded" ? tr("discardedZToUndo") : (STATUS_LABEL[status] || status);
  if (status === "discarded" && undoEntry) showUndoBar(undoEntry, () => tr("videoDiscarded"));
  else if (!quiet || status === "ready_for_final") toast(msg);
  announce(msg, { immediate: true });
  if (res?.state) applyState(res.state, { force: true });
  else await refreshState();
  if (advanceInQueue) stepUpdatesQueue(1);
}

export async function openReelLiveNoteForAdjust({ quiet = false } = {}) {
  const proj = currentProject();
  const active = runtime.displayedReview;
  if (!proj || !active || active.id !== ui.reelId) return false;
  if (active.status === "needs_changes") {
    await decideReel("draft", { quiet });
    return;
  }
  const v = document.getElementById("reelPlayer");
  const capturedTime = v ? Number(v.currentTime || 0) : null;
  if (v && !v.paused) v.pause();
  ui.reelTab = "notes";
  ui.reelPanelOpen = true;
  const saved = await decideReel("needs_changes", { quiet });
  if (saved === false) return;
  ensureReelLiveNoteBound(proj, { pauseVideo: true, forcedTimeSec: capturedTime });
  const ta = document.getElementById("reelNoteInput");
  ta?.focus();
}

export function startReelVoiceDictationWithAdjust() {
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }
  const proj = currentProject();
  if (!proj || !ui.reelId) return;
  const startProjId = proj.id;
  const startReelId = ui.reelId;
  startReelVoiceDictation({
    onRecordingStarted: () => {
      if (ui.mode !== "reels") return;
      const liveProj = currentProject();
      if (!liveProj || liveProj.id !== startProjId || ui.reelId !== startReelId) return;
      const disp = runtime.displayedReview;
      if (!disp || disp.id !== startReelId) return;
      const pendingProj = (ui.pendingState?.projects || []).find((p) => p.id === startProjId);
      const pendingReel = (pendingProj?.reels || []).find((r) => r.id === startReelId);
      const liveReel = (liveProj.reels || []).find((r) => r.id === startReelId);
      const curStatus = (pendingReel?.status ?? liveReel?.status ?? disp.status) || "draft";
      if (curStatus !== "draft") return;
      decideReel("needs_changes", { quiet: true, silentConflict: true }).catch((err) => toast(err.message));
    },
  });
}
