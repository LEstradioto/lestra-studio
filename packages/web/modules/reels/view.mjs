import { bucketOf } from "../../core/buckets.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Vídeos mode entry: renders the reel view and registers the recorder context.

/* ───────── Vídeos (Dock, Atalhos, Voz e Nota Viva unificados com Design) ───────── */
import { apiUrl, esc, fmtSec, getDraft, registerDraftBaseline, runtime, ui } from "../../core/context.mjs";
import { hasUndo } from "../../core/undo.mjs";
import { getUpdatesQueueSnapshot } from "../../core/updates-queue.mjs";
import { decisionFrameMeta, decisionTabHtml } from "../../ui/decision-frame.mjs";
import {
  bucketFilterShortLabel, countBuckets, isStripOpenOrPinned, statusRulerHtml, stripDotsHtml,
} from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { registerRecContextProvider } from "../../ui/recorder/context.mjs";
import { recordingsHtml, unreadHudPillHtml } from "../../ui/review-cards.mjs";
import { renderBlockDocumentHtml } from "../../ui/text-annotations.mjs";
import { renderRecRailItem, renderToolRail } from "../../ui/tool-rail.mjs";
import { downsampleHeatSamples, reelCompare, syncReelCompareScope } from "./compare.mjs";
import { drawBarHtml } from "./inline-draw.mjs";
import { reelLiveNote, resetReelLiveNoteState } from "./live-note.mjs";
import { filteredReels } from "./playback.mjs";
import {
  activeVersion, canCompareReel, canShowDelivery, isLatestVersion, previousVersion, reelReview, reelVersions, syncReviewScope, threadNotes,
} from "./review-state.mjs";
import {
  composerHtml, deliveryToggleHtml, deliveryViewHtml, drawerTabsHtml, notesPanelHtml,
  quickBarHtml, transcriptHtml, versionBarHtml,
} from "./review-view.mjs";

export const reelAspectCache = new Map(); // `${projId}::${reelId}::${mediaSrc}` -> { shape, ratio, arCss }
const reelRenderEpoch = new Map(); // `${projId}/${reelId}` -> number
const reelWasRendering = new Set();

export function mediaRel(projId, rel) {
  const clean = String(rel || "").replace(/^\/+/, "");
  if (!clean) return "";
  const encoded = clean.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return encoded ? apiUrl(`/media/${encodeURIComponent(projId)}/renders/${encoded}`) : "";
}

function fmtSecDec(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return "";
  const v = Math.max(0, Number(sec));
  const mins = Math.floor(v / 60);
  const rem = v - mins * 60;
  const whole = Math.floor(rem);
  const tenths = Math.floor((rem - whole) * 10 + 1e-6);
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

export function buildReelStripFramesHtml(projId, stripFrames) {
  if (!stripFrames.length) return "";
  return `<div class="reel-strip-frames" id="reelStripFrames" role="region" aria-label="${tr("transitionFrames")}">${stripFrames.map((f) => {
    const t = Number(f.t);
    const src = mediaRel(projId, f.file);
    if (!src) return "";
    return `<button class="reel-strip-thumb" type="button" data-jump="${esc(t)}" title="${tr("goToTime", { value: esc(fmtSecDec(t)) })}"><img src="${esc(src)}" loading="lazy" decoding="async" alt="@${esc(fmtSec(t))}"><span class="mono">@${esc(fmtSec(t))}</span></button>`;
  }).join("")}</div>`;
}

export function classifyVideoAspect(w, h) {
  const nw = Number(w);
  const nh = Number(h);
  if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw <= 0 || nh <= 0) return null;
  const ratio = nw / nh;
  if (!Number.isFinite(ratio) || ratio <= 0) return null;
  const shape = ratio >= 1.25 ? "landscape" : ratio >= 0.85 ? "square" : "portrait";
  return { shape, ratio, arCss: `${nw} / ${nh}` };
}

