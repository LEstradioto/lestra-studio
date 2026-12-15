import { renderAll } from "../core/runtime.mjs";
import { setDrawer, setInteractiveFullscreen, stopAutoPanic, getInspector } from "../modules/design/controls.mjs";
import { t as tr } from "../core/i18n.mjs";
// Global key handling: Escape ladder, Space peek and Z loupe holds, and the app keymap dispatcher.
/* ───────── Teclado (/design-overhaul + inspector v2 UX matrix) ───────── */
import { runtime, toast, ui } from "../core/context.mjs";
import { resolveAppShortcut } from "../core/keymap.mjs";
import { hasUndo, undoLast } from "../core/undo.mjs";
import { decide, requestAdjustAndComment, startDesignVoiceDictation } from "../modules/design/decisions.mjs";
import {
  setEvalExpanded, setFilterPop, setLens, setMore, setPinMode, setPkg, startAutoPanic, syncDesignHud,
  toggleInteractivePreview,
} from "../modules/design/hud.mjs";
import {
  cycleVariantLocal, gotoEdge, gotoItem, jumpDiffRegion, pinAnchorByIndex, selectLocalVariantByIndex, stepBundle,
  stepVersionLocal, toggleFullscreen,
} from "../modules/design/navigation.mjs";
import { toggleAB } from "../modules/design/stage.mjs";
import { moveHqSelection, openHqAtIndex, openHqSelected } from "../modules/hq/view.mjs";
import {
  closeFrameAnnotator, saveFrameAnnotator, undoFrameAnnotatorStroke,
} from "../modules/reels/frame-annotator.mjs";
import {
  escapeReelNoteToVideo, openReelLiveNoteTimePin, setReelDrawer,
} from "../modules/reels/live-note.mjs";
import {
  openReelLiveNoteForAdjust, decideReel, gotoReel, gotoReelEdge, jumpReelTimeNote, seekReel,
  startReelVoiceDictationWithAdjust, stepReelFrame, toggleReelPlay,
} from "../modules/reels/playback.mjs";
import { decideText, gotoTextDoc, gotoTextDocEdge, setTextDrawer } from "../modules/texts/view.mjs";
import { closeFrameLightbox } from "../ui/annotations.mjs";
import { setModeStrip, toggleModeStrip } from "../ui/filmstrip.mjs";
import { closeHistoryModal } from "../ui/history.mjs";
import { toggleRecording } from "../ui/recorder.mjs";
import {
  cancelRecDrawMode, cycleRecDrawTool, markRecMoment, toggleRecDrawTool, undoRecStroke,
} from "../ui/recorder/hud.mjs";
import { setToolsOpen } from "../ui/tool-rail.mjs";
import {
  closeCheatsheet, closeCommandPalette, cmdTab, openCheatsheet, openCommandPalette, setCommandTab,
} from "./command-palette.mjs";
import { cycleProject, switchMode } from "./navigation.mjs";
import { setMobileProjPop, setSysPop } from "./system-popover.mjs";

let spaceHoldTimer = null;

let spacePeeking = false;

let zHoldTimer = null;

let zLouping = false;

function handleEscapeLadder() {
  if (ui.lightboxOpen) { closeFrameLightbox(); return; }
  if (ui.historyOpen) { closeHistoryModal(); return; }
  if (ui.frameAnnotating) { closeFrameAnnotator(); return; }
  if (cancelRecDrawMode()) return;
  if (ui.recording && ui.recognition) { ui.recognition.stop(); return; }
  if (ui.cmdOpen) { closeCommandPalette(); return; }
  if (ui.cheatOpen) { closeCheatsheet(); return; }
  if (ui.interactiveFullscreen) { setInteractiveFullscreen(false); return; }
  if (ui.sysOpen) { setSysPop(false); return; }
  if (ui.mobileProjOpen) { setMobileProjPop(false); return; }
  if (ui.toolsOpen) { setToolsOpen(false); return; }
  if (ui.hqMenuCompanyId) { ui.hqMenuCompanyId = ""; renderAll(); return; }
  if (document.getElementById("newTextModal").classList.contains("open")) { document.getElementById("newTextModal").classList.remove("open"); return; }
  const tag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) {
    if (document.activeElement?.id === "reelNoteInput") {
      escapeReelNoteToVideo();
      return;
    }
    document.activeElement.blur();
    return;
  }
  if (["design", "reels", "texts"].includes(ui.mode) && ((ui.stripOpen[ui.mode] && !ui.stripPinned[ui.mode]) || ui.stripPeek[ui.mode])) {
    setModeStrip(ui.mode, false, { instant: true });
    return;
  }
  if (ui.mode === "reels" && ui.reelPanelOpen) { setReelDrawer(false, { instant: true }); return; }
  if (ui.mode === "texts" && ui.textPanelOpen) { setTextDrawer(false, { instant: true }); return; }
  if (ui.pkgOpen) { setPkg(false); return; }
  if (ui.filterOpen) { setFilterPop(false); return; }
  if (ui.moreOpen) { setMore(false); return; }
  if (ui.pinMode) { setPinMode(false); return; }
  if (ui.evalExpanded) { setEvalExpanded(false); return; }
  if (ui.drawerOpen) { setDrawer(false, false, { instant: true }); return; }
  if (ui.autoPanicActive) { stopAutoPanic(); return; }
  if (ui.zoom > 1.02) { getInspector()?.resetZoom?.(); return; }
  if (ui.lens !== "panic") { setLens("panic"); return; }
}

