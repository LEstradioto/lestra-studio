import { applyArenaDefaultLens, itemArenaState, itemScopeKey } from "./arena-state.mjs";
import { bucketOf, isRegression } from "../../core/buckets.mjs";
import { getLang, t as tr } from "../../core/i18n.mjs";
// Design mode entry: loads the inspector bundle, renders the view and registers the recorder context.
import { apiUrl, esc, runtime, ui } from "../../core/context.mjs";
import { getUpdatesQueueSnapshot } from "../../core/updates-queue.mjs";
import { decisionFrameMeta, decisionTabHtml } from "../../ui/decision-frame.mjs";
import {
  bucketFilterShortLabel, countBuckets, isStripOpenOrPinned, statusRulerHtml, stripDotsHtml,
} from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { registerRecContextProvider } from "../../ui/recorder/context.mjs";
import { unreadHudPillHtml } from "../../ui/review-cards.mjs";
import { renderRecRailItem, renderToolRail } from "../../ui/tool-rail.mjs";
import { batchBarHtml } from "./batch.mjs";
import { groupActionBarHtml, resetGroupBundleState } from "./group.mjs";
import { nerdMetricsBarHtml, nerdMetricsButtonHtml } from "./metrics.mjs";
import {
  activeViewedVariant, allQueueItems, assetUrl, designModel, formatBundleDisplay, isInvalidCapture,
  itemHasAlerts, itemVersionToken,
} from "./model.mjs";
import { designRecContext, renderInspectorFallback, syncInspectorFromModel } from "./stage.mjs";
import {
  decisionPillHtml, drawerHtml, evalSignalHtml, hudAbZoneHtml, lensParamStripHtml, modifierWordsHtml,
  progressBarHtml, reviewSwitcherPopover, stackIndicatorHtml, variantRailHtml,
} from "./templates.mjs";

// The keyboard needs only the resolver, so it must not wait for the whole inspector on startup.
import(apiUrl("/inspector/shortcuts.mjs")).then((mod) => { runtime.eyeballMod ??= mod; }, () => {});

// Load <eyeball-inspector> ESM bundle respecting BASE
export const inspectorReady = import(apiUrl("/inspector/index.mjs"))
  .then((mod) => {
    runtime.eyeballMod = mod;
    if (ui.state && ui.mode === "design") syncInspectorFromModel({ resetCamera: false });
    return mod;
  })
  .catch((err) => {
    runtime.inspectorLoadFailed = true;
    console.error("[eyeball-inspector] load error:", err);
    if (ui.state && ui.mode === "design") renderInspectorFallback();
    return null;
  });

