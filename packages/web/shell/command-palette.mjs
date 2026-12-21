import { applyDecisionFrame, applyTheme } from "./appearance.mjs";
import { applyState, renderAll } from "../core/runtime.mjs";
import { bucketOf } from "../core/buckets.mjs";
import { textItemsForProject } from "../modules/texts/model.mjs";
import { cancelAutoPanic, getInspector } from "../modules/design/controls.mjs";
import { getLang, t as tr, tCount as trCount } from "../core/i18n.mjs";
// Command palette (⌘K) and keyboard cheatsheet modals.
/* ───────── Paleta de Comandos (⌘K = Comandos · ⌘⇧K = Ir para) & Cheatsheet (?) ───────── */
import { STATUS_LABEL, currentProject, esc, projPath, runtime, safeSet, saveViewerPrefs, send, toast, ui } from "../core/context.mjs";
import { SHORTCUT_GROUPS } from "../core/keymap.mjs";
import { undoLast } from "../core/undo.mjs";
import {
  exitUpdatesQueue, isUpdatesQueueActive, startUpdatesQueue, totalUnreadCount,
} from "../core/updates-queue.mjs";
import { decide, requestAdjustAndComment, startDesignVoiceDictation } from "../modules/design/decisions.mjs";
import {
  setEvalExpanded, setLens, setPinMode, startAutoPanic, syncDesignHud, toggleInteractivePreview,
} from "../modules/design/hud.mjs";
import {
  allQueueItems, designModel, filteredItems, formatBundleDisplay, sortedBundles,
} from "../modules/design/model.mjs";
import { selectBundle, toggleFullscreen } from "../modules/design/navigation.mjs";
import { resetItemState } from "../modules/design/stage.mjs";
import { openReelFrameAnnotator } from "../modules/reels/frame-annotator.mjs";
import { toggleReelDraw } from "../modules/reels/inline-draw.mjs";
import { openReelScript, regenerateReelDraft, toggleReelCompare } from "../modules/reels/review-bind.mjs";
import { canCompareReel, reelReview } from "../modules/reels/review-state.mjs";
import {
  finalizeReelLiveNote, flushActiveVaTextNoteAutoSave, openReelLiveNoteTimePin,
} from "../modules/reels/live-note.mjs";
import {
  openReelLiveNoteForAdjust, decideReel, startReelVoiceDictationWithAdjust, toggleReelPlay,
} from "../modules/reels/playback.mjs";
import { decideText } from "../modules/texts/view.mjs";
import { activeWorkCountsForProject, isStripOpenOrPinned, toggleModeStrip } from "../ui/filmstrip.mjs";
import { openFeedbackReady } from "../ui/feedback-ready.mjs";
import { openHistoryModal } from "../ui/history.mjs";
import { ic } from "../ui/icons.mjs";
import { startRecording, stopRecording } from "../ui/recorder.mjs";
import { markRecMoment, toggleRecDrawTool, toggleRecMute } from "../ui/recorder/hud.mjs";
import { canUseDisplayMedia } from "../ui/tool-rail.mjs";
import { canvasShowing, lensAvailable } from "../modules/canvas/lens.mjs";
import { fitCanvas, resetCanvasLayout } from "../modules/canvas/view.mjs";
import { switchLens, switchMode, switchProject } from "./navigation.mjs";
import { setSysPop, switchLanguage } from "./system-popover.mjs";

let cmdReturnFocus = null;

let cmdActiveIdx = 0;

let cmdFiltered = [];

export let cmdTab = "commands"; // "commands" | "jump"

