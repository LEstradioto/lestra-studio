import { arenaHideElimByKey, itemArenaState, variantDisplayLabel, itemScopeKey } from "./arena-state.mjs";
import { t as tr, tCount as trCount } from "../../core/i18n.mjs";
// HTML builders for the Design HUD, variant rail, popovers and drawer.
import { STATUS_LABEL, currentProject, esc, getDraft, registerDraftBaseline, ui } from "../../core/context.mjs";
import { hasUndo } from "../../core/undo.mjs";
import { annotationsHtml } from "../../ui/annotations.mjs";
import { countBuckets } from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { notifyAgentBtnHtml, recordingsHtml, roundContextCardHtml } from "../../ui/review-cards.mjs";
import {
  PREV_ROUND_SLOT, activeAnchorId, activeViewedVariant, allQueueItems, formatBundleDisplay, itemEvalData,
  prevRoundLabelFor, sortedBundles, usefulSurfacesForBundle,
} from "./model.mjs";

const DEC_PILL_META = {
  approved: { cls: "approved", get label() { return tr("approved"); } },
  needs_changes: { cls: "needs_changes", get label() { return tr("adjust"); } },
  rejected: { cls: "rejected", get label() { return tr("reject"); } },
  pending: { cls: "pending", get label() { return tr("pending"); } },
};

export function progressBarHtml(bCounts) {
  const approved = bCounts?.done || 0;
  const needsChanges = bCounts?.warn || 0;
  const rejected = bCounts?.out || 0;
  const pending = bCounts?.todo || 0;
  const unchanged = bCounts?.unchanged || 0;
  const labelParts = [
    tr("approvedCount", { approved }),
    tr("toAdjust", { needsChanges }),
    tr("rejectedCount", { rejected }),
    tr("pendingCount", { pending }),
  ];
  if (unchanged > 0) labelParts.push(tr("unchangedCount", { unchanged }));
  const label = labelParts.join(" · ");
  const segs = [
    approved > 0 ? `<span class="prog-seg done" style="flex:${approved} 1 0%"></span>` : "",
    needsChanges > 0 ? `<span class="prog-seg warn" style="flex:${needsChanges} 1 0%"></span>` : "",
    rejected > 0 ? `<span class="prog-seg out" style="flex:${rejected} 1 0%"></span>` : "",
    pending > 0 ? `<span class="prog-seg todo" style="flex:${pending} 1 0%"></span>` : "",
    unchanged > 0 ? `<span class="prog-seg unchanged" style="flex:${unchanged} 1 0%"></span>` : "",
  ].filter(Boolean).join("");
  return `<div class="progress" id="designProgress" role="img" aria-label="${esc(label)}" title="${esc(label)}">${segs}</div>`;
}

export function stackIndicatorHtml(proj, bundle) {
  const ordered = sortedBundles(proj);
  if (ordered.length <= 1) return "";
  const activeIdx = Math.max(0, ordered.findIndex((b) => b.id === bundle.id));
  const tip = tr("reviewOf", { first: activeIdx + 1, second: ordered.length });
  if (ordered.length <= 6) {
    const pips = ordered.map((b) => {
      const isActive = b.id === bundle.id;
      const bc = countBuckets("design", allQueueItems(b), { proj, bundle: b });
      const cls = isActive
        ? "active"
        : bc.warn > 0
          ? "warn"
          : (bc.todo === 0 && bc.total > 0 ? "done" : "");
      return `<span class="rev-pip ${cls}" aria-hidden="true"></span>`;
    }).join("");
    return `<span class="rev-stack-pips" title="${esc(tip)}" aria-label="${esc(tip)}">${pips}</span>`;
  }
  return `<span class="rev-stack-badge" title="${esc(tip)}" aria-label="${esc(tip)}">${ic("layers")}<span>${activeIdx + 1}/${ordered.length}</span></span>`;
}