export function renderReels(proj) {
  const allReels = proj.reels || [];
  if (!allReels.length) {
    return `<section class="dz"><div class="empty"><h3>${tr("noVideosYet")}</h3><div>${tr("videosSubmittedByTheAgentAppearHere")}</div><div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:4px"><button class="btn" id="btnOpenHistoryReels" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button></div></div></section>`;
  }
  const bCounts = countBuckets("reels", allReels, { proj });
  const reels = filteredReels(proj);
  const media = (f) => mediaRel(proj.id, f);
  const activeIdx = reels.length ? Math.max(0, reels.findIndex((r) => r.id === ui.reelId)) : -1;
  const active = activeIdx >= 0 ? reels[activeIdx] : null;
  if (active) ui.reelId = active.id;
  runtime.displayedReview = active;
  if (active && reelLiveNote.reelId && reelLiveNote.reelId !== active.id) {
    resetReelLiveNoteState();
  }
  syncReviewScope(proj.id, active?.id || "");
  const threads = active ? threadNotes(proj.annotations, active.id) : [];
  const openNotes = threads.filter(({ note }) => note.status !== "resolved").length;
  const recs = active ? (proj.recordings || []).filter((r) => r.targetType === "reel" && r.targetId === active.id) : [];
  const openRecs = recs.filter((r) => r.status !== "resolved");
  const resolvedRecs = recs.filter((r) => r.status === "resolved");
  const hasPendingRec = active ? (ui.rec?.uploading || []).some((u) => u.projectId === proj.id && u.targetType === "reel" && u.targetId === active.id) : false;
  // The strip under the player carries one dot per open, timecoded note.
  const timed = threads.map(({ note }) => note).filter((a) => a.status !== "resolved" && a.timeSec !== null && a.timeSec !== undefined);
  const renderJobKey = active ? `${proj.id}/${active.id}` : "";
  const isRendering = active ? (ui.state.rendering || []).some((j) => j.key === renderJobKey) : false;
  if (renderJobKey) {
    if (isRendering) {
      reelWasRendering.add(renderJobKey);
    } else if (reelWasRendering.has(renderJobKey)) {
      reelWasRendering.delete(renderJobKey);
      reelRenderEpoch.set(renderJobKey, (reelRenderEpoch.get(renderJobKey) || 0) + 1);
    }
  }
  const renderEpoch = renderJobKey ? (reelRenderEpoch.get(renderJobKey) || 0) : 0;
  const renderCacheKey = active
    ? [
        active.draftVideo || "",
        active.version || 1,
        active.round || 1,
        active.draftSig || "",
        active.renderUpdatedAt || "",
        renderEpoch || "",
      ].filter((x) => x !== "").join(":")
    : "";
  // An earlier revision plays its own file and compares against the revision before it.
  const version = active ? activeVersion(active) : null;
  const olderVersion = version && !isLatestVersion(active, version) ? version : null;
  const comparedVersion = olderVersion ? previousVersion(active, olderVersion) : null;
  const showDelivery = Boolean(active && reelReview.deliveryOpen && canShowDelivery(active));
  if (!showDelivery) reelReview.deliveryOpen = false;
  const videoSrc = olderVersion
    ? `${media(olderVersion.video)}?v=${encodeURIComponent(`${olderVersion.version}:${renderCacheKey}`)}`
    : active?.draftReady
      ? `${media(active.draftVideo)}?v=${encodeURIComponent(renderCacheKey)}`
      : "";
  const prevVideoUrl = olderVersion
    ? (comparedVersion ? mediaRel(proj.id, comparedVersion.video) : "")
    : active?.previousRoundReady && active?.previousRoundVideo
      ? mediaRel(proj.id, active.previousRoundVideo)
      : "";
  const prevCacheKey = active
    ? [
        comparedVersion?.version || "",
        active.previousRoundVideo || "",
        active.previousRound || "",
        active.version || 1,
        active.round || 1,
        active.renderUpdatedAt || "",
        renderEpoch || "",
      ].filter((x) => x !== "").join(":")
    : "";
  const prevVideoSrc = prevVideoUrl ? `${prevVideoUrl}?v=${encodeURIComponent(prevCacheKey)}` : "";
  // Before/after stays off the stage until the reviewer turns it on (⌘K), so the video owns the view.
  const comparing = Boolean(active && reelReview.compareOn && canCompareReel(active));
  if (!comparing) reelReview.compareOn = false;
  const hasCompareVideo = Boolean(comparing && videoSrc && prevVideoSrc);
  const curRound = olderVersion ? olderVersion.version : Math.max(1, Number(active?.round || 2));
  const prevRound = comparedVersion
    ? comparedVersion.version
    : Number.isFinite(Number(active?.previousRound)) && Number(active.previousRound) > 0
      ? Number(active.previousRound)
      : Math.max(1, curRound - 1);
  syncReelCompareScope(proj.id, active?.id || "", hasCompareVideo);
  if (hasCompareVideo && reelReview.restoreCompare) {
    // Coming back from a revision with nothing to compare against keeps the mode the reviewer had picked.
    if (reelCompare.mode === "after") reelCompare.mode = reelReview.restoreCompare;
    reelReview.restoreCompare = "";
  }
  const effectiveMode = hasCompareVideo ? reelCompare.mode : "after";

  const videoDiff = comparing && !olderVersion && active?.videoDiff && typeof active.videoDiff === "object" ? active.videoDiff : null;
  const rawSamples = Array.isArray(videoDiff?.samples)
    ? videoDiff.samples.map((n) => Math.max(0, Math.min(1, Number(n) || 0)))
    : [];
  const hasHeatBar = Boolean(videoSrc && rawSamples.length > 0);
  const heatSamples = hasHeatBar ? downsampleHeatSamples(rawSamples, 120) : [];
  const diffDuration = Number(videoDiff?.durationSec) > 0
    ? Number(videoDiff.durationSec)
    : (Number(active?.durationSec) > 0 ? Number(active.durationSec) : 0);
  const diffPeaks = Array.isArray(videoDiff?.peaks)
    ? videoDiff.peaks.filter((p) => p && Number.isFinite(Number(p.t)))
    : [];
  const stripFrames = Array.isArray(videoDiff?.stripFrames)
    ? videoDiff.stripFrames.filter((f) => f && f.file && Number.isFinite(Number(f.t)))
    : [];
  const hasStripFrames = stripFrames.length > 0;
  const hasVideoDiffUi = hasCompareVideo || hasHeatBar || diffPeaks.length > 0 || hasStripFrames;
  const hasTranscript = (active?.transcript || []).length > 0;
  const reelTab = ui.reelTab === "transcript" && !hasTranscript ? "notes" : ui.reelTab;
  const versionBar = active ? versionBarHtml(active) : "";
  const deliveryToggle = active ? deliveryToggleHtml(active) : "";
  const hasTopRow = Boolean(versionBar || deliveryToggle || hasCompareVideo);
  const stripDuration = Number(olderVersion?.durationSec) > 0
    ? Number(olderVersion.durationSec)
    : (Number(active?.durationSec) > 0 ? Number(active.durationSec) : diffDuration);
  const stripPeaks = diffPeaks.map((p) => {
    const t = Number(p.t);
    const pct = Math.round(Math.max(0, Math.min(1, Number(p.score) || 0)) * 100);
    return { t, tip: p.label ? `${p.label} (Δ ${pct}%)` : tr("peakVisualDifferenceAt", { first: fmtSecDec(t), pct }) };
  });
  // Height the rows around the player take, so a landscape player can size itself without letterboxing.
  const chromeRows = (hasTopRow ? 40 : 0) + (videoSrc ? 48 : 0) + (hasHeatBar ? 34 : 0)
    + (hasStripFrames && reelCompare.stripFramesOpen ? 88 : 0);

  const aspectKey = active ? `${proj.id}::${active.id}::${videoSrc}` : "";
  const cachedAspect = aspectKey
    ? (reelAspectCache.get(aspectKey) || classifyVideoAspect(active?.width, active?.height))
    : null;
  const playerShape = cachedAspect?.shape || "portrait";
  const playerStyleParts = [];
  if (cachedAspect?.arCss) playerStyleParts.push(`--vid-ar: ${esc(cachedAspect.arCss)}`);
  if (hasCompareVideo) playerStyleParts.push(`--reel-split: ${reelCompare.splitPct.toFixed(2)}%`);
  const playerStyle = playerStyleParts.length ? ` style="${playerStyleParts.join("; ")}"` : "";
  const playerCompareAttrs = hasCompareVideo
    ? ` data-compare-mode="${esc(effectiveMode)}" data-flip-before="${reelCompare.flipShowingBefore ? "1" : "0"}"`
    : "";
  const st = active?.status || "draft";
  const decMeta = active ? decisionFrameMeta(st) : null;
  const decisionHint = olderVersion ? tr("latestCutRequired", { version: reelVersions(active).at(-1).version }) : "";
  const decisionAttrs = key => decisionHint
    ? `disabled title="${esc(decisionHint)}" data-tip="${esc(decisionHint)}"`
    : `data-tip="${esc(tr(key))}"`;
  const canFinalHd = ["approved_draft", "ready_for_final", "final"].includes(st);
  const canUndo = hasUndo("reels");
  const stripOpen = isStripOpenOrPinned("reels");
  const stripPeek = Boolean(ui.stripPeek.reels && !stripOpen);
  const stripPinned = Boolean(ui.stripPinned.reels);
  const filterBadge = bucketFilterShortLabel(ui.bucketFilter.reels);
  const stripSig = `${ui.bucketFilter.reels}|` + reels.map((r) => `${r.id}:${r.status}:${r.thumbReady ? (r.thumbnail || 1) : 0}:${r.compliance?.ok === false ? 1 : 0}:${r.unread ? 1 : 0}:${r.title || ""}`).join(",");

  const reelRailHtml = active
    ? renderToolRail({
        label: tr("videoControls"),
        triggerLabel: tr("videoControls"),
        badgeDot: st === "approved_draft",
        extraClass: "reel-rail",
        items: [
          {
            id: "btnReelPlay",
            icon: "play",
            label: tr("play"),
            kbd: "␣",
            disabled: !videoSrc,
            attrs: 'aria-keyshortcuts="Space k"',
            title: tr("playPauseSpace"),
            ariaLabel: tr("playPauseVideo"),
          },
          {
            id: "btnReelSpeed",
            textIcon: `${ui.reelSpeed}×`,
            label: tr("speedLabel"),
            badgeHtml: `${ui.reelSpeed}×`,
            active: ui.reelSpeed !== 1,
            disabled: !videoSrc || showDelivery,
            title: tr("playbackSpeed", { next: ui.reelSpeed }),
            ariaLabel: tr("speedX", { value: ui.reelSpeed }),
          },
          {
            id: "btnReelFramePrev",
            icon: "stepBack",
            label: "−1 frame",
            kbd: "[",
            disabled: !videoSrc || showDelivery,
            attrs: 'aria-keyshortcuts="["',
          },
          {
            id: "btnReelFrameNext",
            icon: "stepForward",
            label: "+1 frame",
            kbd: "]",
            disabled: !videoSrc || showDelivery,
            attrs: 'aria-keyshortcuts="]"',
          },
          { sep: true },
          {
            id: "btnReelTimePin",
            icon: "pin",
            label: tr("noteTime"),
            kbd: "↵",
            badgeHtml: '<span id="reelDockPinTime" class="mono">@00:00</span>',
            attrs: 'aria-keyshortcuts="Enter Shift+C"',
            title: tr("pauseAndNoteHint"),
          },
          {
            id: "btnReelFinal",
            icon: "star",
            label: tr("releaseFinalHd"),
            kbd: "⇧A",
            active: ["ready_for_final", "final"].includes(st),
            pressed: ["ready_for_final", "final"].includes(st),
            disabled: Boolean(olderVersion) || !canFinalHd,
            accentDot: st === "approved_draft",
            attrs: 'data-reel-st="ready_for_final" aria-keyshortcuts="Shift+A"',
            tip: decisionHint,
            title: decisionHint || (canFinalHd ? tr("releaseFinalHdShiftA") : tr("approveDraftFirst")),
          },
          { sep: true },
          renderRecRailItem(),
          {
            id: "btnReelRailCmd",
            icon: "dots",
            label: tr("commands"),
            kbd: "⌘K",
            attrs: 'aria-haspopup="dialog"',
            ariaLabel: tr("openTheCommandPalette"),
          },
        ],
      })
    : "";

  return `<section class="dz ${active ? "has-rail" : ""} ${active && ui.reelPanelOpen ? "drawer-open" : ""} ${stripOpen ? "strip-open" : ""} ${stripPeek ? "strip-peek" : ""} ${stripPinned ? "strip-pinned" : ""}" id="reelStageRoot">
    ${active ? `<div class="hud tl hud-single">
      <button type="button" id="reelTitleBtn" class="rev-trigger ${stripOpen ? "on" : ""}" aria-expanded="${stripOpen}" title="${tr("openFilmstripAndFiltersQ", { value: esc(`${active.title} (${active.id})`) })}">
        <span class="dot ${bucketOf("reels", active, { proj })}" aria-hidden="true"></span>
        <span class="rev-full">${esc(active.title)}</span>
        <span class="rev-short">${esc(active.title)}</span>
        <span class="rev-pr">v${active.version || 1}</span>
        ${reels.length > 1 ? `<span class="rev-chev" aria-hidden="true">▾</span>` : ""}
      </button>
      ${active.staleDecision ? unreadHudPillHtml(active, { id: "reelUnreadPill" }) : ""}
      <span id="reelIdMeta" hidden>${esc(active.id)}</span>
    </div>` : ""}
    ${reelRailHtml}

    ${active && showDelivery ? `<div class="rcenter is-delivery"${cachedAspect?.arCss ? ` style="--vid-ar: ${esc(cachedAspect.arCss)}"` : ""}>
      <div class="reel-top-row" id="reelTopRow">${deliveryToggle}</div>
      ${deliveryViewHtml(proj, active, media)}
    </div>` : active ? `<div class="rcenter has-review${hasVideoDiffUi ? " has-video-diff" : ""}" style="--rc-rows:${chromeRows}px">
      ${hasTopRow ? `<div class="reel-top-row" id="reelTopRow">${versionBar}` : ""}
      ${hasCompareVideo ? `<div class="reel-cmp-bar" id="reelCompareBar" role="radiogroup" aria-label="${tr("compareRounds")}" data-prev-round="${prevRound}" data-cur-round="${curRound}">
        <button type="button" class="rcb-btn ${effectiveMode === "after" ? "on" : ""}" data-reel-cmp="after" role="radio" aria-checked="${effectiveMode === "after"}">${tr("afterR", { curRound })}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "split" ? "on" : ""}" data-reel-cmp="split" role="radio" aria-checked="${effectiveMode === "split"}">${tr("splitView")}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "flip" ? "on" : ""}" data-reel-cmp="flip" role="radio" aria-checked="${effectiveMode === "flip"}" title="${tr("switchBetweenRBeforeAndRAfter", { prevRound, curRound })}">${tr("flipView")}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "diff" ? "on" : ""}" data-reel-cmp="diff" role="radio" aria-checked="${effectiveMode === "diff"}">${tr("difference")}</button>
        <span class="rcb-sep" aria-hidden="true"></span>
        ${effectiveMode === "flip"
          ? `<button type="button" class="rcb-btn rcb-flip-btn" id="btnReelFlipToggle" title="${tr("switchRoundsHint", { prevRound, curRound })}">${tr("showingSwitch", { value: reelCompare.flipShowingBefore ? tr("rBefore", { prevRound }) : tr("rAfter", { curRound }) })}</button>`
          : `<span class="rcb-round mono" id="reelCompareRoundLabel">r${prevRound} ↔ r${curRound}</span>`}
        ${hasStripFrames ? `<button type="button" class="rcb-btn reel-strip-toggle ${reelCompare.stripFramesOpen ? "on" : ""}" id="btnReelStripToggle" aria-expanded="${reelCompare.stripFramesOpen}" aria-controls="reelStripFrames" title="${tr("viewFramesAroundTheLargestChange")}">${tr("peakFrames", { value: stripFrames.length })}</button>` : ""}
      </div>` : ""}
      ${hasTopRow ? `${deliveryToggle}</div>` : ""}
      <div class="player ${playerShape}" id="reelPlayerWrap" data-round="${esc(active.round || 1)}"${playerStyle}${playerCompareAttrs}${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>
        ${decisionTabHtml(st, { id: "reelDecisionTab" })}
        ${videoSrc
          ? `<video id="reelPlayer" data-reel-id="${esc(active.id)}" data-media-src="${esc(videoSrc)}" data-src="${esc(videoSrc)}" controls playsinline preload="metadata" src="${videoSrc}"${active.thumbReady ? ` poster="${media(active.thumbnail)}"` : ""}></video>`
          : `<div class="ph">${tr("draftHasNotRenderedYet")}</div>`}
        ${hasCompareVideo ? `<video id="reelPrevPlayer" class="reel-prev-video" data-reel-id="${esc(active.id)}" data-prev-src="${esc(prevVideoSrc)}" muted playsinline preload="${effectiveMode === "after" ? "none" : "auto"}" src="${esc(prevVideoSrc)}"${effectiveMode === "after" ? " hidden" : ""}></video><canvas id="reelDiffCanvas" class="reel-diff-canvas" data-reel-id="${esc(active.id)}" data-media-src="${esc(videoSrc)}" data-prev-src="${esc(prevVideoSrc)}"${effectiveMode === "diff" ? "" : " hidden"}></canvas><div id="reelSplitHandle" class="reel-split-handle" role="slider" tabindex="0" aria-label="${tr("comparisonSliderForRAndR", { prevRound, curRound })}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(reelCompare.splitPct)}"${effectiveMode === "split" ? "" : " hidden"}><span class="reel-split-line" aria-hidden="true"></span><span class="reel-split-knob" aria-hidden="true">↔</span></div><span class="reel-cmp-tag is-left mono" id="reelCmpTagLeft"${effectiveMode === "split" ? "" : " hidden"}>${tr("roundBefore", { prevRound })}</span><span class="reel-cmp-tag is-right mono" id="reelCmpTagRight"${effectiveMode === "split" ? "" : " hidden"}>${tr("roundAfter", { curRound })}</span><button type="button" class="reel-cmp-tag is-flip mono" id="reelCmpTagFlip"${effectiveMode === "flip" || effectiveMode === "diff" ? "" : " hidden"} title="${effectiveMode === "flip" ? tr("clickToSwitchRR", { prevRound, curRound }) : tr("pixelDifferenceRR", { prevRound, curRound })}">${effectiveMode === "diff" ? `Diff r${prevRound} ↔ r${curRound}` : (reelCompare.flipShowingBefore ? tr("rBeforeClickToSwitch", { prevRound }) : tr("rAfterClickToSwitch", { curRound }))}</button>` : ""}
      </div>
      ${videoSrc ? `<div class="reel-under" id="reelUnder">${quickBarHtml(active, { notes: timed, peaks: stripPeaks, duration: stripDuration })}${drawBarHtml()}</div>` : ""}
      ${hasHeatBar ? `<div class="reel-heat-bar ${playerShape}" id="reelHeatBar" role="slider" tabindex="0" aria-label="${tr("frameDiffChart", { prevRound, curRound })}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-duration="${esc(diffDuration)}" title="${tr("diffSeekHint", { prevRound, curRound })}"><div class="rhb-ticks" aria-hidden="true">${heatSamples.map((score) => {
        const h = Math.max(14, Math.round(14 + score * 86));
        const tier = score >= 0.55 ? "is-hot" : score >= 0.2 ? "is-warm" : "is-low";
        const alpha = score >= 0.55
          ? (0.68 + 0.32 * score).toFixed(2)
          : score >= 0.2
            ? (0.52 + 0.45 * score).toFixed(2)
            : (0.24 + score * 1.4).toFixed(2);
        return `<span class="rhb-tick ${tier}" style="--h:${h}%;--a:${alpha}"></span>`;
      }).join("")}</div><span class="rhb-head" id="reelHeatPlayhead" style="left:0%"></span></div>` : ""}
      ${hasStripFrames && reelCompare.stripFramesOpen ? buildReelStripFramesHtml(proj.id, stripFrames) : ""}
    </div>` : `<div class="empty">
      <h3>${ui.bucketFilter.reels === "active" && bCounts.out > 0 ? tr("noActiveVideosLeft") : tr("noVideosMatchThisFilter")}</h3>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
        ${bCounts.out > 0 && ui.bucketFilter.reels === "active" ? `<button class="btn" id="btnShowOutReels" type="button">${tr("viewDiscarded", { value: bCounts.out })}</button>` : ""}
        <button class="btn" id="btnResetReelFilter" type="button">${tr("showActiveQueue", { value: bCounts.active })}</button>
        <button class="btn" id="btnOpenHistoryReels" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button>
      </div>
    </div>`}

    <div class="dock-stack centered ${reels.length > 1 ? "has-dots" : ""}">
      <div class="filmstrip-drawer" id="reelStripDrawer" role="region" aria-label="${tr("videosFilmstrip")}">
        <div class="filmstrip-head">
          ${statusRulerHtml(bCounts, ui.bucketFilter.reels, { mode: "reels" })}
          <span style="flex:1"></span>
          <button type="button" id="btnPinReelStrip" class="filmstrip-pin ${stripPinned ? "on" : ""}" aria-pressed="${stripPinned}" title="${tr("pinFilmstrip")}">${ic("pin")} ${stripPinned ? tr("pinned") : tr("pin")}</button>
          <button type="button" id="btnCloseReelStrip" class="icon-btn" style="width:22px;height:22px" aria-label="${tr("closeFilmstrip")}" ${stripPinned ? "hidden" : ""}>${ic("x")}</button>
        </div>
        <div class="filmstrip-track" id="reelStripTrack" data-strip-sig="${esc(stripSig)}">
          ${reels.map((r) => {
            const bkt = bucketOf("reels", r, { proj });
            const isUnread = Boolean(r.unread);
            return `<button class="fs-tile reel ${active && r.id === active.id ? "on" : ""} ${bkt === "out" ? "out" : ""} ${isUnread ? "is-unread" : ""}" data-reel="${esc(r.id)}" type="button" aria-label="${esc(`${r.title}${isUnread ? " (atualizado)" : ""}`)}">
              ${r.thumbReady ? `<img src="${media(r.thumbnail)}" alt="" loading="lazy" decoding="async">` : `<span class="fs-ph">${r.durationSec || 30}s</span>`}
              ${isUnread ? `<span class="fs-unread-dot" aria-hidden="true"></span>` : ""}
              ${r.compliance?.ok === false ? `<span class="fs-alert-dot" aria-hidden="true"></span>` : ""}
              <span class="fs-dot dot ${bkt}" aria-hidden="true"></span>
            </button>`;
          }).join("")}
        </div>
      </div>
      <nav class="dock" id="reelDock" role="toolbar" aria-label="${tr("videoActions")}">
        ${(() => {
          const uq = getUpdatesQueueSnapshot();
          const prevDisabled = uq ? uq.index <= 0 : (!active || activeIdx === 0);
          const nextDisabled = uq ? (uq.index >= uq.total - 1 && uq.unreadRemaining === 0) : (!active || activeIdx >= reels.length - 1);
          const navPrevTip = uq ? tr("previousUpdate") : tr("previousVideo");
          const navNextTip = uq ? tr("nextUpdate") : tr("nextVideo");
          const counterText = uq ? `${uq.index + 1}/${uq.total}` : (active ? `${activeIdx + 1}/${reels.length}` : `0/${bCounts.total}`);
          const dotCls = uq ? "unread" : (active ? bucketOf("reels", active, { proj }) : "todo");
          return `
        <button class="dk icon" type="button" data-reel-nav="-1" data-tip="${navPrevTip}" data-kbd="←" aria-label="${navPrevTip}" aria-keyshortcuts="ArrowLeft" ${prevDisabled ? "disabled" : ""}>${ic("left")}</button>
        <button class="count-btn ${stripOpen ? "on" : ""} ${filterBadge ? "has-filter" : ""}" type="button" id="btnReelCounter" aria-expanded="${stripOpen}" aria-keyshortcuts="q" data-tip="${tr("filmstripAndFilters")}" data-kbd="Q"><span class="dot ${dotCls}" aria-hidden="true"></span><span>${counterText}</span>${filterBadge ? `<span class="filter-dot" aria-hidden="true"></span>` : ""}</button>
        ${filterBadge ? `<button type="button" id="chipActiveReelFilter" class="filter-chip" title="${tr("clearFilter")}">${esc(filterBadge)} <span aria-hidden="true">×</span></button>` : ""}
        <button class="dk icon" type="button" data-reel-nav="1" data-tip="${navNextTip}" data-kbd="→" aria-label="${navNextTip}" aria-keyshortcuts="ArrowRight" ${nextDisabled ? "disabled" : ""}>${ic("right")}</button>`;
        })()}
        ${active ? `
        <span class="dk-sep"></span>
        <button class="dk ok ${st === "approved_draft" ? "on" : ""}" type="button" data-reel-st="approved_draft" aria-pressed="${st === "approved_draft"}" aria-keyshortcuts="a" ${decisionAttrs("approveDraft")} data-kbd="A">${ic("check")}<span class="t">${tr("approve")}</span><kbd>A</kbd></button>
        <button class="dk warn ${st === "needs_changes" ? "on" : ""}" type="button" id="btnReelAdjust" aria-pressed="${st === "needs_changes"}" aria-keyshortcuts="c" ${decisionAttrs("adjustAndNote")} data-kbd="C">${ic("pencil")}<span class="t">${tr("adjust")}</span><kbd>C</kbd></button>
        <button class="dk bad ${st === "discarded" ? "on" : ""}" type="button" data-reel-st="discarded" aria-pressed="${st === "discarded"}" aria-keyshortcuts="r n" ${decisionAttrs("discard")} data-kbd="R">${ic("x")}<span class="t">${tr("discard")}</span><kbd>R</kbd></button>
        <span class="dk-sep"></span>
        <button class="dk icon ${ui.recording ? "rec" : ""}" type="button" id="btnVoiceReel" aria-keyshortcuts="g" data-tip="${tr("recordAVoiceNote")}" data-kbd="G" aria-label="${tr("recordAVoiceNote")}">${ic("mic")}</button>
        <button class="dk icon ${ui.reelPanelOpen ? "on" : ""}" type="button" id="btnReelInfo" aria-pressed="${ui.reelPanelOpen}" aria-keyshortcuts="i" data-tip="${tr("notesAndScript")}" data-kbd="I" aria-label="${tr("videoPanelTitle")}">${ic("info")}</button>
        ` : ""}
      </nav>
      ${stripDotsHtml("reels", reels, activeIdx, (r) => bucketOf("reels", r, { proj }), { getLabel: (r) => r.title || r.id })}
    </div>

    ${active ? `<aside class="drawer rdrawer" id="reelDrawer" aria-label="${tr("videoNotesAndScript")}">
      ${drawerTabsHtml(active, { tab: reelTab, openCount: openNotes, canUndo })}
      <div class="drawer-body">
        ${active.compliance?.ok === false ? `<div class="alert">${active.compliance.violations.map((v) => esc(v.message)).join("<br>")}</div>` : ""}
        ${reelTab === "script"
          ? `<div class="doc-body-wrap" id="reelScriptWrap"><div class="script doc-body ${ui.freeSelectMode ? "" : "block-mode"}" id="reelScriptBody">${renderBlockDocumentHtml(active.script || "")}</div><div class="va-layer" id="reelScriptVa" data-va-ui="true"></div></div>`
          : reelTab === "transcript"
            ? transcriptHtml(active)
            : `${notesPanelHtml(proj, active, threads)}
          ${(openRecs.length || hasPendingRec) ? `<div style="display:flex;flex-direction:column;gap:8px"><span class="lbl">${tr("recordings", { value: openRecs.length + (hasPendingRec && !openRecs.length ? 1 : 0) })}</span>${recordingsHtml(openRecs, proj.id, { targetType: "reel", targetId: active.id })}</div>` : ""}
          ${resolvedRecs.length ? `<details class="resolved-group"><summary>${tr("resolvedRecordings", { value: resolvedRecs.length })}</summary><div style="display:flex;flex-direction:column;gap:8px">${recordingsHtml(resolvedRecs, proj.id)}</div></details>` : ""}`}
      </div>
      ${reelTab === "notes" ? (() => {
        const reelDraftKey = `reel:${proj.id}::${active.id}`;
        const savedBaseline = reelLiveNote.created && reelLiveNote.reelId === active.id ? (reelLiveNote.lastSavedText || "") : "";
        registerDraftBaseline(reelDraftKey, savedBaseline);
        const liveVal = reelLiveNote.annId && reelLiveNote.reelId === active.id
          ? (getDraft(reelDraftKey) ?? savedBaseline)
          : (getDraft(reelDraftKey) ?? "");
        return composerHtml({ proj, reel: active, liveVal, hasVideo: Boolean(videoSrc) && !showDelivery });
      })() : ""}
    </aside>` : ""}
  </section>`;
}

registerRecContextProvider("reels", (proj) => {
  const active = (proj.reels || []).find((r) => r.id === ui.reelId) || filteredReels(proj)[0] || null;
  if (!active) return null;
  const v = document.getElementById("reelPlayer");
  return {
    projectId: proj.id,
    mode: "reels",
    targetType: "reel",
    targetId: active.id,
    itemId: active.id,
    bundleId: "",
    title: active.title || active.id,
    variant: active.status || "draft",
    lens: ui.reelTab || "notes",
    zoom: 1,
    pan: { x: 0, y: 0 },
    assetType: "video",
    assetPath: active.draftVideo || active.finalVideo || "",
    videoTimeSec: v ? Math.round(Number(v.currentTime || 0) * 20) / 20 : 0,
    videoPaused: v ? Boolean(v.paused) : true,
    playbackRate: v ? Number(v.playbackRate || 1) : Number(ui.reelSpeed || 1),
    stageEl: document.getElementById("reelStageRoot"),
    mediaEl: v,
    videoEl: v,
    mediaRect: () => {
      if (v) return v.getBoundingClientRect();
      return document.querySelector("#reelStageRoot .player")?.getBoundingClientRect() || null;
    },
    getClickLabel: () => `@${fmtSec(v ? Number(v.currentTime || 0) : 0)}`,
  };
});