function buildCommandItems(tab = cmdTab) {
  const proj = currentProject();
  // On the Canvas, Stage item commands (decide, lenses, queue) do not apply to anything on screen.
  const onCanvas = canvasShowing();
  const isDesignItemVisible = Boolean(proj && ui.mode === "design" && !onCanvas);
  const m = isDesignItemVisible ? designModel(proj) : null;
  const cmds = [];

  if (tab === "jump") {
    // Visão 2 (⌘⇧K): Ir para Empresa / Revisão / Item / Reel / Texto
    cmds.push({
      id: "jump-hq",
      group: tr("portfolio"),
      label: tr("portfolioHqAllCompanies"),
      keys: "⌥0",
      searchText: "hq portfolio inicio home empresas projetos",
      run: () => switchMode("hq"),
    });
    for (const p of (ui.state?.projects || [])) {
      const cnt = activeWorkCountsForProject(p);
      const tot = cnt.design + cnt.reels + cnt.texts;
      cmds.push({
        id: `jump-proj-${p.id}`,
        group: tr("projectLabel"),
        dot: tot > 0 ? "todo" : "done",
        label: p.name || p.id,
        keys: p.id === ui.projectId ? tr("currentCount", { tot }) : tr("pendingShort", { tot }),
        searchText: `projeto empresa company ${p.id} ${p.name || ""} ${p.tagline || ""}`,
        run: () => switchProject(p.id, { announceToast: true }),
      });
    }
    if (proj && (proj.bundles?.length || 0) > 0) {
      sortedBundles(proj).forEach((b) => {
        const d = formatBundleDisplay(b, proj);
        const hasT = Boolean(b.technicalPolish?.length);
        const bTotal = (b.counts?.total || 0) + (hasT ? 1 : 0);
        const bDecided = (b.counts?.total || 0) - (b.counts?.pending || 0) + (hasT && b.technicalPolishApproved ? 1 : 0);
        const isCur = ui.mode === "design" && b.id === m?.bundle?.id;
        cmds.push({
          id: `rev-${b.id}`,
          group: tr("review"),
          dot: bDecided >= bTotal && bTotal > 0 ? "done" : "todo",
          label: `${d.displayTitle}${d.prTag ? ` · ${d.prTag}` : ""}`,
          keys: isCur ? tr("current", { bDecided, bTotal }) : `${bDecided}/${bTotal}`,
          searchText: `revisão revisao pacote bundle ${b.id} ${b.title} ${d.displayTitle} ${d.prTag}`,
          run: () => {
            ui.view = "stage"; // "Go to" names one item, and one item is what Stage shows.
            if (ui.mode !== "design") switchMode("design");
            selectBundle(b.id);
          },
        });
      });
    }
    if (proj) {
      const designBundle = m?.bundle || (proj.bundles || []).find((b) => b.id === ui.bundleId) || proj.bundles?.[0] || null;
      const designList = designBundle ? allQueueItems(designBundle) : [];
      const reelsList = proj.reels || [];
      const textsList = textItemsForProject(proj).all;

      const pushDesignItems = () => {
        designList.forEach((it, idx) => {
          const bkt = bucketOf("design", it, { proj, bundle: designBundle });
          cmds.push({
            id: `item-${it.id}`,
            group: "Design",
            dot: bkt,
            label: it.isTechnicalPolish ? it.title : `${it.id} · ${it.title}`,
            keys: `#${idx + 1}`,
            searchText: `design item ${it.id} ${it.title} ${it.surface || ""} ${it.rationale || ""} ${bkt}`,
            run: () => {
              ui.view = "stage";
              ui.mode = "design";
              safeSet("ls_mode", "design");
              ui.bundleId = designBundle.id;
              if (bkt === "out" && ui.bucketFilter.design === "active") {
                ui.bucketFilter.design = "out";
                ui.filter.status = "out";
              } else if (ui.bucketFilter.design !== "active" && ui.bucketFilter.design !== "all" && ui.bucketFilter.design !== bkt) {
                ui.bucketFilter.design = "active";
                ui.filter.status = "active";
              }
              ui.pinnedInFilter.design = null;
              const nextItems = filteredItems(designBundle, proj);
              const hit = nextItems.findIndex((x) => x.id === it.id);
              resetItemState();
              ui.designIdx = hit >= 0 ? hit : 0;
              renderAll();
            },
          });
        });
      };
      const pushReelItems = () => {
        reelsList.forEach((r) => {
          const bkt = bucketOf("reels", r, { proj });
          cmds.push({
            id: `reel-item-${r.id}`,
            group: tr("video"),
            dot: bkt,
            label: r.title,
            keys: STATUS_LABEL[r.status] || r.status,
            searchText: `video vídeo videos vídeos reel ${r.id} ${r.title} ${r.hook || ""} ${r.status} ${bkt}`,
            run: () => {
              ui.view = "stage";
              ui.mode = "reels";
              safeSet("ls_mode", "reels");
              if (bkt === "out" && ui.bucketFilter.reels === "active") ui.bucketFilter.reels = "out";
              else if (ui.bucketFilter.reels !== "active" && ui.bucketFilter.reels !== "all" && ui.bucketFilter.reels !== bkt) ui.bucketFilter.reels = "active";
              finalizeReelLiveNote({ clearInput: true });
              ui.pinnedInFilter.reels = null;
              ui.reelId = r.id;
              ui.reelTimeCursor = -1;
              renderAll();
            },
          });
        });
      };
      const pushTextItems = () => {
        textsList.forEach((t) => {
          const bkt = bucketOf("texts", t, { proj });
          cmds.push({
            id: `text-item-${t.key}`,
            group: tr("textLabel"),
            dot: bkt,
            label: t.title,
            keys: t.kindLabel,
            searchText: `texto copy roteiro ${t.title} ${t.subtitle || ""} ${t.kindLabel} ${bkt}`,
            run: () => {
              ui.view = "stage";
              ui.mode = "texts";
              safeSet("ls_mode", "texts");
              if (bkt === "out" && ui.bucketFilter.texts === "active") ui.bucketFilter.texts = "out";
              else if (ui.bucketFilter.texts !== "active" && ui.bucketFilter.texts !== "all" && ui.bucketFilter.texts !== bkt) ui.bucketFilter.texts = "active";
              flushActiveVaTextNoteAutoSave();
              ui.pinnedInFilter.texts = null;
              ui.textKey = t.key;
              ui.textNoteCursor = -1;
              renderAll();
            },
          });
        });
      };
      const order = {
        design: [pushDesignItems, pushReelItems, pushTextItems],
        reels: [pushReelItems, pushTextItems, pushDesignItems],
        texts: [pushTextItems, pushReelItems, pushDesignItems],
        guide: [pushDesignItems, pushReelItems, pushTextItems],
      }[ui.mode] || [pushDesignItems, pushReelItems, pushTextItems];
      order.forEach((fn) => fn());
    }
    return cmds;
  }

  // Visão 1 (⌘K): Comandos & Ações · Top comandos primeiro!
  const upd = runtime.sysStatus?.update || null;
  const unreadTotal = totalUnreadCount(ui.state);
  if (unreadTotal > 0) {
    cmds.push({
      id: "act-updates-queue",
      group: tr("topCommands"),
      dot: "unread",
      label: tr("openUpdatesQueueCmd"),
      keys: trCount("updatedCount", { count: unreadTotal }),
      searchText: "novidades updates inbox fila azulzinho unread atualizados agente",
      run: () => startUpdatesQueue(),
    });
  }
  if (isUpdatesQueueActive()) {
    cmds.push({
      id: "act-exit-updates-queue",
      group: tr("topCommands"),
      label: tr("exitUpdatesQueueCmd"),
      searchText: "sair fila novidades updates exit queue",
      run: () => { exitUpdatesQueue(); renderAll(); },
    });
  }
  if (proj && lensAvailable() && ui.mode !== "hq") {
    cmds.push(ui.view === "canvas"
      ? { id: "lens-view-stage", group: tr("topCommands"), label: tr("switchToStage"), searchText: "stage palco carousel carrossel canvas lens lente view", run: () => switchLens("stage") }
      : { id: "lens-view-canvas", group: tr("topCommands"), label: tr("switchToCanvas"), searchText: "canvas spatial espacial board quadro lens lente view", run: () => switchLens("canvas") });
  }
  if (onCanvas) {
    cmds.push(
      { id: "canvas-fit", group: tr("canvasLensCanvas"), label: tr("canvasFitAll"), keys: "1", searchText: "fit zoom enquadrar tudo canvas", run: () => fitCanvas() },
      { id: "canvas-reset", group: tr("canvasLensCanvas"), label: tr("canvasResetLayout"), searchText: "reset layout reorganizar arrumar canvas", run: () => resetCanvasLayout() }
    );
  }
  cmds.push(
    { id: "feedback-ready", group: tr("topCommands"), label: tr("feedbackReady"), searchText: "feedback ready pronto enviar", run: openFeedbackReady },
    { id: "vp-full", group: tr("topCommands"), label: document.fullscreenElement ? tr("exitFullScreen") : tr("fullScreen"), keys: "F", searchText: "fullscreen tela cheia expandir", run: () => toggleFullscreen() },
    { id: "act-cheat", group: tr("topCommands"), label: tr("keyboardShortcuts"), keys: "?", searchText: "ajuda teclado shortcuts cheatsheet", run: () => openCheatsheet() },
    {
      id: "sys-updates",
      group: tr("topCommands"),
      dot: upd?.updateAvailable ? "warn" : "done",
      label: upd?.updateAvailable ? tr("updateAvailableOpenSystemSettings") : tr("systemConnectionAndUpdatesStableNightly"),
      keys: upd?.currentVersion ? `v${upd.currentVersion}` : tr("update"),
      searchText: "update atualizacao versao nightly estavel stable tailnet t3 connect sistema",
      run: () => setSysPop(true),
    },
    {
      id: "act-language",
      group: tr("system"),
      label: tr("toggleLanguage"),
      searchText: "language idioma en pt-br english português",
      run: () => switchLanguage(getLang() === "en" ? "pt-BR" : "en"),
    },
    {
      id: "act-theme",
      group: tr("topCommands"),
      label: tr("toggleThemeTo", { value: document.documentElement.dataset.theme === "light" ? tr("toDark") : tr("toLight") }),
      keys: tr("theme"),
      searchText: "tema dark light claro escuro cor",
      run: () => applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"),
    },
    {
      id: "act-decision-frame",
      group: tr("system"),
      label: tr("toggleDecisionHighlightTo", { value: ui.decisionFrame ? tr("turnOff") : tr("turnOn") }),
      keys: ui.decisionFrame ? tr("on") : tr("off"),
      searchText: "borda destaque decisao status frame highlight border stage",
      run: () => {
        applyDecisionFrame(!ui.decisionFrame);
        toast(ui.decisionFrame ? tr("decisionHighlightEnabled") : tr("decisionHighlightDisabled"));
      },
    }
  );
  if (proj) {
    cmds.push(
      {
        id: "proj-history",
        group: tr("projectLabel"),
        label: tr("historyAndArchives"),
        keys: tr("history"),
        searchText: "historico arquivados descartados restaurar desfazer log",
        run: () => openHistoryModal({ tab: "archived" }),
      },
      {
        id: "act-settle",
        group: tr("topCommands"),
        label: tr("archiveCompletedItemsInInboxZero", { value: proj.name }),
        keys: "Settle",
        searchText: "settle arquivar limpar inbox zero concluidos",
        run: async () => {
          const res = await send(projPath(proj, "/settle"), "POST", { dryRun: false });
          const tot = (res?.bundlesArchived || 0) + (res?.textsArchived || 0) + (res?.reelsArchived || 0);
          toast(tot > 0
            ? tr("archivedReviewsTextsVideos", { first: res.bundlesArchived, second: res.textsArchived, third: res.reelsArchived })
            : tr("queueAlreadyClearNothingReadyToArchive"));
          if (res?.state) applyState(res.state, { force: true });
        },
      }
    );
  }
  if (ui.rec.active) {
    cmds.push(
      { id: "rec-stop", group: tr("recording"), dot: "out", label: tr("stopAndSaveReviewRecording"), keys: "⇧R", searchText: "parar salvar gravacao video revisao stop rec", run: () => stopRecording() },
      { id: "rec-mark", group: tr("recording"), label: tr("markAMomentInTheRecording"), keys: "M", searchText: "marcar capitulo momento flag gravacao", run: () => markRecMoment() },
      { id: "rec-draw", group: tr("recording"), label: ui.rec.tool === "interact" ? tr("enablePenTelestrator") : tr("resumeInteraction"), keys: "T", searchText: "desenhar caneta seta retangulo telestrator", run: () => toggleRecDrawTool() },
      { id: "rec-mute", group: tr("recording"), label: ui.rec.muted ? tr("unmuteRecordingMicrophone") : tr("muteRecordingMicrophone"), keys: "Mic", searchText: "mutar microfone audio gravacao", run: () => toggleRecMute() }
    );
  } else if (["design", "reels", "texts", "hq", "guide"].includes(ui.mode) && !onCanvas) {
    cmds.push({
      id: "rec-start-stage",
      group: tr("recording"),
      dot: "out",
      label: ["hq", "guide"].includes(ui.mode) ? tr("recordGlobalReviewContinuous") : tr("recordReviewStage"),
      keys: "⇧R",
      searchText: "gravar revisao video tela palco global continua rec telestrator audio",
      run: () => startRecording({ scope: "stage" }),
    });
    if (canUseDisplayMedia()) {
      cmds.push({
        id: "rec-start-screen",
        group: tr("recording"),
        label: tr("recordReviewFullScreenWindow"),
        keys: tr("screenLabel"),
        searchText: "gravar tela screen capture janela revisao rec",
        run: () => startRecording({ scope: "screen" }),
      });
    }
  }
  if (["design", "reels", "texts"].includes(ui.mode) && !onCanvas) {
    cmds.push({
      id: "act-strip",
      group: tr("queue"),
      label: isStripOpenOrPinned(ui.mode) ? tr("closeQueueFilmstrip") : tr("openQueueFilmstripAndFilters"),
      keys: "Q",
      searchText: "filmstrip carrossel fila filtros todos status",
      run: () => toggleModeStrip(ui.mode),
    });
  }
  if (isDesignItemVisible && m?.item) {
    cmds.push(
      { id: "lens-panic", group: "Design", label: tr("flipLensAB"), keys: tr("escSpace"), run: () => setLens("panic") },
      { id: "lens-auto", group: "Design", label: (ui.autoPanicActive || ui.autoPanicWanted) ? tr("stopAutoFlip") : tr("startAutoFlip"), keys: "P", run: () => ((ui.autoPanicActive || ui.autoPanicWanted) ? cancelAutoPanic() : startAutoPanic(true)) },
      { id: "lens-slider", group: "Design", label: tr("sliderCurtainLens"), keys: "S", run: () => setLens("slider") },
      { id: "lens-overlay", group: "Design", label: tr("overlayLens"), keys: "O", run: () => getInspector()?.cycleOverlay?.() },
      { id: "lens-mosaic", group: "Design", label: tr("mosaicLens2UpGrid"), keys: "M", run: () => getInspector()?.cycleMosaic?.() },
      ...(m.hasPreview ? [{ id: "lens-interactive", group: "Design", label: ui.interactive ? tr("returnToVisualComparison") : tr("openInteractiveHtmlPreview"), keys: "X", run: () => toggleInteractivePreview() }] : []),
      { id: "vp-zoom", group: "Design", label: tr("toggleZoomFit100"), keys: "Z", run: () => getInspector()?.toggleZoom?.() },
      { id: "vp-columns", group: "Design", label: ui.columns ? tr("disableLongPageColumns") : tr("enableLongPageColumns"), keys: "L", run: () => { ui.columns = !ui.columns; saveViewerPrefs(); getInspector()?.setState?.({ columns: ui.columns }, "columns"); syncDesignHud(); } },
      { id: "vp-bands", group: "Design", label: ui.bands ? tr("disableBandAlignment") : tr("enableBandAlignment"), keys: "B", run: () => getInspector()?.toggleBands?.() },
      { id: "act-approve", group: tr("decision"), label: tr("approveCurrentVariantAndAdvance"), keys: "A", run: () => decide("approved", { advance: true }) },
      { id: "act-adjust", group: tr("decision"), label: tr("markForChangesAndOpenNote"), keys: "C", run: () => requestAdjustAndComment() },
      { id: "act-voice", group: tr("decision"), label: ui.recording ? tr("stopVoiceRecordingAndTranscribe") : tr("recordAVoiceNote"), keys: "G · ⌥G · ⌘⇧M", searchText: "voz gravar microfone audio ditar transcrever stt", run: () => startDesignVoiceDictation() },
      { id: "act-pin", group: tr("decision"), label: tr("addASpatialPinComment"), keys: "Shift+C", run: () => setPinMode(!ui.pinMode) },
      { id: "act-reject", group: tr("decision"), label: tr("rejectItem"), keys: "R", run: () => decide("rejected") },
      { id: "act-pending", group: tr("decision"), label: tr("returnToPending"), keys: "U", run: () => decide("pending") },
      { id: "act-undo", group: tr("decision"), label: tr("undoLastDecisionNote"), keys: "⌘Z", run: () => undoLast("design") },
      { id: "act-eval", group: "Design", label: tr("expandCollapseEvaluationSignal"), keys: "E", run: () => setEvalExpanded(!ui.evalExpanded) }
    );
  }
  if (proj && ui.mode === "reels" && !onCanvas && (proj.reels?.length || 0) > 0) {
    cmds.push(
      { id: "reel-play", group: tr("video"), label: tr("playPauseVideo"), keys: tr("space"), searchText: "video vídeo reel play pause", run: () => toggleReelPlay() },
      { id: "reel-voice", group: tr("video"), label: ui.recording ? tr("stopVoiceRecordingAndSave") : tr("pauseAndRecordATimestampedVoiceNote"), keys: "G · ⌥G · ⌘⇧M", searchText: "voz gravar microfone audio ditar transcrever stt video vídeo reel", run: () => startReelVoiceDictationWithAdjust() },
      { id: "reel-approve", group: tr("video"), label: tr("approveDraft"), keys: "A", searchText: "video vídeo reel aprovar", run: () => decideReel("approved_draft") },
      { id: "reel-final", group: tr("video"), label: tr("releaseFinalHdAfterApproval"), keys: "Shift+A", searchText: "video vídeo reel final hd", run: () => decideReel("ready_for_final") },
      { id: "reel-adjust", group: tr("video"), label: tr("pauseRequestChangesAndOpenLiveNote"), keys: "C", searchText: "video vídeo reel ajustar nota", run: () => openReelLiveNoteForAdjust() },
      { id: "reel-pin", group: tr("video"), label: tr("addATimestampedNoteWithoutChangingStatus"), keys: "Enter · Shift+C", searchText: "video vídeo reel tempo pino enter", run: () => openReelLiveNoteTimePin() },
      { id: "reel-draw", group: tr("video"), label: tr("drawHint"), searchText: "desenhar draw seta caneta retangulo linha arrow pen video vídeo reel", run: () => toggleReelDraw(true) },
      { id: "reel-annotate-frame", group: tr("video"), label: tr("annotateThePausedVideoFrame"), keys: "Frame", searchText: "anotar frame desenhar seta caneta retangulo imagem video vídeo reel", run: () => openReelFrameAnnotator() },
      { id: "reel-discard", group: tr("video"), label: tr("discardVideoZToUndo"), keys: "R", searchText: "video vídeo reel descartar", run: () => decideReel("discarded") },
      { id: "reel-undo", group: tr("video"), label: tr("undoLastActionNote"), keys: "⌘Z", searchText: "video vídeo reel desfazer", run: () => undoLast("reels") },
      { id: "reel-rerender", group: tr("video"), label: tr("regenerateDraft"), searchText: "video vídeo reel render rascunho regenerar draft", run: () => regenerateReelDraft().catch((e) => toast(e.message)) }
    );
    // Shown only for the reel that has them: an earlier cut to compare against, a script behind the transcript.
    const reel = proj.reels.find((r) => r.id === ui.reelId);
    if (canCompareReel(reel)) {
      cmds.push({ id: "reel-compare", group: tr("video"), label: tr(reelReview.compareOn ? "hideComparison" : "compareWithPrevious"), searchText: "comparar compare antes depois before after split flip diff diferença video vídeo reel", run: () => toggleReelCompare() });
    }
    if (reel?.script) {
      cmds.push({ id: "reel-script", group: tr("video"), label: tr("openScript"), searchText: "roteiro script video vídeo reel", run: () => openReelScript() });
    }
  }
  if (proj && ui.mode === "texts" && !onCanvas) {
    cmds.push(
      { id: "text-approve", group: tr("textLabel"), label: tr("approveText"), keys: "A", searchText: "texto aprovar ok", run: () => decideText("approved") },
      { id: "text-adjust", group: tr("textLabel"), label: tr("requestChangesToText"), keys: "C", searchText: "texto ajustar nota", run: () => decideText("needs_changes", { openDrawer: true }) },
      { id: "text-reject", group: tr("textLabel"), label: tr("rejectTextZUndoes"), keys: "N", searchText: "texto rejeitar descartar", run: () => decideText("rejected") },
      { id: "text-voice", group: tr("textLabel"), label: tr("recordAVoiceNoteOnTheSelected"), keys: "G · ⌘⇧M", searchText: "voz gravar microfone audio ditar", run: () => runtime.activeVaActionBridge?.startVoice?.() },
      { id: "text-note", group: tr("textLabel"), label: tr("openALiveNoteOnTheSelected"), keys: "C", run: () => runtime.activeVaActionBridge?.openNote?.() },
      { id: "text-reframe", group: tr("textLabel"), label: tr("reframeSelectedPassage"), keys: "R", run: () => runtime.activeVaActionBridge?.reframe?.() },
      { id: "text-undo", group: tr("textLabel"), label: tr("undoLastActionReframe"), keys: "⌘Z", run: () => undoLast("texts") }
    );
  }
  cmds.push(
    { id: "mode-hq", group: tr("modes"), label: tr("portfolioHqOverview"), keys: "⌥0", searchText: "hq portfolio inicio home empresas projetos", run: () => switchMode("hq") },
    { id: "mode-design", group: tr("modes"), label: tr("goToDesign"), keys: "⌥1", run: () => switchMode("design") },
    { id: "mode-reels", group: tr("modes"), label: tr("goToVideos"), keys: "⌥2", searchText: "videos vídeos reels video", run: () => switchMode("reels") },
    { id: "mode-texts", group: tr("modes"), label: tr("goToCopy"), keys: "⌥3", run: () => switchMode("texts") },
    { id: "mode-guide", group: tr("modes"), label: tr("goToGuide"), keys: "⌥4", run: () => switchMode("guide") },
    {
      id: "a11y-single-keys",
      group: tr("accessibility"),
      label: tr("singleKeyShortcutsWcag214", { value: ui.singleKeyShortcuts ? tr("on") : tr("off") }),
      keys: "WCAG",
      run: () => {
        ui.singleKeyShortcuts = !ui.singleKeyShortcuts;
        safeSet("ls_single_keys", ui.singleKeyShortcuts ? "1" : "0");
        getInspector()?.setState?.({ singleKeyShortcuts: ui.singleKeyShortcuts }, "a11y");
        toast(ui.singleKeyShortcuts ? tr("singleKeyShortcutsOn") : tr("singleKeyShortcutsOff"));
      },
    }
  );
  return cmds;
}