export function hudAbZoneHtml(m, showInteractive = false) {
  if (!m.item || m.item.isTechnicalPolish) return `<div class="hud-ab-zone" id="hudAbZone" hidden></div>`;
  if (showInteractive) {
    if (m.hasImage) {
      return `<div class="hud-ab-zone" id="hudAbZone" role="group" aria-label="${tr("viewMode")}">
        <button type="button" class="hud-ab-btn" data-ab-mode="image" aria-pressed="false" title="${tr("showImageX")}">${tr("image")}</button>
        <button type="button" class="hud-ab-btn on" data-ab-mode="interactive" aria-pressed="true" title="${tr("interactivePreviewX")}">${tr("interactive")}</button>
      </div>`;
    }
    return `<div class="hud-ab-zone" id="hudAbZone"><span class="hud-ab-static">${tr("interactive")}</span></div>`;
  }
  if (!m.hasPair) return `<div class="hud-ab-zone" id="hudAbZone" hidden></div>`;
  const lens = m.hasPair || ui.lens === "mosaic" ? ui.lens : "panic";
  const anchorId = activeAnchorId(m.item);
  const candId = activeViewedVariant(m.item);
  const hasMulti = (m.item.variants?.length || 0) > 1;
  const hasBefore = Boolean(m.item.beforeImage);
  const hasPrevRound = Boolean(m.item.previousRoundImage);
  const prevLbl = prevRoundLabelFor(m.item);
  const arena = itemArenaState(m.bundle, m.item);
  const blind = Boolean(arena?.blind);
  const blindLabelFor = (vid) => {
    const idx = (m.item.variants || []).findIndex((v) => v.id === vid);
    return idx >= 0 ? tr("proposal", { value: idx + 1 }) : vid;
  };
  const refLbl = anchorId === "before"
    ? tr("before")
    : anchorId === PREV_ROUND_SLOT
      ? prevLbl
      : tr("anchorVariant", { value: blind ? blindLabelFor(anchorId) : anchorId });
  const candLbl = hasMulti && candId && candId !== "before"
    ? (blind ? blindLabelFor(candId) : tr("afterVariant", { candId }))
    : tr("after");

  if (!hasMulti && hasPrevRound) {
    const isPanic = lens === "panic";
    const showingRef = (m.effectiveShow || ui.show) === "before";
    if (lens === "slider") {
      return `<div class="hud-ab-zone" id="hudAbZone" role="group" aria-label="${tr("sliderWithPreviousRound", { prevLbl: esc(prevLbl) })}">
        ${hasBefore ? `<button type="button" class="hud-ab-btn ${anchorId === "before" ? "split-on" : ""}" data-ab-top="before" aria-pressed="${anchorId === "before"}" title="${tr("compareBeforeAndAfter")}">${tr("before")}</button>` : ""}
        <button type="button" class="hud-ab-btn is-prev-round ${anchorId === PREV_ROUND_SLOT ? "split-on" : ""}" data-ab-top="${PREV_ROUND_SLOT}" aria-pressed="${anchorId === PREV_ROUND_SLOT}" title="${tr("compareWithAfter", { prevLbl: esc(prevLbl) })}">${esc(prevLbl)}</button>
        <span class="hud-ab-div" aria-hidden="true">│</span>
        <button type="button" class="hud-ab-btn split-on" data-ab-top="after" aria-pressed="false" title="${tr("showAfterSpace")}">${esc(candLbl)}</button>
      </div>`;
    }
    const beforeOn = isPanic ? ((showingRef && anchorId === "before") || candId === "before") : anchorId === "before";
    const prevOn = isPanic ? (showingRef && anchorId === PREV_ROUND_SLOT) : anchorId === PREV_ROUND_SLOT;
    const afterOn = isPanic && !beforeOn && !prevOn;
    return `<div class="hud-ab-zone" id="hudAbZone" role="group" aria-label="${tr("beforeOrPreviousOrAfter", { prevLbl: esc(prevLbl) })}">
      ${hasBefore ? `<button type="button" class="hud-ab-btn ${beforeOn ? "on" : ""}" data-ab-top="before" aria-pressed="${beforeOn}" title="${tr("showBeforeSpace")}">${tr("before")}</button>` : ""}
      <button type="button" class="hud-ab-btn is-prev-round ${prevOn ? "on" : ""}" data-ab-top="${PREV_ROUND_SLOT}" aria-pressed="${prevOn}" title="${tr("comparePreviousRoundWithCurrent", { prevLbl: esc(prevLbl) })}">${esc(prevLbl)}</button>
      <button type="button" class="hud-ab-btn ${afterOn ? "on" : ""}" data-ab-top="after" aria-pressed="${afterOn}" title="${tr("showAfterSpace")}">${esc(candLbl)}</button>
    </div>`;
  }

  if (lens === "slider") {
    return `<div class="hud-ab-zone" id="hudAbZone" role="group" aria-label="${tr("beforeAndAfterSlider")}">
      <button type="button" class="hud-ab-btn ${anchorId === PREV_ROUND_SLOT ? "is-prev-round " : ""}split-on" data-ab-top="${anchorId === PREV_ROUND_SLOT ? PREV_ROUND_SLOT : "before"}" aria-pressed="false" title="${tr("showReferenceSpace")}">${esc(refLbl)}</button>
      <span class="hud-ab-div" aria-hidden="true">│</span>
      <button type="button" class="hud-ab-btn split-on" data-ab-top="after" aria-pressed="false" title="${tr("showAfterSpace")}">${esc(candLbl)}</button>
    </div>`;
  }

  const isPanic = lens === "panic";
  const beforeOn = isPanic && ((m.effectiveShow || ui.show) === "before" || candId === "before");
  const afterOn = isPanic && !beforeOn;
  return `<div class="hud-ab-zone" id="hudAbZone" role="group" aria-label="${tr("beforeOrAfter")}">
    <button type="button" class="hud-ab-btn ${anchorId === PREV_ROUND_SLOT ? "is-prev-round " : ""}${beforeOn ? "on" : ""}" data-ab-top="${anchorId === PREV_ROUND_SLOT ? PREV_ROUND_SLOT : "before"}" aria-pressed="${beforeOn}" title="${tr("showReferenceSpace")}">${esc(refLbl)}</button>
    <button type="button" class="hud-ab-btn ${afterOn ? "on" : ""}" data-ab-top="after" aria-pressed="${afterOn}" title="${tr("showAfterSpace")}">${esc(candLbl)}</button>
  </div>`;
}

