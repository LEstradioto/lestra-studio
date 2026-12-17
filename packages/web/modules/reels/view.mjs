import { bucketOf } from "../../core/buckets.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Vídeos mode entry: renders the reel view and registers the recorder context.

/* ───────── Vídeos (Dock, Atalhos, Voz e Nota Viva unificados com Design) ───────── */
import { STATUS_LABEL, apiUrl, esc, fmtSec, getDraft, registerDraftBaseline, runtime, ui } from "../../core/context.mjs";
import { hasUndo } from "../../core/undo.mjs";
import { getUpdatesQueueSnapshot } from "../../core/updates-queue.mjs";
import { annotationsHtml } from "../../ui/annotations.mjs";
import { decisionFrameMeta, decisionTabHtml } from "../../ui/decision-frame.mjs";
import {
  bucketFilterShortLabel, countBuckets, isStripOpenOrPinned, statusRulerHtml, stripDotsHtml,
} from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { registerRecContextProvider } from "../../ui/recorder/context.mjs";
import { notifyAgentBtnHtml, recordingsHtml, roundContextCardHtml, unreadHudPillHtml } from "../../ui/review-cards.mjs";
import { renderBlockDocumentHtml } from "../../ui/text-annotations.mjs";
import { renderRecRailItem, renderToolRail } from "../../ui/tool-rail.mjs";
import { downsampleHeatSamples, reelCompare, syncReelCompareScope } from "./compare.mjs";
import { reelLiveNote, resetReelLiveNoteState } from "./live-note.mjs";
import { filteredReels } from "./playback.mjs";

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
  const anns = active ? (proj.annotations || []).filter((a) => a.targetType === "reel" && a.targetId === active.id) : [];
  const recs = active ? (proj.recordings || []).filter((r) => r.targetType === "reel" && r.targetId === active.id) : [];
  const openRecs = recs.filter((r) => r.status !== "resolved");
  const resolvedRecs = recs.filter((r) => r.status === "resolved");
  const hasPendingRec = active ? (ui.rec?.uploading || []).some((u) => u.projectId === proj.id && u.targetType === "reel" && u.targetId === active.id) : false;
  const timed = anns.filter((a) => a.timeSec !== null && a.timeSec !== undefined);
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
  const videoSrc = active?.draftReady
    ? `${media(active.draftVideo)}?v=${encodeURIComponent(renderCacheKey)}`
    : "";
  const prevVideoUrl = active?.previousRoundReady && active?.previousRoundVideo
    ? mediaRel(proj.id, active.previousRoundVideo)
    : "";
  const prevCacheKey = active
    ? [
        active.previousRoundVideo || "",
        active.previousRound || "",
        active.version || 1,
        active.round || 1,
        active.renderUpdatedAt || "",
        renderEpoch || "",
      ].filter((x) => x !== "").join(":")
    : "";
  const prevVideoSrc = prevVideoUrl ? `${prevVideoUrl}?v=${encodeURIComponent(prevCacheKey)}` : "";
  const hasCompareVideo = Boolean(videoSrc && prevVideoSrc);
  const curRound = Math.max(1, Number(active?.round || 2));
  const prevRound = Number.isFinite(Number(active?.previousRound)) && Number(active.previousRound) > 0
    ? Number(active.previousRound)
    : Math.max(1, curRound - 1);
  syncReelCompareScope(proj.id, active?.id || "", hasCompareVideo);
  const effectiveMode = hasCompareVideo ? reelCompare.mode : "after";

  const videoDiff = active?.videoDiff && typeof active.videoDiff === "object" ? active.videoDiff : null;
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
  const hasTimesRow = timed.length > 0 || diffPeaks.length > 0 || hasStripFrames;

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
            disabled: !videoSrc,
            title: tr("playbackSpeed", { next: ui.reelSpeed }),
            ariaLabel: tr("speedX", { value: ui.reelSpeed }),
          },
          {
            id: "btnReelFramePrev",
            icon: "stepBack",
            label: "−1 frame",
            kbd: "[",
            disabled: !videoSrc,
            attrs: 'aria-keyshortcuts="["',
          },
          {
            id: "btnReelFrameNext",
            icon: "stepForward",
            label: "+1 frame",
            kbd: "]",
            disabled: !videoSrc,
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
            disabled: !canFinalHd,
            accentDot: st === "approved_draft",
            attrs: 'data-reel-st="ready_for_final" aria-keyshortcuts="Shift+A"',
            title: canFinalHd ? tr("releaseFinalHdShiftA") : tr("approveDraftFirst"),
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
      ${unreadHudPillHtml(active, { id: "reelUnreadPill" })}
      <span class="hud-meta-quiet" id="reelIdMeta" title="${esc(active.id)}">${esc(active.id)}</span>
    </div>` : ""}
    ${reelRailHtml}

    ${active ? `<div class="rcenter${hasVideoDiffUi ? " has-video-diff" : ""}">
      ${hasCompareVideo ? `<div class="reel-cmp-bar" id="reelCompareBar" role="radiogroup" aria-label="${tr("compareRounds")}" data-prev-round="${prevRound}" data-cur-round="${curRound}">
        <button type="button" class="rcb-btn ${effectiveMode === "after" ? "on" : ""}" data-reel-cmp="after" role="radio" aria-checked="${effectiveMode === "after"}">${tr("afterR", { curRound })}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "split" ? "on" : ""}" data-reel-cmp="split" role="radio" aria-checked="${effectiveMode === "split"}">${tr("splitView")}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "flip" ? "on" : ""}" data-reel-cmp="flip" role="radio" aria-checked="${effectiveMode === "flip"}" title="${tr("switchBetweenRBeforeAndRAfter", { prevRound, curRound })}">${tr("flipView")}</button>
        <button type="button" class="rcb-btn ${effectiveMode === "diff" ? "on" : ""}" data-reel-cmp="diff" role="radio" aria-checked="${effectiveMode === "diff"}">${tr("difference")}</button>
        <span class="rcb-sep" aria-hidden="true"></span>
        ${effectiveMode === "flip"
          ? `<button type="button" class="rcb-btn rcb-flip-btn" id="btnReelFlipToggle" title="${tr("switchRoundsHint", { prevRound, curRound })}">${tr("showingSwitch", { value: reelCompare.flipShowingBefore ? tr("rBefore", { prevRound }) : tr("rAfter", { curRound }) })}</button>`
          : `<span class="rcb-round mono" id="reelCompareRoundLabel">r${prevRound} ↔ r${curRound}</span>`}
      </div>` : ""}
      <div class="player ${playerShape}" id="reelPlayerWrap"${playerStyle}${playerCompareAttrs}${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>
        ${decisionTabHtml(st, { id: "reelDecisionTab" })}
        ${videoSrc
          ? `<video id="reelPlayer" data-reel-id="${esc(active.id)}" data-media-src="${esc(videoSrc)}" data-src="${esc(videoSrc)}" controls playsinline preload="metadata" src="${videoSrc}"${active.thumbReady ? ` poster="${media(active.thumbnail)}"` : ""}></video>`
          : `<div class="ph">${tr("draftHasNotRenderedYet")}</div>`}
        ${hasCompareVideo ? `<video id="reelPrevPlayer" class="reel-prev-video" data-reel-id="${esc(active.id)}" data-prev-src="${esc(prevVideoSrc)}" muted playsinline preload="${effectiveMode === "after" ? "none" : "auto"}" src="${esc(prevVideoSrc)}"${effectiveMode === "after" ? " hidden" : ""}></video><canvas id="reelDiffCanvas" class="reel-diff-canvas" data-reel-id="${esc(active.id)}" data-media-src="${esc(videoSrc)}" data-prev-src="${esc(prevVideoSrc)}"${effectiveMode === "diff" ? "" : " hidden"}></canvas><div id="reelSplitHandle" class="reel-split-handle" role="slider" tabindex="0" aria-label="${tr("comparisonSliderForRAndR", { prevRound, curRound })}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(reelCompare.splitPct)}"${effectiveMode === "split" ? "" : " hidden"}><span class="reel-split-line" aria-hidden="true"></span><span class="reel-split-knob" aria-hidden="true">↔</span></div><span class="reel-cmp-tag is-left mono" id="reelCmpTagLeft"${effectiveMode === "split" ? "" : " hidden"}>${tr("roundBefore", { prevRound })}</span><span class="reel-cmp-tag is-right mono" id="reelCmpTagRight"${effectiveMode === "split" ? "" : " hidden"}>${tr("roundAfter", { curRound })}</span><button type="button" class="reel-cmp-tag is-flip mono" id="reelCmpTagFlip"${effectiveMode === "flip" || effectiveMode === "diff" ? "" : " hidden"} title="${effectiveMode === "flip" ? tr("clickToSwitchRR", { prevRound, curRound }) : tr("pixelDifferenceRR", { prevRound, curRound })}">${effectiveMode === "diff" ? `Diff r${prevRound} ↔ r${curRound}` : (reelCompare.flipShowingBefore ? tr("rBeforeClickToSwitch", { prevRound }) : tr("rAfterClickToSwitch", { curRound }))}</button>` : ""}
      </div>
      ${hasHeatBar ? `<div class="reel-heat-cap ${playerShape}"><span>${tr("diffChartHint", { prevRound, curRound })}</span></div><div class="reel-heat-bar ${playerShape}" id="reelHeatBar" role="slider" tabindex="0" aria-label="${tr("frameDiffChart", { prevRound, curRound })}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-duration="${esc(diffDuration)}" title="${tr("diffSeekHint", { prevRound, curRound })}"><div class="rhb-ticks" aria-hidden="true">${heatSamples.map((score) => {
        const h = Math.max(14, Math.round(14 + score * 86));
        const tier = score >= 0.55 ? "is-hot" : score >= 0.2 ? "is-warm" : "is-low";
        const alpha = score >= 0.55
          ? (0.68 + 0.32 * score).toFixed(2)
          : score >= 0.2
            ? (0.52 + 0.45 * score).toFixed(2)
            : (0.24 + score * 1.4).toFixed(2);
        return `<span class="rhb-tick ${tier}" style="--h:${h}%;--a:${alpha}"></span>`;
      }).join("")}</div><span class="rhb-head" id="reelHeatPlayhead" style="left:0%"></span></div>` : ""}
      ${hasTimesRow ? `<div class="times${diffPeaks.length || hasStripFrames ? " has-diff-chips" : ""}" id="reelTimesRow">${timed.length ? `<span class="times-lbl">${tr("notesHeading")}</span>` : ""}${timed.map((a) => `<button class="chip mono" type="button" data-jump="${a.timeSec}" title="${esc(a.text.slice(0, 80))}">@${fmtSec(a.timeSec)}</button>`).join("")}${diffPeaks.length ? `<span class="times-lbl" title="${tr("largestVisualDifferencesBetweenRAndR", { prevRound, curRound })}">${tr("peaksRR", { prevRound, curRound })}</span>` : ""}${diffPeaks.map((p) => {
        const t = Number(p.t);
        const pct = Math.round(Math.max(0, Math.min(1, Number(p.score) || 0)) * 100);
        const tip = p.label ? `${p.label} (Δ ${pct}%)` : tr("peakVisualDifferenceAt", { first: fmtSecDec(t), pct });
        return `<button class="chip mono reel-peak-chip" type="button" data-jump="${esc(t)}" title="${esc(tip)}">⚡ @${esc(fmtSecDec(t))}</button>`;
      }).join("")}${hasStripFrames ? `<button class="chip reel-strip-toggle ${reelCompare.stripFramesOpen ? "on" : ""}" id="btnReelStripToggle" type="button" aria-expanded="${reelCompare.stripFramesOpen}" aria-controls="reelStripFrames" title="${tr("viewFramesAroundTheLargestChange")}">${tr("peakFrames", { value: stripFrames.length })}</button>` : ""}</div>` : ""}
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
        <button class="dk ok ${st === "approved_draft" ? "on" : ""}" type="button" data-reel-st="approved_draft" aria-pressed="${st === "approved_draft"}" aria-keyshortcuts="a" data-tip="${tr("approveDraft")}" data-kbd="A">${ic("check")}<span class="t">${tr("approve")}</span><kbd>A</kbd></button>
        <button class="dk warn ${st === "needs_changes" ? "on" : ""}" type="button" id="btnReelAdjust" aria-pressed="${st === "needs_changes"}" aria-keyshortcuts="c" data-tip="${tr("adjustAndNote")}" data-kbd="C">${ic("pencil")}<span class="t">${tr("adjust")}</span><kbd>C</kbd></button>
        <button class="dk bad ${st === "discarded" ? "on" : ""}" type="button" data-reel-st="discarded" aria-pressed="${st === "discarded"}" aria-keyshortcuts="r n" data-tip="${tr("discard")}" data-kbd="R">${ic("x")}<span class="t">${tr("discard")}</span><kbd>R</kbd></button>
        <span class="dk-sep"></span>
        <button class="dk icon ${ui.recording ? "rec" : ""}" type="button" id="btnVoiceReel" aria-keyshortcuts="g" data-tip="${tr("recordAVoiceNote")}" data-kbd="G" aria-label="${tr("recordAVoiceNote")}">${ic("mic")}</button>
        <button class="dk icon ${ui.reelPanelOpen ? "on" : ""}" type="button" id="btnReelInfo" aria-pressed="${ui.reelPanelOpen}" aria-keyshortcuts="i" data-tip="${tr("notesAndScript")}" data-kbd="I" aria-label="${tr("videoPanelTitle")}">${ic("info")}</button>
        ` : ""}
      </nav>
      ${stripDotsHtml("reels", reels, activeIdx, (r) => bucketOf("reels", r, { proj }), { getLabel: (r) => r.title || r.id })}
    </div>

    ${active ? `<aside class="drawer" id="reelDrawer" aria-label="${tr("videoNotesAndScript")}">
      <div class="drawer-head">
        <span class="chip"><span class="dot ${bucketOf("reels", active, { proj })}"></span>${esc(STATUS_LABEL[st] || st)}</span>
        <span class="chip">v${active.version || 1}</span>
        ${notifyAgentBtnHtml({ mode: "reels", targetId: active.id, sourceThreadId: active.sourceThreadId, callbackUrl: active.callbackUrl, lastNotifiedAt: active.lastNotifiedAt, compact: true })}
        <span style="flex:1"></span>
        <button class="icon-btn" type="button" id="btnUndoReel" ${canUndo ? "" : "disabled"} title="${tr("undoLastActionNoteZ")}" aria-label="${tr("undo")}">${ic("undo")}</button>
        <button class="icon-btn" type="button" id="btnReRender" title="${isRendering ? tr("rendering") : tr("regenerateDraft")}" ${isRendering ? "disabled" : ""}>${ic("refresh")}</button>
        <button class="icon-btn" type="button" id="btnCloseReelDrawer" title="${tr("closePanelIOrEsc")}" aria-label="${tr("closePanel")}">${ic("x")}</button>
      </div>
      <div class="drawer-body">
        ${roundContextCardHtml({ targetType: "reel", targetId: active.id, item: active })}
        <div style="display:flex;flex-direction:column;gap:4px">
          <span class="mono muted" style="font-size:11.5px;user-select:all">${esc(active.id)}</span>
          <h2>${esc(active.title)}</h2>
          ${active.hook ? `<div class="muted">${esc(active.hook)}</div>` : ""}
        </div>
        ${active.compliance?.ok === false ? `<div class="alert">${active.compliance.violations.map((v) => esc(v.message)).join("<br>")}</div>` : ""}
        <div class="seg" style="align-self:flex-start;box-shadow:none;background:var(--hover)">
          <button type="button" data-rtab="notes" class="${ui.reelTab === "notes" ? "on" : ""}">${tr("notes", { value: (anns.length + openRecs.length) ? ` · ${anns.length + openRecs.length}` : "" })}</button>
          <button type="button" data-rtab="script" class="${ui.reelTab === "script" ? "on" : ""}">${tr("script")}</button>
        </div>
        ${ui.reelTab === "script" ? `<div class="doc-body-wrap" id="reelScriptWrap"><div class="script doc-body ${ui.freeSelectMode ? "" : "block-mode"}" id="reelScriptBody">${renderBlockDocumentHtml(active.script || "")}</div><div class="va-layer" id="reelScriptVa" data-va-ui="true"></div></div>` : (() => {
          const reelDraftKey = `reel:${proj.id}::${active.id}`;
          const savedBaseline = reelLiveNote.created && reelLiveNote.reelId === active.id ? (reelLiveNote.lastSavedText || "") : "";
          registerDraftBaseline(reelDraftKey, savedBaseline);
          const liveVal = reelLiveNote.annId && reelLiveNote.reelId === active.id
            ? (getDraft(reelDraftKey) ?? savedBaseline)
            : (getDraft(reelDraftKey) ?? "");
          return `
          <div style="display:flex;flex-direction:column;gap:8px">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span class="lbl" style="margin:0">${reelLiveNote.created ? tr("editingNote") : tr("liveNote")}</span>
              <span class="chip mono" id="reelLiveTime">@${fmtSec(reelLiveNote.timeSec ?? 0)}</span>
              <span style="flex:1"></span>
              <span id="reelSaveState" class="save-state">${reelLiveNote.created ? tr("saved") : tr("autoSaveActive")}</span>
            </div>
            <textarea id="reelNoteInput" data-item-key="${esc(`${proj.id}::${active.id}`)}" data-draft-key="${esc(reelDraftKey)}" class="field" placeholder="${tr("writeOrDictateGSavesAsYou")}">${esc(liveVal)}</textarea>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              <button id="btnDictateReelNote" class="btn voice-inline ${ui.recording ? "rec" : ""}" type="button" title="${tr("recordOrStopAVoiceNoteG")}">${ic("mic")} <span>${tr("recordVoice")}</span> <kbd>G</kbd></button>
              ${videoSrc ? `<button id="btnReelAnnotateFrame" class="btn frame-ann-trigger" type="button" title="${tr("annotateFrameHint")}">${ic("pencil")} <span>${tr("annotateFrame")}</span></button>` : ""}
              ${reelLiveNote.created ? `<button id="btnNewReelNote" class="btn" type="button" title="${tr("finishThisNoteAndStartAnotherEnter")}">${tr("newNote")}</button>` : ""}
            </div>
          </div>
          ${anns.length ? `<div style="display:flex;flex-direction:column;gap:8px">${anns.map((a) => {
            const isEditing = reelLiveNote.annId === a.id;
            const cardHtml = annotationsHtml([a], false, proj.id);
            return cardHtml.replace('class="note ', `class="note ${isEditing ? "editing " : ""}`).replace('data-ann-card="', `data-reel-edit="${esc(a.id)}" data-ann-card="`);
          }).join("")}</div>` : ""}
          ${(openRecs.length || hasPendingRec) ? `<div style="display:flex;flex-direction:column;gap:8px"><span class="lbl">${tr("recordings", { value: openRecs.length + (hasPendingRec && !openRecs.length ? 1 : 0) })}</span>${recordingsHtml(openRecs, proj.id, { targetType: "reel", targetId: active.id })}</div>` : ""}
          ${resolvedRecs.length ? `<details class="resolved-group"><summary>${tr("resolvedRecordings", { value: resolvedRecs.length })}</summary><div style="display:flex;flex-direction:column;gap:8px">${recordingsHtml(resolvedRecs, proj.id)}</div></details>` : ""}`;
        })()}
      </div>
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