export function setCommandTab(nextTab) {
  cmdTab = nextTab === "jump" ? "jump" : "commands";
  cmdActiveIdx = 0;
  document.querySelectorAll("[data-cmd-tab]").forEach((b) => {
    const on = b.dataset.cmdTab === cmdTab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
  const input = document.getElementById("cmdInput");
  if (input) {
    input.placeholder = cmdTab === "jump"
      ? tr("jumpPlaceholder")
      : tr("searchCommandsToolsOrActions");
  }
  renderCommandList();
}

function setCommandActiveIndex(nextIdx, { scroll = true } = {}) {
  const input = document.getElementById("cmdInput");
  const list = document.getElementById("cmdList");
  if (!input || !list || !cmdFiltered.length) return;
  const prevIdx = cmdActiveIdx;
  cmdActiveIdx = Math.max(0, Math.min(cmdFiltered.length - 1, nextIdx));
  const prevEl = list.querySelector(`#cmd-opt-${prevIdx}`);
  if (prevEl) prevEl.setAttribute("aria-selected", "false");
  const nextEl = list.querySelector(`#cmd-opt-${cmdActiveIdx}`);
  if (nextEl) {
    nextEl.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", nextEl.id);
    if (scroll) nextEl.scrollIntoView({ block: "nearest" });
  }
}

function getCommandPageStep() {
  const list = document.getElementById("cmdList");
  if (!list) return 8;
  const sample = list.querySelector(".cmd-opt");
  const rowH = sample ? Math.max(28, sample.offsetHeight + 2) : 36;
  return Math.max(1, Math.floor(list.clientHeight / rowH) - 1);
}

function renderCommandList() {
  const input = document.getElementById("cmdInput");
  const list = document.getElementById("cmdList");
  if (!input || !list) return;
  const q = input.value.trim().toLowerCase();
  const all = buildCommandItems();
  cmdFiltered = q ? all.filter((c) => `${c.group} ${c.label} ${c.keys} ${c.searchText || ""}`.toLowerCase().includes(q)) : all;
  if (cmdActiveIdx >= cmdFiltered.length) cmdActiveIdx = Math.max(0, cmdFiltered.length - 1);
  list.innerHTML = cmdFiltered.length
    ? cmdFiltered.map((c, idx) => `<button type="button" tabindex="-1" class="cmd-opt" role="option" id="cmd-opt-${idx}" aria-selected="${idx === cmdActiveIdx}" data-cmd-idx="${idx}">
        <span class="cmd-main">${c.dot ? `<span class="dot ${esc(c.dot)}" aria-hidden="true"></span>` : ""}<span class="cmd-grp">${esc(c.group)}</span><span style="overflow:hidden;text-overflow:ellipsis">${esc(c.label)}</span></span>
        ${c.keys ? `<kbd>${esc(c.keys)}</kbd>` : ""}
      </button>`).join("")
    : `<div class="muted" style="padding:14px;text-align:center">${tr("noCommandsFound")}</div>`;
  list.scrollTop = 0;
  if (cmdFiltered.length) {
    input.setAttribute("aria-activedescendant", `cmd-opt-${cmdActiveIdx}`);
    list.querySelector(`#cmd-opt-${cmdActiveIdx}`)?.scrollIntoView({ block: "nearest" });
  } else {
    input.removeAttribute("aria-activedescendant");
  }
  list.querySelectorAll("[data-cmd-idx]").forEach((btn) => {
    btn.onclick = () => executeCommand(Number(btn.dataset.cmdIdx));
  });
}

function executeCommand(idx) {
  const cmd = cmdFiltered[idx];
  closeCommandPalette();
  if (cmd) Promise.resolve(cmd.run()).catch((err) => toast(err.message));
}

export function openCommandPalette(tab = "commands") {
  cmdReturnFocus = document.activeElement;
  ui.cmdOpen = true;
  cmdActiveIdx = 0;
  const modal = document.getElementById("cmdModal");
  const input = document.getElementById("cmdInput");
  modal.classList.add("open");
  input.value = "";
  setCommandTab(tab);
  requestAnimationFrame(() => input.focus());
}

function restoreFocusFromModal() {
  const target = cmdReturnFocus;
  cmdReturnFocus = null;
  if (!target) return;
  if (target.id === "designInspector") {
    getInspector()?.focusStage?.();
  } else {
    target.focus?.({ preventScroll: true });
  }
}

export function closeCommandPalette() {
  ui.cmdOpen = false;
  document.getElementById("cmdInput")?.blur();
  document.getElementById("cmdModal")?.classList.remove("open");
  restoreFocusFromModal();
}

export function openCheatsheet() {
  cmdReturnFocus = document.activeElement;
  ui.cheatOpen = true;
  renderCheatsheet();
  document.getElementById("cheatModal").classList.add("open");
  requestAnimationFrame(() => document.getElementById("closeCheat")?.focus());
}

function renderCheatsheet() {
  const groups = SHORTCUT_GROUPS;
  document.getElementById("closeCheat").innerHTML = ic("x");
  const toggleBtn = document.getElementById("btnToggleSingleKeys");
  toggleBtn.textContent = tr("singleKeys", { value: ui.singleKeyShortcuts ? tr("on") : tr("off") });
  toggleBtn.classList.toggle("on", ui.singleKeyShortcuts);
  const workflowsHtml = `<div class="cheat-workflows">
    <span class="lbl">${tr("quickWorkflows")}</span>
    <div class="cheat-wf-grid">
      <div class="cheat-wf">
        <strong>${tr("videosPauseNote")}</strong>
        <span><kbd>${tr("space")}</kbd> ${tr("playsAndPausesVideo")} <kbd>Enter</kbd> ${tr("pausesAndOpensANoteAt")} <code>@MM:SS</code> ${tr("type")} <kbd>Esc</kbd> ${tr("returnsToTheVideo")} <kbd>${tr("space")}</kbd> ${tr("resumesPlayback")}</span>
      </div>
      <div class="cheat-wf">
        <strong>${tr("voiceRecordingGlobal")}</strong>
        <span><kbd>⇧R</kbd> ${tr("whilePlayingAVideoOnAScreen")} <code>agent-packet.json</code>.</span>
      </div>
      <div class="cheat-wf">
        <strong>${tr("designCopy")}</strong>
        <span><kbd>${tr("space")}</kbd> flip · <kbd>O</kbd> ${tr("mapDifference")} <kbd>A</kbd>/<kbd>C</kbd>/<kbd>R</kbd> ${tr("toDecideInCopyClickASentence")} <kbd>R</kbd> ${tr("toReframe")}</span>
      </div>
    </div>
  </div>`;
  document.getElementById("cheatGrid").innerHTML = workflowsHtml + groups.map((g) => `<div class="cheat-sec">
    <span class="lbl">${esc(g.title)}</span>
    ${g.items.map((it) => `<div class="cheat-row"><span>${esc(it.label)}</span><kbd>${esc(it.keys)}</kbd></div>`).join("")}
  </div>`).join("");
}

export function closeCheatsheet() {
  ui.cheatOpen = false;
  document.getElementById("cheatModal")?.classList.remove("open");
  restoreFocusFromModal();
}

// Wires the command palette and cheatsheet modals (tabs, list keys, dismissal, single-key toggle).
export function bindCommandPalette() {
  document.addEventListener("studio-language-change", () => {
    if (ui.cmdOpen) setCommandTab(cmdTab);
    if (ui.cheatOpen) renderCheatsheet();
  });
  document.querySelectorAll("[data-cmd-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setCommandTab(btn.dataset.cmdTab);
      document.getElementById("cmdInput")?.focus();
    });
  });
  document.getElementById("cmdInput")?.addEventListener("input", () => { cmdActiveIdx = 0; renderCommandList(); });
  document.getElementById("cmdModal")?.addEventListener("keydown", (e) => {
    if (!ui.cmdOpen) return;
    const input = document.getElementById("cmdInput");
    if (e.key === "Tab") {
      e.preventDefault();
      setCommandTab(cmdTab === "commands" ? "jump" : "commands");
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex((cmdActiveIdx + 1) % cmdFiltered.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex((cmdActiveIdx - 1 + cmdFiltered.length) % cmdFiltered.length);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex(Math.min(cmdFiltered.length - 1, cmdActiveIdx + getCommandPageStep()));
    } else if (e.key === "PageUp") {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex(Math.max(0, cmdActiveIdx - getCommandPageStep()));
    } else if (e.key === "Home" && (!input?.value || e.target !== input)) {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex(0);
    } else if (e.key === "End" && (!input?.value || e.target !== input)) {
      e.preventDefault();
      if (cmdFiltered.length) setCommandActiveIndex(cmdFiltered.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeCommand(cmdActiveIdx);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCommandPalette();
    }
  });
  document.getElementById("cmdModal")?.addEventListener("click", (e) => { if (e.target.id === "cmdModal") closeCommandPalette(); });
  document.getElementById("closeCheat")?.addEventListener("click", closeCheatsheet);
  document.getElementById("cheatModal")?.addEventListener("click", (e) => { if (e.target.id === "cheatModal") closeCheatsheet(); });
  document.getElementById("btnToggleSingleKeys")?.addEventListener("click", () => {
    ui.singleKeyShortcuts = !ui.singleKeyShortcuts;
    safeSet("ls_single_keys", ui.singleKeyShortcuts ? "1" : "0");
    getInspector()?.setState?.({ singleKeyShortcuts: ui.singleKeyShortcuts }, "a11y");
    const btn = document.getElementById("btnToggleSingleKeys");
    btn.textContent = tr("singleKeys", { value: ui.singleKeyShortcuts ? tr("on") : tr("off") });
    btn.classList.toggle("on", ui.singleKeyShortcuts);
  });
}