export function decisionPillHtml(item) {
  if (!item) return "";
  const raw = item.isTechnicalPolish
    ? (item.technicalPolishApproved ? "approved" : "pending")
    : (item.decision || "pending");
  const meta = DEC_PILL_META[raw] || DEC_PILL_META.pending;
  return `<span class="dec-pill ${meta.cls}" id="hudDecPill" title="${tr("status", { value: esc(meta.label) })}" aria-label="${tr("status", { value: esc(meta.label) })}"><span class="dec-dot" aria-hidden="true"></span><span class="dec-lbl">${esc(meta.label)}</span></span>`;
}

function journeyPillHtml(item) {
  const j = item?.journey;
  if (!j || typeof j !== "object") return "";
  const hasIdx = j.stepIndex !== null && j.stepIndex !== undefined && Number.isFinite(Number(j.stepIndex));
  const hasCnt = j.stepCount !== null && j.stepCount !== undefined && Number.isFinite(Number(j.stepCount));
  const stepIndex = hasIdx ? Number(j.stepIndex) : 0;
  const stepCount = hasCnt ? Number(j.stepCount) : 0;
  const action = typeof j.action === "string" ? j.action.trim() : "";
  if (!hasIdx && !hasCnt && !action) return "";
  const stepErr = typeof j.stepError === "string" ? j.stepError.trim() : "";
  const isDiv = !stepErr && Boolean(j.firstDivergent);
  const cls = ["hud-journey-pill", stepErr ? "is-err" : isDiv ? "is-div" : ""].filter(Boolean).join(" ");
  const stepLabel = hasCnt ? tr("step", { stepIdx: stepIndex, stepCnt: stepCount }) : tr("stepNumber", { stepIndex });
  const flowLabel = typeof j.flowTitle === "string" && j.flowTitle.trim()
    ? j.flowTitle.trim()
    : (typeof j.flowId === "string" ? j.flowId.trim() : "");
  const tipParts = [
    flowLabel,
    stepLabel,
    action,
    stepErr || (isDiv ? tr("firstDivergentStepInThisJourney") : ""),
  ].filter(Boolean);
  return `<span class="${cls}" title="${esc(tipParts.join(" · "))}">${esc(stepLabel)}${action ? `<span class="hjp-act"> · ${esc(action)}</span>` : ""}</span>`;
}

export function evalSignalHtml(m, showInteractive = false) {
  const sig = m.evalSignal;
  if (!m.item || m.item.isTechnicalPolish) return `<span id="evalSignalWrap" data-alerts="0" hidden></span>`;
  const journeyHtml = journeyPillHtml(m.item);
  if (!sig.findings.length) {
    const viewed = showInteractive && (m.item.variants?.length || 0) > 1 ? activeViewedVariant(m.item) : "";
    const arena = itemArenaState(m.bundle, m.item);
    const viewedIdx = viewed ? (m.item.variants || []).findIndex((v) => v.id === viewed) : -1;
    const viewedLbl = viewed
      ? (arena?.blind && viewedIdx >= 0 ? tr("proposal", { value: viewedIdx + 1 }) : tr("variant", { anchorId: viewed }))
      : "";
    const parts = [
      m.item.id,
      viewedLbl,
      !showInteractive ? (sig.evaluating ? "avaliando…" : sig.monoText) : "",
    ].filter(Boolean);
    if (!journeyHtml) {
      return `<span id="evalSignalWrap" class="hud-meta-quiet" data-alerts="0">${esc(parts.join(" · "))}</span>`;
    }
    return `<span id="evalSignalWrap" class="hud-meta-quiet has-journey" data-alerts="0">${journeyHtml}<span class="hud-meta-txt">${esc(parts.join(" · "))}</span></span>`;
  }

  const topFindings = sig.findings.slice(0, 5);
  const sevCls = sig.alertsCount > 0 ? sig.severity : "ok";
  const chipLabel = sig.alertsCount > 0 ? `! ${sig.alertsCount}` : `✓ ${sig.findings.length}`;
  const discHtml = `<div class="eval-disc" id="evalDisc" ${ui.evalExpanded ? "" : "hidden"}>
    ${topFindings.map((f, idx) => `<button type="button" class="eval-row" data-eval-idx="${idx}">
        <span class="eg ${f.kind}" aria-hidden="true">${esc(f.glyph)}</span>
        <span class="ec">${esc(f.criterion)}</span>
        <span class="ee">${esc(f.evidence)}${f.isVlm ? " " + tr("ai") : ""}</span>
      </button>`).join("")}
    <div class="eval-disc-foot"><button type="button" class="link" id="btnEvalSeeAll">${tr("seeAllInTheDrawer")}</button></div>
  </div>`;

  return `<span id="evalSignalWrap" class="eval-sig-wrap${journeyHtml ? " has-journey" : ""}" data-alerts="${sig.alertsCount}">${journeyHtml}<button type="button" class="eval-chip ${sevCls}" id="evalSignalBtn" aria-expanded="${ui.evalExpanded ? "true" : "false"}" aria-controls="evalDisc" title="${esc(sig.fullText)}">${esc(chipLabel)}</button>${discHtml}</span>`;
}

