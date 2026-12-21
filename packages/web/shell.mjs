import { applyDecisionFrame, applyTheme, clearModalDrafts } from "./shell/appearance.mjs";
import { resetItemState } from "./modules/design/stage.mjs";
import { openHistoryModal } from "./ui/history.mjs";
import { bindRuntime, refreshState } from "./core/runtime.mjs";
import { applyStaticI18n, t as tr } from "./core/i18n.mjs";
import {
  announce, clearDraft, currentProject, draftBaselines, flushAllVisibleDrafts, hasActiveScreenDraft, isRecBusy,
  parseUrlDeepLink, projPath, runtime, safeGet, safeSet, send, setDraft, syncDraftBadges, toast, ui,
} from "./core/context.mjs";
import { applyDeepLinkToState, saveSessionState } from "./core/deep-link.mjs";
import { cancelAutoMarkSeen, syncAutoMarkSeen, toggleUnreadFromButton } from "./core/seen.mjs";
import { bindUndoBar } from "./core/undo.mjs";
import { initDesignEvents } from "./modules/design/bind.mjs";
import { flushActiveDesignAutoSave, syncPendingDesignDraftsToServer } from "./modules/design/decisions.mjs";
import { setEvalExpanded, setFilterPop, setMore, setPkg } from "./modules/design/hud.mjs";
import { flushActiveReelNoteAutoSave, flushActiveVaTextNoteAutoSave } from "./modules/reels/live-note.mjs";
import { bindCommandPalette } from "./shell/command-palette.mjs";
import { bindKeyboard } from "./shell/keyboard.mjs";
import { lastProjectMode, switchMode } from "./shell/navigation.mjs";
import {
  applyState, closeSSE, connectSSE, ensureLiveSync, isMainTextareaFocused, isTextSelectionPopoverOpen, renderAll,
} from "./shell/render.mjs";
import { setMobileProjPop, fetchHqData, fetchSystemStatus, setSysPop } from "./shell/system-popover.mjs";
import { initFrameLightbox } from "./ui/annotations.mjs";
import { initFilmstripTracking, setModeStrip } from "./ui/filmstrip.mjs";
import { bindBrandLogoFallback } from "./ui/icons.mjs";
import { triggerNotifyAgent } from "./ui/review-cards.mjs";
import { flushActiveRecordingOnPagehide } from "./ui/recorder.mjs";
import { setToolsOpen } from "./ui/tool-rail.mjs";
import { bindVideoHoldSpeed } from "./ui/video-hold-speed.mjs";


let shellInitialized = false;

