import { renderAll } from "../core/runtime.mjs";
import { resetItemState } from "../modules/design/stage.mjs";
import { setInteractiveFullscreen, stopAutoPanic } from "../modules/design/controls.mjs";
import { setMobileProjPop, fetchHqData, setSysPop } from "./system-popover.mjs";
import { t as tr } from "../core/i18n.mjs";
// Project and mode navigation: switching, cycling and deep-link jumps.
import { MODES, announce, flushAllVisibleDrafts, normalizeMode, safeSet, toast, ui } from "../core/context.mjs";
import { applyDeepLinkToState, restoreProjectSession, saveSessionState } from "../core/deep-link.mjs";
import { cancelAutoMarkSeen } from "../core/seen.mjs";
import { bindUpdatesQueueNavigator, exitUpdatesQueue } from "../core/updates-queue.mjs";
import { flushActiveDesignAutoSave } from "../modules/design/decisions.mjs";
import { closeFrameAnnotator } from "../modules/reels/frame-annotator.mjs";
import { flushActiveReelNoteAutoSave, flushActiveVaTextNoteAutoSave } from "../modules/reels/live-note.mjs";
import { setToolsOpen } from "../ui/tool-rail.mjs";

export let lastProjectMode = ui.mode !== "hq" ? ui.mode : "design";

export function switchProject(nextProjId, { announceToast = false } = {}) {
  const projects = ui.state?.projects || [];
  const nextProj = projects.find((p) => p.id === nextProjId);
  if (!nextProj || (nextProj.id === ui.projectId && ui.mode !== "hq")) {
    setMobileProjPop(false);
    return false;
  }
  cancelAutoMarkSeen();
  closeFrameAnnotator({ skipPendingFlush: true });
  flushActiveDesignAutoSave();
  flushActiveReelNoteAutoSave();
  flushActiveVaTextNoteAutoSave();
  flushAllVisibleDrafts();
  saveSessionState();
  stopAutoPanic();
  if (ui.interactiveFullscreen) setInteractiveFullscreen(false, { skipRender: true });
  setMobileProjPop(false);
  setToolsOpen(false);
  setSysPop(false);
  exitUpdatesQueue({ silent: true });
  ui.projectId = nextProj.id;
  if (ui.mode === "hq") {
    ui.mode = lastProjectMode || "design";
    safeSet("ls_mode", ui.mode);
  }
  resetItemState();
  restoreProjectSession(nextProj);
  renderAll();
  if (announceToast) toast(tr("projectAnnouncement", { value: nextProj.name }));
  announce(tr("projectName", { value: nextProj.name }), { immediate: true });
  return true;
}

export function cycleProject(delta) {
  const projects = ui.state?.projects || [];
  if (projects.length <= 1) return false;
  const curIdx = Math.max(0, projects.findIndex((p) => p.id === ui.projectId));
  const nextIdx = (curIdx + delta + projects.length) % projects.length;
  return switchProject(projects[nextIdx].id, { announceToast: true });
}

export function switchMode(nextRawMode) {
  const nextMode = normalizeMode(nextRawMode);
  if (!nextMode || ui.mode === nextMode) return false;
  cancelAutoMarkSeen();
  closeFrameAnnotator({ skipPendingFlush: true });
  flushActiveDesignAutoSave();
  flushActiveReelNoteAutoSave();
  flushActiveVaTextNoteAutoSave();
  flushAllVisibleDrafts();
  stopAutoPanic();
  if (ui.interactiveFullscreen) setInteractiveFullscreen(false, { skipRender: true });
  setMobileProjPop(false);
  setToolsOpen(false);
  setSysPop(false);
  exitUpdatesQueue({ silent: true });
  ui.hqMenuCompanyId = "";
  ui.mode = nextMode;
  if (nextMode !== "hq") lastProjectMode = nextMode;
  safeSet("ls_mode", ui.mode);
  renderAll();
  if (nextMode === "hq") {
    fetchHqData();
    announce(tr("portfolioHqMode"), { immediate: true });
  } else {
    const meta = MODES.find((m) => m.id === nextMode);
    if (meta) announce(tr("mode", { value: meta.label }), { immediate: true });
  }
  return true;
}

export function navigateDeepLink(dl, { keepUpdatesQueue = false } = {}) {
  if (!dl?.hasAny) return false;
  if (!keepUpdatesQueue) exitUpdatesQueue({ silent: true });
  cancelAutoMarkSeen();
  closeFrameAnnotator({ skipPendingFlush: true });
  flushActiveDesignAutoSave();
  flushActiveReelNoteAutoSave();
  flushActiveVaTextNoteAutoSave();
  flushAllVisibleDrafts();
  stopAutoPanic();
  if (ui.interactiveFullscreen) setInteractiveFullscreen(false, { skipRender: true });
  setMobileProjPop(false);
  setToolsOpen(false);
  setSysPop(false);
  ui.hqMenuCompanyId = "";
  resetItemState();
  const ok = applyDeepLinkToState(dl);
  if (ok) {
    if (ui.mode !== "hq") lastProjectMode = ui.mode;
    renderAll();
  }
  return ok;
}

bindUpdatesQueueNavigator((dl) => navigateDeepLink(dl, { keepUpdatesQueue: true }));