export function modifierWordsHtml(m) {
  const words = [];
  if (ui.longHintVisible && !ui.columns) {
    words.push(`<button type="button" class="mod-word hint" data-mod="columns-on" title="${tr("enableColumnsL")}">${tr("longPageL")}</button>`);
  }
  if (ui.columns) {
    words.push(`<button type="button" class="mod-word" data-mod="columns" title="${tr("disableColumnsL")}">${tr("columns")}</button>`);
  }
  const { bands } = itemEvalData(m.item);
  if (ui.bands && bands?.bands?.length) {
    const d = Math.round(Number(bands.totalDeltaY ?? bands.netDeltaHeight ?? 0) || 0);
    const lbl = d ? tr("aligned", { value: d > 0 ? `+${d}px` : `−${Math.abs(d)}px` }) : tr("alignedLabel");
    words.push(`<button type="button" class="mod-word" data-mod="bands" title="${tr("disableAlignmentB")}">${esc(lbl)}</button>`);
  }
  if (ui.zoom > 1.02) {
    words.push(`<button type="button" class="mod-word" data-mod="zoom" title="${tr("returnToFitZ")}">${Math.round(ui.zoom * 100)}%</button>`);
  }
  return `<span class="mod-words" id="modWords">${words.join(`<span aria-hidden="true">·</span>`)}</span>`;
}