export function initShell() {
  if (shellInitialized) return;
  shellInitialized = true;
  bindRuntime(renderAll, applyState, ensureLiveSync);
  applyStaticI18n();
  document.addEventListener("studio-language-change", () => {
    document.getElementById("toast")?.classList.remove("show");
    announce("", { immediate: true });
  });

  document.addEventListener("studio-open-archive", () => openHistoryModal({ tab: "archived" }));
  initFrameLightbox();
  initFilmstripTracking();
  initDesignEvents();

  document.getElementById("btnHq")?.addEventListener("click", (e) => {
    e.stopPropagation();
    switchMode(ui.mode === "hq" ? (lastProjectMode || "design") : "hq");
  });

  document.getElementById("btnSys")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setSysPop(!ui.sysOpen);
  });

  document.getElementById("btnMobileProj")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setMobileProjPop(!ui.mobileProjOpen);
  });

  bindUndoBar();
  bindBrandLogoFallback();

  bindCommandPalette();

  bindKeyboard();
  bindVideoHoldSpeed();

  // Clique de mouse não deixa foco preso no botão; senão Espaço reativaria o botão em vez de alternar A↔B.
  // Nunca desfoca inputs/textareas que o handler do clique acabou de focar intencionalmente (ex.: Nota @tempo, Ajustar).
  document.addEventListener("click", (e) => {
    if (e.detail > 0 && e.target.closest?.(".dock, .hud, .seg, .tool-rail, .rec-hud, #btnHq")) {
      const ae = document.activeElement;
      if (ae && !["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName) && !ae.isContentEditable) {
        ae.blur?.();
      }
    }
    if (ui.rec.compactToolsOpen && document.contains(e.target) && !e.target.closest?.("#recDrawPop, #btnRecToolsCompact")) {
      ui.rec.compactToolsOpen = false;
      document.getElementById("recDrawPop")?.classList.remove("open");
      document.getElementById("btnRecToolsCompact")?.setAttribute("aria-expanded", "false");
    }
    if (ui.sysOpen && document.contains(e.target) && !e.target.closest?.("#sysPop, #btnSys")) setSysPop(false);
    if (ui.mobileProjOpen && document.contains(e.target) && !e.target.closest?.("#mobileProjPop, #btnMobileProj")) setMobileProjPop(false);
    if (ui.toolsOpen && document.contains(e.target) && !e.target.closest?.("#toolRail, #btnToolsTrigger, #morePop")) setToolsOpen(false);
    if (ui.hqMenuCompanyId && document.contains(e.target) && !e.target.closest?.(".hq-mob-more-wrap")) {
      ui.hqMenuCompanyId = "";
      renderAll();
    }
    if (ui.pkgOpen && document.contains(e.target) && !e.target.closest?.("#reviewPop, #btnReview")) setPkg(false);
    if (ui.filterOpen && document.contains(e.target) && !e.target.closest?.("#filterPop, #btnFilter")) setFilterPop(false);
    if (ui.moreOpen && document.contains(e.target) && !e.target.closest?.("#morePop, #btnMore")) setMore(false);
    if (ui.evalExpanded && document.contains(e.target) && !e.target.closest?.("#evalDisc, #evalSignalBtn")) setEvalExpanded(false);
    if (
      ["design", "reels", "texts"].includes(ui.mode) &&
      ui.stripOpen[ui.mode] &&
      !ui.stripPinned[ui.mode] &&
      document.contains(e.target) &&
      !e.target.closest?.(".filmstrip-drawer, .strip-dots, #btnDesignCounter, #btnReelCounter, #reelTitleBtn, #btnTextCounter, #textTitleBtn")
    ) {
      setModeStrip(ui.mode, false);
    }
  });

  applyTheme(safeGet("ls_theme", "dark"));
  applyDecisionFrame(ui.decisionFrame);
  document.getElementById("btnTheme").onclick = () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
    safeSet("ls_theme", next);
  };

  document.getElementById("cancelNewText").onclick = () => document.getElementById("newTextModal").classList.remove("open");
  document.getElementById("newTextModal").onclick = (e) => { if (e.target.id === "newTextModal") e.target.classList.remove("open"); };
  document.getElementById("saveNewText").onclick = async () => {
    const proj = currentProject();
    if (!proj) return;
    const title = document.getElementById("ntName").value.trim();
    const body = document.getElementById("ntBody").value.trim();
    if (!title || !body) return toast(tr("enterATitleAndBody"));
    const res = await send(projPath(proj, "/texts"), "POST", {
      title,
      kind: document.getElementById("ntKind").value,
      subtitle: document.getElementById("ntSub").value.trim(),
      body,
    });
    clearModalDrafts("newTextModal");
    document.getElementById("newTextModal").classList.remove("open");
    ui.textKey = `text:${res.text.id}`;
    toast(tr("textAdded"));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  };

  // Delegação global de rascunhos (salva cada tecla, descarta em 1 clique e suporta ⌘+Enter / Ctrl+Enter)
  const handleDraftInput = (e) => {
    const el = e.target;
    if (!el || !el.dataset?.draftKey || !("value" in el)) return;
    setDraft(el.dataset.draftKey, el.value);
    syncDraftBadges();
  };
  document.addEventListener("input", handleDraftInput);
  document.addEventListener("change", handleDraftInput);
  document.addEventListener("click", (e) => {
    const unreadBtn = e.target?.closest?.("[data-toggle-unread]");
    if (unreadBtn) {
      e.stopPropagation();
      toggleUnreadFromButton(unreadBtn);
      return;
    }
    const notifyBtn = e.target?.closest?.("[data-notify-agent]");
    if (notifyBtn) {
      e.stopPropagation();
      triggerNotifyAgent(notifyBtn);
      return;
    }
    const btn = e.target?.closest?.("[data-draft-discard]");
    if (!btn) return;
    const keys = String(btn.dataset.draftDiscard || "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const k of keys) {
      const base = draftBaselines.get(k) ?? "";
      clearDraft(k);
      document.querySelectorAll(`[data-draft-key="${CSS.escape(k)}"]`).forEach((el) => {
        if ("value" in el) el.value = base;
      });
    }
    syncDraftBadges();
    const focusId = btn.dataset.draftTarget;
    if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
    toast(tr("draftDiscarded"));
  });
  document.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.key !== "Enter") return;
    const el = e.target;
    const submitSel = el?.dataset?.draftSubmit;
    if (!submitSel) return;
    const submitBtn = document.querySelector(submitSel);
    if (submitBtn && !submitBtn.disabled) {
      e.preventDefault();
      submitBtn.click();
    }
  });

  let pointerDownSafetyTimer = null;
  let pointerFlushTimer = null;
  const activeMainPointers = new Set();
  const flushPendingAfterPointer = () => {
    clearTimeout(pointerFlushTimer);
    pointerFlushTimer = setTimeout(() => {
      pointerFlushTimer = null;
      if (!ui.pendingState) return;
      if (ui.recording || isRecBusy() || ui.reframing || ui.vaNoteEditing || ui.frameAnnotating || runtime.pointerDownInMain || isMainTextareaFocused() || isTextSelectionPopoverOpen()) return;
      const next = ui.pendingState;
      ui.pendingState = null;
      if (next.revision && next.revision === runtime.lastAppliedRevision) return;
      applyState(next, { force: true });
    }, 0);
  };
  const armPointerSafety = () => {
    clearTimeout(pointerDownSafetyTimer);
    pointerDownSafetyTimer = setTimeout(() => {
      pointerDownSafetyTimer = null;
      activeMainPointers.clear();
      if (!runtime.pointerDownInMain) return;
      runtime.pointerDownInMain = false;
      if (ui.pendingState) flushPendingAfterPointer();
    }, 4000);
  };
  const endPointerInMain = (ev) => {
    if (ev && typeof ev.pointerId === "number") {
      activeMainPointers.delete(ev.pointerId);
      if (activeMainPointers.size > 0) {
        armPointerSafety();
        return;
      }
    } else {
      activeMainPointers.clear();
    }
    clearTimeout(pointerDownSafetyTimer);
    pointerDownSafetyTimer = null;
    if (!runtime.pointerDownInMain) return;
    runtime.pointerDownInMain = false;
    if (ui.pendingState) flushPendingAfterPointer();
  };
  document.addEventListener("pointerdown", (e) => {
    const main = document.getElementById("main");
    if (!main || !main.contains(e.target)) return;
    if (typeof e.pointerId === "number") activeMainPointers.add(e.pointerId);
    runtime.pointerDownInMain = true;
    armPointerSafety();
  }, { capture: true, passive: true });
  window.addEventListener("pointermove", (e) => {
    if (!runtime.pointerDownInMain) return;
    if (e.pointerType === "mouse" && e.buttons === 0) {
      endPointerInMain();
      return;
    }
    armPointerSafety();
  }, { capture: true, passive: true });
  window.addEventListener("pointerup", endPointerInMain, { capture: true, passive: true });
  window.addEventListener("pointercancel", endPointerInMain, { capture: true, passive: true });
  window.addEventListener("blur", () => endPointerInMain());

  let pendingTextareaFlushTimer = null;
  document.addEventListener("focusout", (e) => {
    const t = e.target;
    if (!t || t.tagName !== "TEXTAREA" || !t.id || t.dataset?.preservingDom) return;
    const main = document.getElementById("main");
    if (!main || !main.contains(t)) return;
    clearTimeout(pendingTextareaFlushTimer);
    pendingTextareaFlushTimer = setTimeout(() => {
      pendingTextareaFlushTimer = null;
      if (!ui.pendingState) return;
      if (ui.recording || isRecBusy() || ui.reframing || ui.vaNoteEditing || ui.frameAnnotating || runtime.pointerDownInMain || isMainTextareaFocused() || isTextSelectionPopoverOpen()) return;
      const next = ui.pendingState;
      ui.pendingState = null;
      if (next.revision && next.revision === runtime.lastAppliedRevision) return;
      applyState(next, { force: true });
    }, 220);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      cancelAutoMarkSeen();
      flushActiveDesignAutoSave({ keepalive: true });
      flushActiveReelNoteAutoSave({ keepalive: true });
      flushActiveVaTextNoteAutoSave({ keepalive: true });
      flushAllVisibleDrafts();
      saveSessionState();
    } else if (document.visibilityState === "visible") {
      ensureLiveSync(true);
      syncAutoMarkSeen();
    }
  });
  window.addEventListener("pagehide", () => {
    cancelAutoMarkSeen();
    closeSSE();
    flushActiveDesignAutoSave({ keepalive: true });
    flushActiveReelNoteAutoSave({ keepalive: true });
    flushActiveVaTextNoteAutoSave({ keepalive: true });
    flushActiveRecordingOnPagehide();
    flushAllVisibleDrafts();
    saveSessionState();
  });
  window.addEventListener("beforeunload", (e) => {
    flushActiveDesignAutoSave({ keepalive: true });
    flushActiveReelNoteAutoSave({ keepalive: true });
    flushActiveVaTextNoteAutoSave({ keepalive: true });
    flushAllVisibleDrafts();
    saveSessionState();
    if (!runtime.isIntentionalReload && (hasActiveScreenDraft() || isRecBusy())) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  window.addEventListener("popstate", () => {
    const dl = parseUrlDeepLink();
    if (dl.hasAny && applyDeepLinkToState(dl)) {
      resetItemState();
      renderAll();
    }
  });
  window.addEventListener("pageshow", () => ensureLiveSync(true));
  window.addEventListener("focus", () => ensureLiveSync(true));
  window.addEventListener("online", () => {
    ensureLiveSync(true);
    syncPendingDesignDraftsToServer();
  });

  refreshState()
    .then(() => {
      connectSSE();
      fetchSystemStatus({ check: false });
      if (ui.mode === "hq") fetchHqData();
    })
    .catch((e) => toast(e.message));
}