function getDeepActiveElement() {
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) {
    a = a.shadowRoot.activeElement;
  }
  return a;
}

// Global keydown/keyup/blur: routes keys through the app keymap and runs the resolved action.
export function bindKeyboard() {
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const active = getDeepActiveElement();
    const tag = active?.tagName;
    const isTyping = ["INPUT", "TEXTAREA", "SELECT"].includes(tag) || Boolean(active?.isContentEditable);

    // Cmd/Ctrl+K (Comandos) & Cmd/Ctrl+Shift+K (Ir para item/projeto)
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      const targetTab = e.shiftKey ? "jump" : "commands";
      if (ui.cmdOpen) {
        if (cmdTab === targetTab) closeCommandPalette();
        else setCommandTab(targetTab);
      } else {
        openCommandPalette(targetTab);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      handleEscapeLadder();
      return;
    }

    if (ui.cmdOpen || ui.cheatOpen || ui.historyOpen || ui.lightboxOpen) return;

    if (ui.frameAnnotating) {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        saveFrameAnnotator();
        return;
      }
      if (!isTyping && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "z" || e.code === "KeyZ")) {
        e.preventDefault();
        if (undoFrameAnnotatorStroke()) toast(tr("strokeUndone"));
        return;
      }
      return;
    }

    // Tab, Shift+Tab, and F6 MUST stay native browser focus navigation (WCAG AA)
    if (e.key === "F6" || e.key === "Tab") return;

    // Reliable ⌘Z / Ctrl+Z across buttons, Caps Lock, non-Latin layouts, and unedited focused note textareas (e.g. right after C or voice dictation)
    const isUndoKey = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === "z" || e.code === "KeyZ");
    if (isUndoKey && !document.getElementById("newTextModal")?.classList.contains("open")) {
      if (isTyping) {
        const isManagedNoteTa = active?.id === "designComment" || active?.id === "reelNoteInput";
        if (!isManagedNoteTa) return;
        const hasBaseline = Object.prototype.hasOwnProperty.call(active.dataset, "focusBaseline");
        const baseline = hasBaseline ? active.dataset.focusBaseline : active.defaultValue;
        const isUnedited = active.value === baseline;
        const hasStudioUndo = hasUndo(active.id === "designComment" ? "design" : ui.mode);
        if (!isUnedited || !hasStudioUndo) {
          // Preserve native browser text undo while user has typed edits in this focus session
          return;
        }
      }
      e.preventDefault();
      if (ui.mode === "design" && ui.autoPanicActive) stopAutoPanic();
      if (ui.rec.active) {
        if (undoRecStroke()) toast(tr("strokeUndone"));
        return;
      }
      undoLast(ui.mode);
      return;
    }

    const isHqRowBtn = ui.mode === "hq" && Boolean(active?.closest?.(".hq-row-main"));
    const isWidgetFocused = !isHqRowBtn && Boolean(
      active?.closest?.('video, audio, button, a, [role="slider"], [role="radiogroup"], [role="toolbar"], [role="listbox"], [role="combobox"], .eb-mosaic-pane, .eb-band-mark, .drawer, .pop, .more-pop')
    );

    // Ignore key-repeat for hold-to-peek Space, hold-to-loupe Z, decision keys, Enter note trigger, and recording hotkeys
    const kl = e.key.toLowerCase();
    if (!isTyping && !e.metaKey && !e.ctrlKey && !e.altKey && e.repeat && (e.key === " " || e.key === "Enter" || kl === "z" || kl === "a" || kl === "c" || kl === "r" || kl === "n" || kl === "u" || kl === "t" || kl === "m")) {
      e.preventDefault();
      return;
    }

    const act = resolveAppShortcut(e, {
      mode: ui.mode,
      isTyping,
      isWidgetFocused,
      singleKeyShortcuts: ui.singleKeyShortcuts,
      isZoomed: ui.zoom > 1.02,
      isVideo: ui.mode === "reels",
      isRecording: ui.rec.active,
    }, runtime.eyeballMod?.resolveShortcut);
    if (!act) return;
    if (e.repeat && act.action === "voice-dictate") {
      e.preventDefault();
      return;
    }

    // Any key stops active Auto-Panic (WCAG 2.3.1 / Fable spec) except parameter adjustment ,/.
    if (ui.mode === "design" && ui.autoPanicActive && act.action !== "adjust-param" && act.action !== "toggle-auto-panic") {
      stopAutoPanic();
    }

    if (act.preventDefault) e.preventDefault();

    if (act.action === "rec-toggle") {
      toggleRecording().catch((err) => toast(err.message));
      return;
    }
    if (act.action === "rec-tool-toggle") {
      toggleRecDrawTool();
      return;
    }
    if (act.action === "rec-tool-cycle") {
      cycleRecDrawTool();
      return;
    }
    if (act.action === "rec-mark") {
      markRecMoment();
      return;
    }
    if (act.action === "voice-dictate" && ui.rec.active) {
      toast(tr("stopRecordingBeforeDictating"));
      return;
    }
    if (act.action === "undo" && ui.rec.active) {
      if (undoRecStroke()) toast(tr("strokeUndone"));
      return;
    }

    if (act.action === "switch-mode") {
      switchMode(act.mode);
      return;
    }
    if (act.action === "cycle-project") {
      cycleProject(act.delta);
      return;
    }
    if (act.action === "toggle-strip") {
      toggleModeStrip(ui.mode, { instant: true });
      return;
    }

    // Unified non-design mode dispatch (HQ, Reels, Texts, Guide)
    if (ui.mode !== "design") {
      switch (act.action) {
        case "hq-nav":
          if (ui.mode === "hq") moveHqSelection(act.delta);
          break;
        case "hq-open":
          if (ui.mode === "hq") openHqSelected();
          break;
        case "hq-pick":
          if (ui.mode === "hq") openHqAtIndex(act.index);
          break;
        case "nav":
          if (ui.mode === "reels") gotoReel(act.delta);
          else if (ui.mode === "texts") gotoTextDoc(act.delta);
          break;
        case "nav-edge":
          if (ui.mode === "reels") gotoReelEdge(act.edge);
          else if (ui.mode === "texts") gotoTextDocEdge(act.edge);
          break;
        case "video-play-toggle":
          if (ui.mode === "reels") toggleReelPlay();
          break;
        case "video-seek":
          if (ui.mode === "reels") seekReel(act.deltaSec);
          break;
        case "video-frame":
          if (ui.mode === "reels") stepReelFrame(act.delta);
          break;
        case "jump-time-note":
          if (ui.mode === "reels") jumpReelTimeNote(act.delta);
          break;
        case "jump-text-note":
          if (ui.mode === "texts") runtime.activeVaActionBridge?.jumpNote?.(act.delta);
          break;
        case "decide":
        case "promote-final":
          if (ui.mode === "reels") decideReel(act.status, { quiet: true }).catch((err) => toast(err.message));
          else if (ui.mode === "texts") decideText(act.status, { quiet: true }).catch((err) => toast(err.message));
          break;
        case "comment":
          if (ui.mode === "reels") {
            if (ui.reelTab === "script" && runtime.activeVaActionBridge?.hasDraft?.()) runtime.activeVaActionBridge.openNote();
            else openReelLiveNoteForAdjust({ quiet: true }).catch((err) => toast(err.message));
          } else if (ui.mode === "texts") {
            if (runtime.activeVaActionBridge?.hasDraft?.()) runtime.activeVaActionBridge.openNote();
            else decideText("needs_changes", { openDrawer: true, quiet: true }).catch((err) => toast(err.message));
          }
          break;
        case "time-pin":
          if (ui.mode === "reels") openReelLiveNoteTimePin();
          break;
        case "voice-dictate":
          if (ui.mode === "reels") {
            if (ui.reelTab === "script" && runtime.activeVaActionBridge?.hasDraft?.()) runtime.activeVaActionBridge.startVoice();
            else startReelVoiceDictationWithAdjust();
          } else if (ui.mode === "texts") {
            runtime.activeVaActionBridge?.startVoice?.();
          }
          break;
        case "undo":
          undoLast(ui.mode);
          break;
        case "toggle-drawer":
          if (ui.mode === "reels") {
            setReelDrawer(!ui.reelPanelOpen, { instant: true });
          } else if (ui.mode === "texts") {
            setTextDrawer(!ui.textPanelOpen, { instant: true });
          }
          break;
        case "cheatsheet":
          openCheatsheet();
          break;
      }
      return;
    }

    switch (act.action) {
      case "nav":
        gotoItem(act.delta);
        break;
      case "step-version":
        stepVersionLocal(act.delta);
        break;
      case "step-bundle":
        stepBundle(act.delta);
        break;
      case "nav-edge":
        gotoEdge(act.edge);
        break;
      case "pan":
        getInspector()?.panBy?.(act.dx, act.dy);
        break;
      case "flip":
        if (e.key === " ") {
          // Hold Space >= 200ms = peek; short tap = 0ms flip
          spacePeeking = false;
          clearTimeout(spaceHoldTimer);
          spaceHoldTimer = setTimeout(() => {
            spacePeeking = true;
            getInspector()?.startPeek?.();
          }, 200);
        } else {
          toggleAB();
        }
        break;
      case "toggle-auto-panic":
        ui.autoPanicActive ? stopAutoPanic() : startAutoPanic(true);
        break;
      case "set-lens":
        setLens(act.lens);
        break;
      case "cycle-overlay":
        getInspector()?.cycleOverlay?.();
        break;
      case "cycle-mosaic":
        getInspector()?.cycleMosaic?.();
        break;
      case "adjust-param":
        getInspector()?.adjustParam?.(act.delta, act.multiplier);
        break;
      case "jump-diff-region":
        jumpDiffRegion(act.delta);
        break;
      case "decide":
        decide(act.status, { advance: act.advance, quiet: true }).catch((err) => toast(err.message));
        break;
      case "undo":
        undoLast("design");
        break;
      case "toggle-interactive":
        toggleInteractivePreview();
        break;
      case "comment":
        requestAdjustAndComment({ quiet: true }).catch((err) => toast(err.message));
        break;
      case "voice-dictate":
        startDesignVoiceDictation();
        break;
      case "pin-mode":
        setPinMode(!ui.pinMode);
        break;
      case "toggle-drawer":
        setDrawer(!ui.drawerOpen, false, { instant: true });
        break;
      case "cycle-variant":
        cycleVariantLocal();
        break;
      case "select-variant":
        selectLocalVariantByIndex(act.index);
        break;
      case "pin-anchor":
        pinAnchorByIndex(act.index);
        break;
      case "toggle-zoom":
        zLouping = false;
        clearTimeout(zHoldTimer);
        zHoldTimer = setTimeout(() => {
          zLouping = true;
          getInspector()?.setLoupeActive?.(true);
        }, 180);
        break;
      case "step-zoom":
        getInspector()?.stepZoom?.(act.delta);
        break;
      case "toggle-columns":
        ui.columns = !ui.columns;
        if (ui.columns) ui.columnsPreferred = true;
        ui.longHintVisible = false;
        getInspector()?.setState?.({ columns: ui.columns }, "columns");
        syncDesignHud();
        break;
      case "toggle-bands":
        getInspector()?.toggleBands?.();
        break;
      case "toggle-fullscreen":
        toggleFullscreen();
        break;
      case "toggle-eval":
        setEvalExpanded(!ui.evalExpanded);
        break;
      case "cheatsheet":
        openCheatsheet();
        break;
    }
  });

  document.addEventListener("keyup", (e) => {
    if (e.key === " " && (spaceHoldTimer || spacePeeking)) {
      clearTimeout(spaceHoldTimer);
      spaceHoldTimer = null;
      if (spacePeeking) {
        spacePeeking = false;
        getInspector()?.endPeek?.();
      } else {
        toggleAB();
      }
    }
    if (e.key.toLowerCase() === "z" && (zHoldTimer || zLouping)) {
      clearTimeout(zHoldTimer);
      zHoldTimer = null;
      if (zLouping) {
        zLouping = false;
        getInspector()?.setLoupeActive?.(false);
      } else {
        getInspector()?.toggleZoom?.();
      }
    }
  });

  window.addEventListener("blur", () => {
    clearTimeout(spaceHoldTimer);
    spaceHoldTimer = null;
    if (spacePeeking) { spacePeeking = false; getInspector()?.endPeek?.(); }
    clearTimeout(zHoldTimer);
    zHoldTimer = null;
    if (zLouping) { zLouping = false; getInspector()?.setLoupeActive?.(false); }
  });
}