export function variantRailHtml(m) {
  const { item } = m;
  if (!item || item.isTechnicalPolish) return `<div class="seg vrail" id="variantRail" hidden></div>`;
  const vs = item.variants || [];
  if (!m.hasPair && vs.length < 2) return `<div class="seg vrail" id="variantRail" hidden></div>`;

  const lens = m.hasPair || ui.lens === "mosaic" ? ui.lens : "panic";
  const viewed = activeViewedVariant(item);
  const anchor = activeAnchorId(item);
  const saved = item.selectedVariant;
  const showingRef = lens === "panic" && (m.effectiveShow || ui.show) === "before";
  const hasBefore = Boolean(item.beforeImage);
  const hasPrevRound = Boolean(item.previousRoundImage);
  const prevLbl = prevRoundLabelFor(item);

  // Simple pair (Antes vs Depois, plus optional r1 previous round)
  if (vs.length <= 1) {
    if (hasPrevRound) {
      const beforeOn = (showingRef && anchor === "before") || viewed === "before";
      const prevOn = showingRef && anchor === PREV_ROUND_SLOT;
      const afterOn = !beforeOn && !prevOn;
      return `<div class="seg vrail" id="variantRail" role="group" aria-label="${tr("itemVersionWithPreviousRound", { prevLbl: esc(prevLbl) })}">
        ${hasBefore ? `<button type="button" data-vlocal="before" class="${beforeOn ? "on ref" : ""} ${anchor === "before" ? "is-anchor" : ""}" aria-pressed="${beforeOn}" title="${tr("showBeforeSpaceOr")}">${tr("before")}</button>` : ""}
        <button type="button" data-vlocal="${PREV_ROUND_SLOT}" class="${prevOn ? "on ref" : ""} ${anchor === PREV_ROUND_SLOT ? "is-anchor" : ""}" aria-pressed="${prevOn}" title="${tr("comparePreviousRoundWithCurrentR", { prevLbl: esc(prevLbl), prevLbl2: esc(prevLbl), third: item.round || 2 })}">${esc(prevLbl)}</button>
        <span class="v-sep" aria-hidden="true"></span>
        <button type="button" data-vlocal="after" class="${afterOn ? "on cand" : ""}" aria-pressed="${afterOn}" title="${tr("showAfterRSpaceOr", { value: item.round || 2 })}">${tr("after")}</button>
      </div>`;
    }
    const beforeOn = showingRef || viewed === "before";
    const afterOn = !beforeOn;
    return `<div class="seg vrail vrail-simple-pair" id="variantRail" role="group" aria-label="${tr("itemVersionBeforeOrAfter")}">
      <button type="button" data-vlocal="before" class="${beforeOn ? "on ref" : ""}" aria-pressed="${beforeOn}" title="${tr("showBeforeSpaceOr")}">${tr("before")}</button>
      <button type="button" data-vlocal="after" class="${afterOn ? "on cand" : ""}" aria-pressed="${afterOn}" title="${tr("showAfterSpaceOr")}">${tr("after")}</button>
    </div>`;
  }

  const arena = itemArenaState(m.bundle, item);
  const blind = Boolean(arena?.blind);
  const isNoneActive = Boolean(arena?.noneChosen && item.decision === "rejected");
  const noneBtnHtml = `<span class="v-sep" aria-hidden="true"></span><button type="button" id="btnArenaNone" class="v-none ${isNoneActive ? "on" : ""}" aria-pressed="${isNoneActive}" title="${tr("rejectAllProposalsNoDirection")}">${tr("none")}</button>`;

  // >9 variants: compact cycle button
  if (vs.length > 9) {
    const curVarIdx = (showingRef ? vs.findIndex((v) => v.id === anchor) : vs.findIndex((v) => v.id === viewed));
    const curLabel = showingRef
      ? (anchor === "before" ? tr("before") : anchor === PREV_ROUND_SLOT ? prevLbl : (blind && curVarIdx >= 0 ? `P${curVarIdx + 1}` : anchor))
      : (viewed === "before" ? tr("before") : (blind && curVarIdx >= 0 ? `P${curVarIdx + 1}` : (viewed || "A")));
    return `<div class="seg vrail" id="variantRail" role="group" aria-label="${tr("variants")}">
      <span class="v-axis" aria-hidden="true"><span class="v-up">▴</span><span class="v-dn">▾</span></span>
      <button type="button" id="btnVariantCompact" title="${tr("cycleVariantsOrV09Selects")}">${esc(curLabel)} ▾ /${vs.length}</button>
      ${noneBtnHtml}
    </div>`;
  }

  // 2-9 variants: ↕ Antes [r1] | A B C D... | Nenhuma
  const chips = [];
  if (hasBefore) {
    const isRefActive = showingRef && anchor === "before";
    const isCandActive = !showingRef && viewed === "before";
    const isOn = isRefActive || isCandActive;
    const isAnc = anchor === "before";
    const cls = [isOn ? (isRefActive ? "on ref" : "on cand") : "", isAnc ? "is-anchor" : ""].filter(Boolean).join(" ");
    chips.push(`<button type="button" data-vlocal="before" class="${cls}" aria-pressed="${isOn}" title="${tr("before0OrShift0PinsAnchor")}">${tr("before")}</button>`);
  }
  if (hasPrevRound) {
    const isRefActive = showingRef && anchor === PREV_ROUND_SLOT;
    const isAnc = anchor === PREV_ROUND_SLOT;
    const cls = [isRefActive ? "on ref" : "", isAnc ? "is-anchor" : ""].filter(Boolean).join(" ");
    chips.push(`<button type="button" data-vlocal="${PREV_ROUND_SLOT}" class="${cls}" aria-pressed="${isRefActive}" title="${tr("previousRoundClickToCompareR", { prevLbl: esc(prevLbl), prevLbl2: esc(prevLbl), third: item.round || 2 })}">${esc(prevLbl)}</button>`);
  }
  if (hasBefore || hasPrevRound) {
    chips.push(`<span class="v-sep" aria-hidden="true"></span>`);
  }
  vs.forEach((v, idx) => {
    const isRefActive = showingRef && anchor === v.id;
    const isCandActive = !showingRef && viewed === v.id;
    const isOn = isRefActive || isCandActive;
    const isAnc = anchor === v.id;
    const isStandbyCand = viewed === v.id && showingRef;
    const isSaved = saved === v.id && item.decision && item.decision !== "pending";
    const isFav = arena?.favorite === v.id;
    const isElim = Boolean(arena?.eliminated.has(v.id));
    const cls = [
      isOn ? (isRefActive ? "on ref" : "on cand") : "",
      isAnc ? "is-anchor" : "",
      isStandbyCand ? "is-cand" : "",
      isFav ? "is-favorite" : "",
      isElim ? "is-eliminated" : "",
    ].filter(Boolean).join(" ");
    const chipText = blind ? `P${idx + 1}` : v.id;
    const dispLabel = variantDisplayLabel(item, v, idx, blind);
    const tipBase = blind
      ? dispLabel
      : (v.label && v.label !== v.id ? tr("variantLabel", { first: v.id, second: v.label }) : tr("variant", { anchorId: v.id }));
    const tipMeta = [isFav ? tr("favorite") : "", isElim ? tr("eliminatedVariant") : ""].filter(Boolean).join(" · ");
    const tipLabel = tipMeta ? `${tipBase} · ${tipMeta}` : tipBase;
    const favMark = isFav ? `<span class="v-fav" aria-hidden="true">★</span>` : "";
    chips.push(`<button type="button" data-vlocal="${esc(v.id)}" class="${cls}" aria-pressed="${isOn}" title="${tr("pinVariantHint", { tipLabel: esc(tipLabel), second: idx + 1, third: idx + 1 })}">${favMark}${esc(chipText)}${isSaved ? `<span class="v-saved" title="${tr("variantSavedWithDecision")}"></span>` : ""}</button>`);
  });

  return `<div class="seg vrail" id="variantRail" role="group" aria-label="${tr("itemVersionsAndVariants")}">
    <span class="v-axis" aria-hidden="true" title="${tr("useToBrowseVersions")}"><span class="v-up">▴</span><span class="v-dn">▾</span></span>
    ${chips.join("")}
    ${noneBtnHtml}
  </div>`;
}