export function renderDesign(proj) {
  const m = designModel(proj);
  if (!m.bundle) {
    resetGroupBundleState("");
    return `<section class="dz"><div class="empty">
      <h3>${tr("noDesignReviews")}</h3>
      <div>${tr("importAReview")} <span class="mono">/design-overhaul</span>:</div>
      <code>${tr("importBundleExample", { value: esc(proj.id) })}</code>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:4px">
        <button class="btn" id="btnOpenHistoryDesign" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button>
      </div>
    </div></section>`;
  }
  const { bundle, bundles, items, item } = m;
  applyArenaDefaultLens(proj, bundle, item);
  resetGroupBundleState(`${proj.id}::${bundle.id}`);
  const allBundleItems = allQueueItems(bundle);
  const surfaceScoped = ui.filter.surface !== "all" ? allBundleItems.filter((i) => i.surface === ui.filter.surface) : allBundleItems;
  const bCounts = countBuckets("design", surfaceScoped, { proj, bundle });
  const total = bCounts.total;
  const decided = bCounts.done + bCounts.warn + bCounts.out;
  const actionableTotal = bCounts.unchanged > 0 ? Math.max(0, total - bCounts.unchanged) : total;
  const revProgText = bCounts.unchanged > 0 && actionableTotal === 0
    ? tr("unchangedSummary", { value: bCounts.unchanged })
    : `${decided}/${actionableTotal}`;
  const lens = m.hasPair || ui.lens === "mosaic" ? ui.lens : "panic";
  const dec = item?.decision || "pending";
  const disp = formatBundleDisplay(bundle, proj);
  const isTechCard = Boolean(item?.isTechnicalPolish);
  const stageDecStatus = isTechCard ? (bundle.technicalPolishApproved ? "approved" : "pending") : dec;
  const decMeta = item ? decisionFrameMeta(stageDecStatus) : null;
  const invalidCap = Boolean(item && !isTechCard && isInvalidCapture(item));
  const isAllUnchangedRegression = ui.bucketFilter.design === "active" && bCounts.active === 0 && bCounts.error === 0 && bCounts.unchanged > 0 && (bundle.kind === "regression" || bCounts.unchanged === bCounts.total);
  const showInteractive = Boolean(item && !isTechCard && m.hasPreview && (!m.hasImage || ui.interactive));
  if (!showInteractive && ui.interactiveFullscreen) {
    ui.interactiveFullscreen = false;
  }
  const activeIvp = item ? (ui.interactiveViewportByItem[itemScopeKey(proj, bundle, item)] || (ui.interactiveFullscreen && m.previewViewport !== "mobile" ? "fit" : m.previewViewport || ui.interactiveViewport || "fit")) : "fit";
  const fsVariants = item && Array.isArray(item.variants) && item.variants.length > 1 ? item.variants : [];
  const fsArena = item ? itemArenaState(bundle, item, proj) : null;
  const fsBlind = Boolean(fsArena?.blind);
  const viewedVarId = item ? activeViewedVariant(item, proj, bundle) : "";
  const isFsInteractive = Boolean(showInteractive && ui.interactiveFullscreen);
  const stripOpen = isStripOpenOrPinned("design");
  const stripPeek = Boolean(ui.stripPeek.design && !stripOpen);
  const stripPinned = Boolean(ui.stripPinned.design);
  const filterBadge = bucketFilterShortLabel(ui.bucketFilter.design, { regression: isRegression(bundle) });
  const hasFilter = Boolean(filterBadge || ui.filter.surface !== "all");
  const stripSig = `${bundle.id}|${ui.bucketFilter.design}|${ui.filter.surface}|` + items.map((it) => {
    const thumbRel = it.isTechnicalPolish ? "" : (it.variants?.[0]?.afterImage || it.afterImage || it.beforeImage || "");
    const ver = it.isTechnicalPolish ? "" : itemVersionToken(it);
    return `${it.id}:${ver}:${thumbRel}`;
  }).join(",");

  const hasVrail = Boolean(item && !isTechCard && (m.hasPair || (item.variants?.length || 0) >= 2));
  const hasRail = Boolean(item && !isTechCard);
  const designLensesHtml = hasRail && m.hasImage && (m.hasPair || (item.variants?.length || 0) > 1)
    ? `<div class="seg tr-lens-seg" id="lensSeg" role="radiogroup" aria-label="${tr("comparisonLens")}">
        <button type="button" role="radio" data-lens="panic" aria-checked="${!showInteractive && lens === "panic"}" tabindex="${!showInteractive && lens === "panic" ? "0" : "-1"}" class="tr-lens-btn ${!showInteractive && lens === "panic" ? "on" : ""}" title="${tr("flipSpaceEsc")}" aria-label="${tr("flip")}" data-tip="${tr("flip")}" data-kbd="Esc">${ic("single")}<span class="tr-lens-lbl">${tr("flip")}</span></button>
        <button type="button" role="radio" data-lens="slider" aria-checked="${!showInteractive && lens === "slider"}" tabindex="${!showInteractive && lens === "slider" ? "0" : "-1"}" class="tr-lens-btn ${!showInteractive && lens === "slider" ? "on" : ""}" title="${tr("sliderCurtainS")}" aria-label="${tr("curtain")}" data-tip="${tr("curtain")}" data-kbd="S">${ic("slider")}<span class="tr-lens-lbl">${tr("curtain")}</span></button>
        <button type="button" role="radio" data-lens="overlay" aria-checked="${!showInteractive && lens === "overlay"}" tabindex="${!showInteractive && lens === "overlay" ? "0" : "-1"}" class="tr-lens-btn ${!showInteractive && lens === "overlay" ? "on" : ""}" title="${tr("overlayDiffO")}" aria-label="${tr("overlay")}" data-tip="${tr("overlay")}" data-kbd="O">${ic("overlay")}<span class="tr-lens-lbl">${tr("overlay")}</span></button>
        <button type="button" role="radio" data-lens="mosaic" aria-checked="${!showInteractive && lens === "mosaic"}" tabindex="${!showInteractive && lens === "mosaic" ? "0" : "-1"}" class="tr-lens-btn ${!showInteractive && lens === "mosaic" ? "on" : ""}" title="${tr("mosaicSideBySideM")}" aria-label="${tr("mosaic")}" data-tip="${tr("mosaic")}" data-kbd="M">${ic("grid")}<span class="tr-lens-lbl">${tr("mosaic")}</span></button>
      </div>`
    : "";
  const designRailHtml = hasRail
    ? renderToolRail({
        label: tr("designTools"),
        triggerLabel: tr("comparisonTools"),
        extraClass: "design-rail",
        lensesHtml: designLensesHtml,
        lensStripHtml: !showInteractive ? lensParamStripHtml(m) : "",
        items: [
          {
            id: "btnAutoPanic",
            icon: "zap",
            label: tr("autoFlip"),
            kbd: "P",
            className: "panic",
            active: ui.autoPanicActive,
            pressed: ui.autoPanicActive,
            disabled: !m.hasPair || showInteractive,
            attrs: 'aria-keyshortcuts="p"',
            title: tr("autoFlipPSwitchesABEvery", { value: ui.autoPanicMs }),
          },
          {
            id: "btnPin",
            icon: "pin",
            label: tr("spatialPin"),
            kbd: "⇧C",
            active: ui.pinMode,
            pressed: ui.pinMode,
            disabled: showInteractive,
            attrs: 'aria-keyshortcuts="Shift+C"',
            title: tr("addASpatialPinCommentShiftC"),
            ariaLabel: tr("spatialPinMode"),
          },
          { sep: true },
          {
            id: "btnToolZoom",
            icon: "zoom",
            label: tr("zoom100Fit"),
            kbd: "Z",
            active: ui.zoom > 1.02,
            pressed: ui.zoom > 1.02,
            disabled: showInteractive,
            badgeHtml: ui.zoom > 1.02 ? `${Math.round(ui.zoom * 100)}%` : "",
            attrs: 'aria-keyshortcuts="z"',
          },
          {
            id: "btnToolCols",
            icon: "columns",
            label: tr("columnsLabel"),
            kbd: "L",
            active: ui.columns,
            pressed: ui.columns,
            disabled: showInteractive,
            attrs: 'aria-keyshortcuts="l"',
          },
          {
            id: "btnToolBands",
            icon: "alignBands",
            label: tr("alignBands"),
            kbd: "B",
            active: ui.bands,
            pressed: ui.bands,
            disabled: showInteractive,
            attrs: 'aria-keyshortcuts="b"',
          },
          m.hasPreview ? {
            id: "btnInteractiveToggle",
            icon: "code",
            label: showInteractive ? tr("backToComparison") : tr("interactivePreview"),
            kbd: "X",
            active: showInteractive,
            pressed: showInteractive,
            attrs: 'aria-keyshortcuts="x"',
            title: tr("interactiveHtmlPrototypeX"),
          } : null,
          { sep: true },
          renderRecRailItem(),
          {
            id: "btnMore",
            icon: "dots",
            label: tr("commands"),
            kbd: "⌘K",
            attrs: 'aria-haspopup="dialog"',
            ariaLabel: tr("openTheCommandPalette"),
          },
        ],
      })
    : "";

  return `<section class="dz ${hasRail ? "has-rail" : ""} ${hasVrail ? "has-vrail" : ""} ${ui.drawerOpen && item && !isTechCard ? "drawer-open" : ""} ${stripOpen ? "strip-open" : ""} ${stripPeek ? "strip-peek" : ""} ${stripPinned ? "strip-pinned" : ""} ${ui.nerdMetrics && item && !isTechCard ? "has-nerd" : ""}" id="dz">
    ${progressBarHtml(bCounts)}
    ${item
      ? (isTechCard
        ? `<div class="tech-stage"><article class="tech-card" id="designTechCard"${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>
            ${decisionTabHtml(stageDecStatus, { id: "designDecisionTab" })}
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="pill ${bundle.technicalPolishApproved ? "after" : "before"}">${bundle.technicalPolishApproved ? tr("approvedBadge") : tr("technicalPolishBadge")}</span>
              <span class="muted" style="font-size:12px">${tr("nonvisualChanges", { first: bundle.technicalPolish.length, second: bundle.technicalPolish.length > 1 ? "s" : "" })}</span>
              <span style="flex:1"></span>
              ${disp.prTag ? `<span class="chip mono">${esc(disp.prTag)}</span>` : ""}
            </div>
            <h2>${esc(disp.displayTitle)}</h2>
            <div class="tech-list">
              ${bundle.technicalPolish.map((t) => `<div class="tech-item">
                <div class="tech-item-title">${esc(t.title)}</div>
                ${t.target ? `<div class="tech-item-target">${esc(t.target)}</div>` : ""}
                ${t.effect ? `<div class="tech-item-effect">${esc(t.effect)}</div>` : ""}
              </div>`).join("")}
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <button id="btnApproveTechCard" type="button" class="btn ${bundle.technicalPolishApproved ? "" : "primary"}">${bundle.technicalPolishApproved ? tr("reopenPolishU", { icon: ic("undo") }) : tr("approveTechnicalPolishA", { icon: ic("check") })}</button>
              <span class="muted" style="font-size:12px">${tr("approvesOnlyTheTechnicalChangesListedAbove")}</span>
            </div>
          </article></div>`
        : showInteractive
          ? `<div class="interactive-stage ${isFsInteractive ? "fs" : ""}" id="interactiveStage">
              <div class="interactive-bar" role="toolbar" aria-label="${tr("interactivePrototypeViewport")}">
                <button type="button" data-ivp="fit" class="${activeIvp === "fit" ? "on" : ""}">${tr("adjust")}</button>
                <button type="button" data-ivp="desktop" class="${activeIvp === "desktop" ? "on" : ""}">Desktop 1440</button>
                <button type="button" data-ivp="tablet" class="${activeIvp === "tablet" ? "on" : ""}">iPad 768</button>
                <button type="button" data-ivp="mobile" class="${activeIvp === "mobile" ? "on" : ""}">Mobile 390</button>
                <span class="ib-sep" aria-hidden="true"></span>
                <button type="button" id="btnReloadInteractive" title="${tr("reloadPrototype")}">${tr("reload", { icon: ic("refresh") })}</button>
                <button type="button" id="btnInteractiveFullscreen" title="${tr("edgeToEdgeFullScreenF")}">${tr("fullScreenWithIcon", { icon: ic("maximize") })}</button>
                <a href="${esc(m.previewUrl)}" target="_blank" rel="noopener noreferrer" title="${tr("openInNewTab")}">${tr("open")}</a>
              </div>
              <div class="interactive-wrap" id="interactiveWrap" data-vp="${esc(activeIvp)}"${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>
                ${decisionTabHtml(stageDecStatus, { id: "designDecisionTab" })}
                <iframe id="interactiveFrame" class="interactive-frame" title="${esc(item.title)}" src="${esc(m.previewUrl)}" data-preview-key="${esc(`${m.previewUrl}|${itemVersionToken(item)}`)}" sandbox="allow-scripts allow-forms" loading="eager"></iframe>
              </div>
              ${isFsInteractive ? `<div class="interactive-fs-pill" id="interactiveFsPill" role="toolbar" aria-label="${tr("fullScreenControls")}">
                <button type="button" data-nav="-1" title="${tr("previous")}">${ic("left")}</button>
                <span class="fs-item">${esc(item.id)}</span>
                <button type="button" data-nav="1" title="${tr("next")}">${ic("right")}</button>
                ${fsVariants.length ? `<span class="ib-sep" aria-hidden="true"></span>${fsVariants.map((v, idx) => `<button type="button" data-fs-var="${esc(v.id)}" class="${viewedVarId === v.id ? "on" : ""}" title="${esc(fsBlind ? tr("proposal", { value: idx + 1 }) : tr("variant", { anchorId: v.label || v.id }))}">${esc(fsBlind ? `P${idx + 1}` : v.id)}</button>`).join("")}` : ""}
                <span class="ib-sep" aria-hidden="true"></span>
                <button type="button" data-ivp="fit" class="${activeIvp === "fit" ? "on" : ""}" title="${tr("label100OfScreen")}">100%</button>
                <button type="button" data-ivp="mobile" class="${activeIvp === "mobile" ? "on" : ""}" title="Mobile 390px">390</button>
                <span class="ib-sep" aria-hidden="true"></span>
                <button type="button" class="ok ${item.decision === "approved" ? "on" : ""}" data-dec="approved" ${invalidCap ? `data-invalid-capture="1" aria-disabled="true" title="${tr("invalidCaptureBeforeApproval")}"` : `title="${tr("approveA")}"`}>${tr("approveWithIcon", { icon: ic("check") })}</button>
                <button type="button" class="warn ${item.decision === "needs_changes" ? "on" : ""}" id="btnFsAdjust" title="${tr("adjustAndOpenNoteC")}">${tr("adjustWithIcon", { icon: ic("pencil") })}</button>
                <button type="button" id="btnFsVoice" class="${ui.recording ? "rec" : ""}" title="${tr("dictateNoteG")}">${ic("mic")}</button>
                <span class="ib-sep" aria-hidden="true"></span>
                <button type="button" id="btnExitInteractiveFs" title="${tr("exitFullScreenEscOrF")}">${tr("exit", { icon: ic("minimize") })}</button>
              </div>` : ""}
            </div>`
          : `<div class="stage-host" id="stageHost"${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>${decisionTabHtml(stageDecStatus, { id: "designDecisionTab" })}<eyeball-inspector id="designInspector" lang="${getLang()}" chrome="studio"${ui.rec?.active ? ' data-recording="true"' : ""}></eyeball-inspector></div>`)
      : isAllUnchangedRegression
        ? `<div class="empty empty-regression-clean">
            <h3>${tr("noRegressionsFound", { first: bCounts.unchanged, second: bCounts.unchanged === 1 ? tr("identicalScreen") : tr("identicalScreensPlural") })}</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
              <button class="btn" id="btnShowUnchangedDesign" type="button">${tr("view", { first: bCounts.unchanged, second: bCounts.unchanged === 1 ? tr("unchangedSingular") : tr("unchangedPlural") })}</button>
              ${bCounts.out > 0 ? `<button class="btn" id="btnShowOutDesign" type="button">${tr("viewExcluded", { value: bCounts.out })}</button>` : ""}
              <button class="btn" id="btnOpenHistoryDesign" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button>
            </div>
          </div>`
        : `<div class="empty">
            <h3>${ui.bucketFilter.design === "active" && (bCounts.out > 0 || bCounts.error > 0) ? tr("activeQueueComplete") : tr("noItemsMatchThisFilter")}</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
              ${bCounts.unchanged > 0 && ui.bucketFilter.design === "active" ? `<button class="btn" id="btnShowUnchangedDesign" type="button">${tr("viewUnchanged", { value: bCounts.unchanged })}</button>` : ""}
              ${bCounts.out > 0 && ui.bucketFilter.design === "active" ? `<button class="btn" id="btnShowOutDesign" type="button">${tr("viewExcluded", { value: bCounts.out })}</button>` : ""}
              ${bCounts.error > 0 && ui.bucketFilter.design === "active" ? `<button class="btn" id="btnShowErrorsDesign" type="button">${tr("viewErrors", { value: bCounts.error })}</button>` : ""}
              <button class="btn" id="btnClearFilters" type="button">${tr("showActiveQueue", { value: bCounts.active })}</button>
              <button class="btn" id="btnOpenHistoryDesign" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button>
            </div>
          </div>`}
    <div class="hud tl hud-single" id="hudTL">
      <div class="hud-strip" id="hudStrip">
        <button type="button" id="btnReview" class="rev-trigger ${ui.pkgOpen ? "on" : ""}" aria-haspopup="menu" aria-expanded="${ui.pkgOpen}" title="${esc(bundle.title)}${bundles.length > 1 ? " " + tr("switchReviewOrK") : ""}">
          ${stackIndicatorHtml(proj, bundle)}
          <span class="rev-full">${esc(disp.displayTitle)}</span>
          <span class="rev-short">${esc(disp.shortTitle)}</span>
          ${disp.prTag ? `<span class="rev-pr">${esc(disp.prTag)}</span>` : ""}
          <span class="rev-prog">${esc(revProgText)}</span>
          ${bundles.length > 1 ? `<span class="rev-chev" aria-hidden="true">▾</span>` : ""}
        </button>
        ${item && !isTechCard ? `<span class="hud-sep hud-ab-sep" id="hudAbSep" aria-hidden="true"${!showInteractive && !m.hasPair ? " hidden" : ""}></span>${hudAbZoneHtml(m, showInteractive)}` : ""}
        ${item ? `<span class="hud-sep" aria-hidden="true"></span>${decisionPillHtml(item)}${!isTechCard ? unreadHudPillHtml(item, { id: "hudUnreadPill" }) : ""}` : ""}
      </div>
      ${item && !isTechCard ? `${evalSignalHtml(m, showInteractive)}${!showInteractive ? modifierWordsHtml(m) : ""}` : ""}
    </div>
    ${item ? nerdMetricsBarHtml(item) : ""}
    <div class="hud tr" id="hudTR">${item && !isTechCard ? nerdMetricsButtonHtml() : ""}</div>
    ${designRailHtml}
    ${reviewSwitcherPopover(m, proj)}
    <div class="dock-stack ${items.length > 1 ? "has-dots" : ""}">
      <div class="filmstrip-drawer" id="designStripDrawer" role="region" aria-label="${tr("reviewFilmstrip")}">
        <div class="filmstrip-head">
          ${statusRulerHtml(bCounts, ui.bucketFilter.design, { mode: "design", showAlerts: true, regression: isRegression(bundle) })}
          <span style="flex:1"></span>
          <button type="button" id="btnPinDesignStrip" class="filmstrip-pin ${stripPinned ? "on" : ""}" aria-pressed="${stripPinned}" title="${tr("pinFilmstrip")}">${ic("pin")} ${stripPinned ? tr("pinned") : tr("pin")}</button>
          <button type="button" id="btnCloseDesignStrip" class="icon-btn" style="width:22px;height:22px" aria-label="${tr("closeFilmstrip")}" ${stripPinned ? "hidden" : ""}>${ic("x")}</button>
        </div>
        ${runtime.reusableDesignStripSig && runtime.reusableDesignStripSig === stripSig
          ? `<div class="filmstrip-track" id="designStripTrack" data-strip-sig="${esc(stripSig)}" data-reused="1"></div>`
          : `<div class="filmstrip-track" id="designStripTrack" data-strip-sig="${esc(stripSig)}">
          ${items.map((it, idx) => {
            const bkt = bucketOf("design", it, { proj, bundle });
            const thumbRel = it.isTechnicalPolish ? "" : (it.variants?.[0]?.afterImage || it.afterImage || it.beforeImage || "");
            const thumb = thumbRel ? assetUrl(proj, bundle, thumbRel, { v: itemVersionToken(it), thumb: 160 }) : "";
            const hasAlert = !it.isTechnicalPolish && itemHasAlerts(it, proj, bundle);
            const isUnread = !it.isTechnicalPolish && Boolean(it.unread);
            return `<button type="button" class="fs-tile design ${idx === ui.designIdx ? "on" : ""} ${bkt === "out" ? "out" : ""} ${bkt === "unchanged" ? "unchanged" : ""} ${isUnread ? "is-unread" : ""}" data-design-idx="${idx}" data-design-id="${esc(it.id)}" data-bkt="${esc(bkt)}" data-unread="${isUnread ? "1" : "0"}" data-alert="${hasAlert ? "1" : "0"}" aria-label="${esc(`${it.id} ${it.title}${isUnread ? ` (${tr("updatedLower")})` : ""}`)}">
              ${thumb ? `<img data-src="${esc(thumb)}" alt="" loading="lazy" decoding="async">` : `<span class="fs-ph">${esc(it.isTechnicalPolish ? tr("tech") : it.id.slice(-3))}</span>`}
              ${isUnread ? `<span class="fs-unread-dot" aria-hidden="true"></span>` : ""}
              ${hasAlert ? `<span class="fs-alert-dot" aria-hidden="true"></span>` : ""}
              <span class="fs-dot dot ${bkt}" aria-hidden="true"></span>
            </button>`;
          }).join("")}
        </div>`}
      </div>
      ${item ? variantRailHtml(m) : ""}
      ${item ? groupActionBarHtml(m, proj) || batchBarHtml(m, proj) : ""}
      <nav class="dock" id="designDock" role="toolbar" aria-label="${tr("itemActions")}">
        ${(() => {
          const uq = getUpdatesQueueSnapshot();
          const prevDisabled = uq ? uq.index <= 0 : (!item || ui.designIdx === 0);
          const nextDisabled = uq ? (uq.index >= uq.total - 1 && uq.unreadRemaining === 0) : (!item || ui.designIdx >= items.length - 1);
          const navPrevTip = uq ? tr("previousUpdate") : tr("previousItemShort");
          const navNextTip = uq ? tr("nextUpdate") : tr("nextItemShort");
          const counterText = uq ? `${uq.index + 1}/${uq.total}` : (items.length ? `${ui.designIdx + 1}/${items.length}` : `0/${total}`);
          const dotCls = uq ? "unread" : (item ? bucketOf("design", item, { proj, bundle }) : "todo");
          return `
        <button class="dk icon" type="button" data-nav="-1" data-tip="${navPrevTip}" data-kbd="←" aria-label="${navPrevTip}" aria-keyshortcuts="ArrowLeft" ${prevDisabled ? "disabled" : ""}>${ic("left")}</button>
        <button class="count-btn ${stripOpen ? "on" : ""} ${hasFilter ? "has-filter" : ""}" type="button" id="btnDesignCounter" aria-expanded="${stripOpen}" aria-keyshortcuts="q" data-tip="${tr("filmstripAndFilters")}" data-kbd="Q"><span class="dot ${dotCls}" aria-hidden="true"></span><span>${counterText}</span>${hasFilter ? `<span class="filter-dot" aria-hidden="true"></span>` : ""}</button>
        ${filterBadge ? `<button type="button" id="chipActiveDesignFilter" class="filter-chip" title="${tr("clearFilter")}">${esc(filterBadge)} <span aria-hidden="true">×</span></button>` : ""}
        ${ui.filter.surface !== "all" ? `<button type="button" id="chipActiveSurface" class="filter-chip" title="${tr("clearAreaFilter")}">${esc(ui.filter.surface)} <span aria-hidden="true">×</span></button>` : ""}
        <button class="dk icon" type="button" data-nav="1" data-tip="${navNextTip}" data-kbd="→" aria-label="${navNextTip}" aria-keyshortcuts="ArrowRight" ${nextDisabled ? "disabled" : ""}>${ic("right")}</button>`;
        })()}
        ${item ? `
        <span class="dk-sep"></span>
        <button class="dk ok ${dec === "approved" ? "on" : ""}" type="button" data-dec="approved" aria-pressed="${dec === "approved"}" aria-keyshortcuts="a" ${invalidCap ? `data-invalid-capture="1" aria-disabled="true" title="${tr("invalidCaptureBeforeApproval")}" data-tip="${tr("invalidCapture")}"` : `data-tip="${isTechCard ? tr("approveTechnicalPolish") : tr("approveAndAdvance")}"`} data-kbd="A">${ic("check")}<span class="t">${tr("approve")}</span><kbd>A</kbd></button>
        ${isTechCard
          ? `<button class="dk" type="button" data-dec="pending" aria-keyshortcuts="u" data-tip="${tr("reopenTechnicalPolish")}" data-kbd="U">${ic("undo")}<span class="t">${tr("reopen")}</span><kbd>U</kbd></button>`
          : `
        <button class="dk warn ${dec === "needs_changes" ? "on" : ""}" type="button" id="btnAdjust" aria-pressed="${dec === "needs_changes"}" aria-keyshortcuts="c" data-tip="${tr("adjustAndNote")}" data-kbd="C">${ic("pencil")}<span class="t">${tr("adjust")}</span><kbd>C</kbd></button>
        <button class="dk bad ${dec === "rejected" ? "on" : ""}" type="button" data-dec="rejected" aria-pressed="${dec === "rejected"}" aria-keyshortcuts="r n" data-tip="${tr("reject")}" data-kbd="R">${ic("x")}<span class="t">${tr("reject")}</span><kbd>R</kbd></button>
        <span class="dk-sep"></span>
        <button class="dk icon" type="button" id="btnVoiceDesign" aria-keyshortcuts="g" data-tip="${tr("recordAVoiceNote")}" data-kbd="G" aria-label="${tr("recordAVoiceNote")}">${ic("mic")}</button>
        <button class="dk icon ${ui.drawerOpen ? "on" : ""}" type="button" id="btnInfo" aria-pressed="${ui.drawerOpen}" aria-keyshortcuts="i" data-tip="${tr("detailsAndNotes")}" data-kbd="I" aria-label="${tr("itemDetails")}">${ic("info")}</button>
        `}` : ""}
      </nav>
      ${stripDotsHtml("design", items, ui.designIdx, (it) => bucketOf("design", it, { proj, bundle }), { getLabel: (it) => it.isTechnicalPolish ? it.title : `${it.id} · ${it.title}` })}
    </div>
    ${item && !isTechCard ? drawerHtml(m) : ""}
  </section>`;
}

export function syncDesignStripTiles(track, proj) {
  if (!track || !proj) return;
  const m = designModel(proj);
  const { bundle, items } = m;
  if (!bundle || !Array.isArray(items)) return;
  const children = track.children;
  for (let idx = 0; idx < children.length; idx++) {
    const btn = children[idx];
    const it = items[idx];
    btn.classList.toggle("on", idx === ui.designIdx);
    if (!it) continue;
    const bkt = bucketOf("design", it, { proj, bundle });
    const unread = !it.isTechnicalPolish && Boolean(it.unread);
    const hasAlert = !it.isTechnicalPolish && itemHasAlerts(it, proj, bundle);
    if (btn.dataset.bkt !== bkt) {
      btn.dataset.bkt = bkt;
      btn.classList.toggle("out", bkt === "out");
      btn.classList.toggle("unchanged", bkt === "unchanged");
      const dot = btn.querySelector(".fs-dot");
      if (dot) dot.className = `fs-dot dot ${bkt}`;
    }
    const nextUnread = unread ? "1" : "0";
    if (btn.dataset.unread !== nextUnread) {
      btn.dataset.unread = nextUnread;
      btn.classList.toggle("is-unread", unread);
      const uDot = btn.querySelector(".fs-unread-dot");
      if (unread && !uDot) {
        const el = document.createElement("span");
        el.className = "fs-unread-dot";
        el.setAttribute("aria-hidden", "true");
        btn.appendChild(el);
      } else if (!unread && uDot) {
        uDot.remove();
      }
    }
    const nextLabel = `${it.id} ${it.title}${unread ? ` (${tr("updatedLower")})` : ""}`;
    if (btn.getAttribute("aria-label") !== nextLabel) btn.setAttribute("aria-label", nextLabel);
    const nextAlert = hasAlert ? "1" : "0";
    if (btn.dataset.alert !== nextAlert) {
      btn.dataset.alert = nextAlert;
      const aDot = btn.querySelector(".fs-alert-dot");
      if (hasAlert && !aDot) {
        const el = document.createElement("span");
        el.className = "fs-alert-dot";
        el.setAttribute("aria-hidden", "true");
        btn.appendChild(el);
      } else if (!hasAlert && aDot) {
        aDot.remove();
      }
    }
  }
}

registerRecContextProvider("design", designRecContext);