export function lensParamStripHtml(m) {
  const hasMask = Boolean(m?.diff);
  if (ui.lens === "panic" && ui.autoPanicActive) {
    return `<div class="lens-strip" id="lensStrip" role="group" aria-label="${tr("autoFlipSpeed")}">
      <button type="button" class="ls-btn" data-param="-1" aria-label="${tr("faster")}">◂</button>
      <span class="ls-val" id="lensParamVal">${ui.autoPanicMs}ms</span>
      <button type="button" class="ls-btn" data-param="1" aria-label="${tr("slower")}">▸</button>
    </div>`;
  }
  if (ui.lens === "slider") {
    return `<div class="lens-strip" id="lensStrip" role="group" aria-label="${tr("cutPosition")}">
      <button type="button" class="ls-btn" data-param="-1" aria-label="${tr("moveCutLeft")}">◂</button>
      <span class="ls-val" id="lensParamVal">${Math.round(ui.cut)}%</span>
      <button type="button" class="ls-btn" data-param="1" aria-label="${tr("moveCutRight")}">▸</button>
    </div>`;
  }
  if (ui.lens === "overlay") {
    const valText = ui.overlayMode === "difference" ? `${ui.overlayGain.toFixed(ui.overlayGain % 1 ? 1 : 0)}×` : `${Math.round(ui.overlayOpacity)}%`;
    return `<div class="lens-strip" id="lensStrip" role="group" aria-label="${tr("overlaySettings")}">
      <button type="button" class="ls-btn ${ui.overlayMode === "onion" ? "on" : ""}" data-ov="onion" aria-checked="${ui.overlayMode === "onion"}" role="radio">${tr("blend")}</button>
      <button type="button" class="ls-btn ${ui.overlayMode === "difference" ? "on" : ""}" data-ov="difference" aria-checked="${ui.overlayMode === "difference"}" role="radio">${tr("difference")}</button>
      <button type="button" class="ls-btn ${ui.overlayMode === "heatmap" ? "on" : ""}" data-ov="heatmap" aria-checked="${ui.overlayMode === "heatmap"}" role="radio" ${hasMask ? "" : `title="${tr("noPrecomputedMaskInThisBundle")}"`}>${tr("map")}</button>
      <span class="ls-sep"></span>
      <button type="button" class="ls-btn" data-param="-1" aria-label="${tr("decreaseValue")}">◂</button>
      <span class="ls-val" id="lensParamVal">${valText}</span>
      <button type="button" class="ls-btn" data-param="1" aria-label="${tr("increaseValue")}">▸</button>
    </div>`;
  }
  if (ui.lens === "mosaic" && (m?.item?.variants?.length || 0) > 1) {
    const arena = itemArenaState(m.bundle, m.item);
    const blind = Boolean(arena?.blind);
    const elimCount = arena?.eliminated?.size || 0;
    const scopeKey = itemScopeKey(currentProject(), m.bundle, m.item);
    const hideElim = Boolean(elimCount > 0 && arenaHideElimByKey.get(scopeKey));
    return `<div class="lens-strip" id="lensStrip" role="group" aria-label="${tr("mosaicLayout")}">
      <button type="button" class="ls-btn ${ui.mosaicMode === "pair" ? "on" : ""}" data-mosaic="pair" aria-checked="${ui.mosaicMode === "pair"}" role="radio">2-up</button>
      <button type="button" class="ls-btn ${ui.mosaicMode === "grid" ? "on" : ""}" data-mosaic="grid" aria-checked="${ui.mosaicMode === "grid"}" role="radio">${tr("grid")}</button>
      <span class="ls-sep" aria-hidden="true"></span>
      <button type="button" id="btnArenaBlind" class="ls-btn ls-arena-blind ${blind ? "on" : ""}" aria-pressed="${blind}" title="${blind ? tr("blindModeOnClickToRevealNames") : tr("hideProposalNamesAndAuthors")}">${tr("blind")}</button>
      ${elimCount > 0 && ui.mosaicMode === "grid" ? `<button type="button" id="btnArenaHideElim" class="ls-btn ls-arena-hide ${hideElim ? "on" : ""}" aria-pressed="${hideElim}" title="${hideElim ? tr("showEliminatedProposalsInGrid") : tr("hideEliminatedProposalsInGrid")}">${hideElim ? tr("showEliminated", { elimCount }) : tr("hideEliminated", { elimCount })}</button>` : ""}
    </div>`;
  }
  return `<div class="lens-strip" id="lensStrip" hidden></div>`;
}

export function reviewSwitcherPopover(m, proj) {
  const { bundle } = m;
  const ordered = sortedBundles(proj);
  const usefulSurfaces = usefulSurfacesForBundle(bundle);
  return `<div class="rev-pop ${ui.pkgOpen ? "open" : ""}" id="reviewPop" role="menu" aria-label="${tr("projectReviews")}">
    <div class="rev-pop-head">
      <span class="lbl">${tr("reviews", { value: ordered.length })}</span>
      <span class="muted" style="font:500 11px var(--mono)">⌥[ ⌥] · ⌘K</span>
    </div>
    ${ordered.map((b) => {
      const d = formatBundleDisplay(b, proj);
      const hasT = Boolean(b.technicalPolish?.length);
      const bTotal = (b.counts?.total || 0) + (hasT ? 1 : 0);
      const bDecided = (b.counts?.total || 0) - (b.counts?.pending || 0) + (hasT && b.technicalPolishApproved ? 1 : 0);
      const bPending = Math.max(0, bTotal - bDecided);
      const bUnread = Number.isFinite(Number(b.counts?.unread)) ? Number(b.counts.unread) : (b.items || []).filter((i) => i.unread).length;
      const bPct = bTotal ? Math.round((bDecided / bTotal) * 100) : 0;
      const isCur = b.id === bundle.id;
      return `<button type="button" class="rev-row ${isCur ? "on" : ""}" role="menuitemradio" aria-checked="${isCur}" data-pick-bundle="${esc(b.id)}">
        <div class="rev-row-top">
          <span class="rev-row-title">${esc(d.displayTitle)}</span>
          <span class="rev-row-meta">
            ${bUnread > 0 ? `<span class="rev-unread-tag" title="${trCount("updatedByAgent", { count: bUnread })}"><span class="dot unread" aria-hidden="true"></span>${trCount("new", { count: bUnread })}</span>` : ""}
            ${d.prTag ? `<span>${esc(d.prTag)}</span>` : ""}
            <span class="${bPending === 0 && bTotal > 0 ? "done" : ""}">${bPending === 0 && bTotal > 0 ? "✓ " : ""}${bDecided}/${bTotal}</span>
          </span>
        </div>
        <div class="rev-row-bar"><i style="width:${bPct}%"></i></div>
      </button>`;
    }).join("")}
    ${usefulSurfaces.length ? `<div class="rev-pop-sec">
      <span class="lbl">${tr("area")}</span>
      <div class="chips">
        <button type="button" class="chip ${ui.filter.surface === "all" ? "on" : ""}" data-fsurface="all">${tr("allItems")}</button>
        ${usefulSurfaces.map((s) => `<button type="button" class="chip ${ui.filter.surface === s ? "on" : ""}" data-fsurface="${esc(s)}">${esc(s)}</button>`).join("")}
      </div>
    </div>` : ""}
    ${(bundle.sourceThreadId || bundle.callbackUrl) ? `<div class="rev-pop-sec">
      ${notifyAgentBtnHtml({ mode: "design", reviewId: bundle.id, sourceThreadId: bundle.sourceThreadId, callbackUrl: bundle.callbackUrl, lastNotifiedAt: bundle.lifecycle?.lastNotifiedAt })}
    </div>` : ""}
  </div>`;
}

export function drawerVariantsHtml(m, proj = currentProject()) {
  const { bundle, item } = m;
  const vs = item?.variants || [];
  if (!vs.length) return "";
  const arena = itemArenaState(bundle, item, proj);
  const blind = Boolean(arena?.blind);
  const hasNamed = vs.some((v) => v.label && v.label !== v.id);
  const showRows = Boolean(blind || hasNamed || arena?.favorite || (arena?.eliminated?.size || 0) > 0);
  if (vs.length < 2 && !showRows) return "";
  const viewed = activeViewedVariant(item, proj, bundle);
  const rowsHtml = showRows
    ? `<span class="lbl">${blind ? tr("proposals") : tr("variants")}</span>
        ${blind ? `<div class="drawer-blind-note">${tr("blindModeOnAuthorsHidden")}</div>` : ""}
        ${vs.map((v, idx) => {
          const isFav = arena?.favorite === v.id;
          const isElim = Boolean(arena?.eliminated?.has(v.id));
          const isDecidedVar = item.selectedVariant === v.id && item.decision && item.decision !== "pending" && !arena?.noneChosen;
          const cls = ["drawer-var-row", isElim ? "is-eliminated" : ""].filter(Boolean).join(" ");
          const favHtml = isFav ? `<span class="drawer-var-fav" aria-hidden="true">★</span>` : "";
          const nameHtml = blind
            ? `<span class="mono" style="font-weight:600">${tr("proposal", { value: idx + 1 })}</span>`
            : `<span class="mono" style="font-weight:600">${esc(v.id)}</span>${v.label && v.label !== v.id ? ` · ${esc(v.label)}` : ""}`;
          return `<div class="${cls}" style="font-size:12px;color:${v.id === viewed ? "var(--ink)" : "var(--ink-2)"}">${favHtml}${nameHtml}${isDecidedVar ? ` <span style="color:var(--green)">●</span>` : ""}</div>`;
        }).join("")}`
    : "";
  return `<div id="drawerVariants" style="display:flex;flex-direction:column;gap:4px"${showRows ? "" : " hidden"}>${rowsHtml}</div>`;
}

export function drawerHtml(m) {
  const proj = currentProject();
  const { bundle, item, evalSignal } = m;
  const scopeKey = itemScopeKey(proj, bundle, item);
  const draftKey = `design:${scopeKey}`;
  const baseline = item.comment ?? "";
  registerDraftBaseline(draftKey, baseline);
  const draft = getDraft(draftKey) ?? baseline;
  const decLabel = STATUS_LABEL[item.decision] || item.decision || tr("pendingLower");
  const disp = formatBundleDisplay(bundle, proj);
  const prevLbl = prevRoundLabelFor(item);
  const comparePrev = item.previousRoundImage
    ? { label: prevLbl, active: activeAnchorId(item, proj, bundle) === PREV_ROUND_SLOT }
    : null;
  const openPinnedAnns = (m.anns || []).filter((a) => a.status === "open" && a.pin);
  const roundCallout = roundContextCardHtml({
    targetType: "bundle_item",
    targetId: item.id,
    bundleId: bundle.id,
    item,
    comparePrev,
    returnPins: openPinnedAnns,
  });
  return `<aside class="drawer" id="drawer" aria-label="${tr("itemDetails")}">
    <div class="drawer-head">
      <span class="mono muted">${esc(item.id)}</span>
      <span class="chip"><span class="dot ${esc(item.decision)}" aria-hidden="true"></span>${esc(decLabel)}</span>
      <span style="flex:1"></span>
      <button class="icon-btn" type="button" id="btnCloseDrawer" title="${tr("closeI")}" aria-label="${tr("close")}">${ic("x")}</button>
    </div>
    <div class="drawer-body">
      ${roundCallout}
      <div style="display:flex;flex-direction:column;gap:8px">
        <div class="muted" style="font-size:11.5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap"><span>${esc(disp.displayTitle)}</span>${disp.prTag ? `<span class="mono">${esc(disp.prTag)}</span>` : ""}${notifyAgentBtnHtml({ mode: "design", reviewId: bundle.id, targetId: item.id, sourceThreadId: bundle.sourceThreadId, callbackUrl: bundle.callbackUrl, lastNotifiedAt: bundle.lifecycle?.lastNotifiedAt, compact: true })}</div>
        <h2>${esc(item.title)}</h2>
        ${item.rationale ? `<p>${esc(item.rationale)}</p>` : ""}
        ${item.impact ? `<p style="color:var(--ink)">${esc(item.impact)}</p>` : ""}
      </div>
      ${drawerVariantsHtml(m, proj)}
      <div style="display:flex;flex-direction:column;gap:6px" id="drawerSignals" ${evalSignal?.findings?.length ? "" : "hidden"}>
        ${evalSignal?.findings?.length ? `<span class="lbl">${tr("signals", { value: evalSignal.findings.length })}</span>
        ${evalSignal.findings.map((f, idx) => `<button type="button" class="eval-row" data-eval-idx="${idx}">
          <span class="eg ${f.kind}" aria-hidden="true">${esc(f.glyph)}</span>
          <span class="ec">${esc(f.criterion)}</span>
          <span class="ee">${esc(f.evidence)}${f.isVlm ? " " + tr("ai") : ""}</span>
        </button>`).join("")}` : ""}
      </div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="lbl">${tr("note")}</span>
          <span id="designSaveState" class="save-state ${draft.trim() ? "saved" : ""}">${draft.trim() ? tr("autoSaved") : tr("autoSaveOn")}</span>
          <span id="designVoiceStatus" style="font-size:11px;color:var(--green)" hidden></span>
          ${ui.pendingPin ? `<span class="chip" style="color:var(--amber)">${ic("pin")} ${Math.round(ui.pendingPin.x * 100)}%, ${Math.round(ui.pendingPin.y * 100)}% <button type="button" id="btnDropPin" class="link" aria-label="${tr("removePin")}">✕</button></span>` : ""}
          <span style="flex:1"></span>
          <button id="btnDictateDesignNote" class="btn ${ui.recording ? "rec" : ""}" type="button" style="height:26px;padding:0 9px;font-size:12px" title="${tr("startStopVoiceRecordingGOrM")}">${tr("record", { icon: ic("mic") })}</button>
        </div>
        <textarea id="designComment" data-item-key="${esc(scopeKey)}" data-draft-key="${esc(draftKey)}" class="field" placeholder="${tr("typeOrRecordByVoiceSavesAs")}">${esc(draft)}</textarea>
        <div style="display:flex;gap:6px;align-items:center">
          <button id="btnUndoDesign" class="btn" type="button" ${hasUndo("design") ? "" : "disabled"} title="${tr("undoLastDecisionOrNoteZ")}">${tr("undoWithIcon", { icon: ic("undo") })}</button>
          <span style="flex:1"></span>
          <button class="btn" type="button" data-dec="pending" title="${tr("backToPendingU")}">${tr("pending")}</button>
        </div>
      </div>
      ${m.anns.length ? `<div style="display:flex;flex-direction:column;gap:8px">
        <span class="lbl">${tr("comments", { value: m.anns.length })}</span>
        ${annotationsHtml(m.anns, true)}
      </div>` : ""}
      ${(() => {
        const recs = (proj.recordings || []).filter((r) => r.targetType === "bundle_item" && r.targetId === item.id && (!r.bundleId || r.bundleId === bundle.id));
        const openRecs = recs.filter((r) => r.status !== "resolved");
        const resolvedRecs = recs.filter((r) => r.status === "resolved");
        const hasPending = (ui.rec?.uploading || []).some((u) => u.projectId === proj.id && u.targetType === "bundle_item" && u.targetId === item.id && (!u.bundleId || u.bundleId === bundle.id));
        if (!openRecs.length && !resolvedRecs.length && !hasPending) return "";
        return `<div style="display:flex;flex-direction:column;gap:8px">
          ${(openRecs.length || hasPending) ? `<span class="lbl">${tr("recordings", { value: openRecs.length + (hasPending && !openRecs.length ? 1 : 0) })}</span>${recordingsHtml(openRecs, proj.id, { targetType: "bundle_item", targetId: item.id, bundleId: bundle.id })}` : ""}
          ${resolvedRecs.length ? `<details class="resolved-group"><summary>${tr("resolvedRecordings", { value: resolvedRecs.length })}</summary><div style="display:flex;flex-direction:column;gap:8px">${recordingsHtml(resolvedRecs, proj.id)}</div></details>` : ""}
        </div>`;
      })()}
    </div>
  </aside>`;
}
