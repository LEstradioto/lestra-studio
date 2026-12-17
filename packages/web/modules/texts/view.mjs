import { bucketOf, filterByBucket } from "../../core/buckets.mjs";
import { hydrateModalDrafts } from "../../shell/appearance.mjs";
import { applyResultState, applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { textItemsForProject } from "./model.mjs";
import { t as tr, tCount as trCount } from "../../core/i18n.mjs";
import {
  announce, currentProject, esc, projPath, req, runtime, safeGet, safeSet, send, toast, toggleInstantNoAnim, ui,
} from "../../core/context.mjs";
import { decisionChange } from "../../core/decisions.mjs";
import { pushUndo, showUndoBar } from "../../core/undo.mjs";
import {
  exitUpdatesQueue, getUpdatesQueueSnapshot, gotoUpdatesQueueEdge, isUpdatesQueueActive, stepUpdatesQueue,
} from "../../core/updates-queue.mjs";
import { annotationsHtml } from "../../ui/annotations.mjs";
import { decisionFrameMeta, decisionTabHtml, syncDecisionFrameEl } from "../../ui/decision-frame.mjs";
import {
  bindFilmstripInteractions, bindStripDots, bucketFilterShortLabel, clearStripPeekTimer, countBuckets,
  hideFsHoverCard, isStripOpenOrPinned, setBucketFilter, statusRulerHtml, stripDotsHtml, syncStripClasses,
  toggleModeStrip, triggerStripPeek,
} from "../../ui/filmstrip.mjs";
import { openHistoryModal } from "../../ui/history.mjs";
import { ic } from "../../ui/icons.mjs";
import { registerRecContextProvider } from "../../ui/recorder/context.mjs";
import { notifyRecContextChange } from "../../ui/recorder/telemetry.mjs";
import { notifyAgentBtnHtml, recordingsHtml, roundContextCardHtml, unreadHudPillHtml } from "../../ui/review-cards.mjs";
import { attachTextVoiceAnnotations, renderBlockDocumentHtml } from "../../ui/text-annotations.mjs";
import { bindToolRailTrigger, renderRecRailItem, renderToolRail, setToolsOpen } from "../../ui/tool-rail.mjs";
import { flushActiveVaTextNoteAutoSave } from "../reels/live-note.mjs";
import { pushReelStatusUndo } from "../reels/playback.mjs";

export const TEXT_STYLE_OPTS = [
  { id: "editorial", label: "Editorial" },
  { id: "github", label: "GitHub" },
  { id: "email", get label() { return tr("email"); } },
  { id: "spec", label: "Spec" },
];
const TEXT_DECISION_LABEL = {
  get approved() { return tr("approved"); },
  get needs_changes() { return tr("adjust"); },
  get rejected() { return tr("rejected"); },
  get pending() { return tr("pending"); },
};

export function filteredTextItems(proj = currentProject()) {
  const raw = textItemsForProject(proj);
  let all = filterByBucket("texts", raw.all, ui.bucketFilter.texts, { proj });
  const pin = ui.pinnedInFilter.texts;
  if (pin && pin.projId === proj?.id && !all.some((x) => x.key === pin.key)) {
    const kept = raw.all.find((x) => x.key === pin.key);
    if (kept) {
      const keptSet = new Set(all.map((x) => x.key));
      keptSet.add(kept.key);
      all = raw.all.filter((x) => keptSet.has(x.key));
    }
  }
  const docs = all.filter((x) => x.group === "docs");
  const scripts = all.filter((x) => x.group === "reels");
  return { docs, scripts, all, rawAll: raw.all };
}

export function setTextDrawer(open, { instant = false } = {}) {
  ui.textPanelOpen = Boolean(open);
  const root = document.getElementById("textStageRoot");
  if (instant) toggleInstantNoAnim(root);
  root?.classList.toggle("drawer-open", ui.textPanelOpen);
  const btn = document.getElementById("btnTextInfo");
  if (btn) {
    btn.classList.toggle("on", ui.textPanelOpen);
    btn.setAttribute("aria-pressed", String(ui.textPanelOpen));
  }
  if (ui.rec?.active) requestAnimationFrame(() => notifyRecContextChange());
}

export async function decideText(nextDecision, { openDrawer = false, quiet = false } = {}) {
  const proj = currentProject();
  if (!proj) return false;
  const active = runtime.displayedReview;
  if (!active || active.key !== ui.textKey) return false;

  // If reviewing a reel script inside Textos, delegate decision to the reel status cleanly
  if (active.group === "reels") {
    const reelMap = { approved: "approved_draft", needs_changes: "needs_changes", rejected: "discarded", pending: "draft" };
    const nextReelStatus = reelMap[nextDecision] || "draft";
    const prevStatus = active.reelStatus || "draft";
    const resolved = nextReelStatus === prevStatus && nextDecision !== "pending" ? "draft" : nextReelStatus;
    const change = decisionChange(proj, active.reelRef, "status", resolved);
    const res = await change.apply();
    if (!res) return false;
    const undoEntry = pushReelStatusUndo("texts", change, prevStatus);
    if (resolved === "discarded") showUndoBar(undoEntry, () => tr("scriptDiscarded"));
    else if (!quiet) toast(TEXT_DECISION_LABEL[nextDecision] || tr("updatedLabel"));
    if (openDrawer && resolved === "needs_changes") setTextDrawer(true, { instant: true });
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
    return true;
  }

  const prevDecision = active.decision || "pending";
  const resolved = nextDecision === prevDecision && nextDecision !== "pending" ? "pending" : nextDecision;
  if (resolved === prevDecision && !openDrawer) return false;

  const change = decisionChange(proj, active.docRef, "decision", resolved);
  const res = await change.apply();
  if (!res) return false;
  const undoEntry = pushUndo({
    mode: "texts",
    undo: async () => {
      const undone = await change.undo();
      if (!undone) return false;
      toast(tr("undoMessage", { value: TEXT_DECISION_LABEL[prevDecision] || prevDecision }));
      await applyResultState(undone);
    },
  });
  if (resolved === "rejected") {
    ui.pinnedInFilter.texts = { projId: proj.id, key: active.key };
    showUndoBar(undoEntry, () => tr("textRejected", { value: (active.title || active.targetId).slice(0, 28) }));
  } else if (!quiet) {
    toast(TEXT_DECISION_LABEL[resolved] || tr("updatedLabel"));
  }
  announce(`${TEXT_DECISION_LABEL[resolved] || resolved} · ${active.title}`, { immediate: true });
  if (openDrawer && resolved === "needs_changes") setTextDrawer(true, { instant: true });
  if (res?.state) applyState(res.state, { force: true });
  else await refreshState();
  return true;
}

export async function setTextStyle(nextStyle) {
  const proj = currentProject();
  if (!proj) return false;
  const { all } = filteredTextItems(proj);
  const active = all.find((x) => x.key === ui.textKey) || all[0] || null;
  if (!active || active.group !== "docs") return false;
  if (active.style === nextStyle) return false;
  const res = await send(projPath(proj, `/texts/${encodeURIComponent(active.targetId)}`), "PATCH", { style: nextStyle });
  if (res?.state) applyState(res.state, { force: true });
  else await refreshState();
  return true;
}

export function gotoTextDoc(delta) {
  if (isUpdatesQueueActive()) {
    flushActiveVaTextNoteAutoSave();
    stepUpdatesQueue(delta);
    return;
  }
  const proj = currentProject();
  if (!proj) return;
  const { all } = filteredTextItems(proj);
  if (!all.length) return;
  flushActiveVaTextNoteAutoSave();
  const idx = Math.max(0, all.findIndex((x) => x.key === ui.textKey));
  const next = Math.max(0, Math.min(all.length - 1, idx + delta));
  if (next === idx) return;
  ui.pinnedInFilter.texts = null;
  ui.textKey = all[next].key;
  ui.textNoteCursor = -1;
  renderAll();
  triggerStripPeek("texts");
}

export function gotoTextDocEdge(edge) {
  if (isUpdatesQueueActive()) {
    flushActiveVaTextNoteAutoSave();
    gotoUpdatesQueueEdge(edge);
    return;
  }
  const proj = currentProject();
  if (!proj) return;
  const { all } = filteredTextItems(proj);
  if (!all.length) return;
  flushActiveVaTextNoteAutoSave();
  ui.pinnedInFilter.texts = null;
  ui.textKey = edge === "last" ? all[all.length - 1].key : all[0].key;
  ui.textNoteCursor = -1;
  renderAll();
  triggerStripPeek("texts");
}

export function renderTexts(proj) {
  const { docs, scripts, all, rawAll } = filteredTextItems(proj);
  const bCounts = countBuckets("texts", rawAll, { proj });
  const countOf = (item) => (proj.annotations || []).filter((a) => a.targetType === item.targetType && a.targetId === item.targetId && a.quote && a.status === "open").length;
  const activeIdx = all.length ? Math.max(0, all.findIndex((x) => x.key === ui.textKey)) : -1;
  const active = activeIdx >= 0 ? all[activeIdx] : null;
  if (active) ui.textKey = active.key;
  runtime.displayedReview = active;
  const anns = active
    ? (proj.annotations || []).filter((a) => a.targetType === active.targetType && a.targetId === active.targetId && a.quote)
    : [];
  const openAnns = anns.filter((a) => a.status !== "resolved");
  const resolvedAnns = anns.filter((a) => a.status === "resolved");
  const recs = active
    ? (proj.recordings || []).filter((r) => r.targetType === active.targetType && r.targetId === active.targetId)
    : [];
  const openRecs = recs.filter((r) => r.status !== "resolved");
  const resolvedRecs = recs.filter((r) => r.status === "resolved");
  const hasPendingRec = active
    ? (ui.rec?.uploading || []).some((u) => u.projectId === proj.id && u.targetType === active.targetType && u.targetId === active.targetId)
    : false;
  const openTotal = openAnns.length + openRecs.length;
  const stripOpen = isStripOpenOrPinned("texts");
  const stripPeek = Boolean(ui.stripPeek.texts && !stripOpen);
  const stripPinned = Boolean(ui.stripPinned.texts);
  const filterBadge = bucketFilterShortLabel(ui.bucketFilter.texts);
  const stripSig = `${ui.bucketFilter.texts}|` + all.map((it) => `${it.key}:${bucketOf("texts", it, { proj })}:${countOf(it)}:${it.unread ? 1 : 0}:${it.title || ""}`).join(",");

  const stripTile = (it) => {
    const n = countOf(it);
    const bkt = bucketOf("texts", it, { proj });
    const isUnread = Boolean(it.unread);
    return `<button class="fs-tile text ${active && it.key === active.key ? "on" : ""} ${bkt === "out" ? "out" : ""} ${isUnread ? "is-unread" : ""}" data-tkey="${esc(it.key)}" type="button" aria-label="${esc(`${it.title}${isUnread ? " (atualizado)" : ""}`)}">
      ${isUnread ? `<span class="fs-unread-dot" aria-hidden="true"></span>` : ""}
      <span class="dot ${bkt}" aria-hidden="true"></span>
      <span class="fs-title">${esc(it.title)}</span>
      ${n ? `<span class="fs-cnt">${n}</span>` : ""}
    </button>`;
  };

  const textRailHtml = active
    ? renderToolRail({
        label: tr("copyTools"),
        triggerLabel: tr("documentTools"),
        extraClass: "text-rail",
        items: [
          {
            id: "btnModeBlocks",
            icon: "pilcrow",
            label: tr("sentenceMode"),
            active: !ui.freeSelectMode,
            pressed: !ui.freeSelectMode,
            title: tr("sentenceModeHint"),
          },
          {
            id: "btnModeFree",
            icon: "textCursor",
            label: tr("freeSelection"),
            active: ui.freeSelectMode,
            pressed: ui.freeSelectMode,
            title: tr("useNativeTextSelection"),
          },
          { sep: true },
          {
            id: "btnPrevTextNote",
            icon: "arrowUp",
            label: tr("previousNote"),
            kbd: "⇧D",
            disabled: !anns.length,
            attrs: 'aria-keyshortcuts="Shift+D"',
          },
          {
            id: "btnNextTextNote",
            icon: "arrowDown",
            label: tr("nextNote"),
            kbd: "D",
            disabled: !anns.length,
            attrs: 'aria-keyshortcuts="d"',
          },
          {
            id: "btnToolReframe",
            icon: "sparkles",
            label: "Reframe",
            kbd: "R",
            disabled: !ui.state?.reframeConfigured,
            title: ui.state?.reframeConfigured ? tr("generateReframeVariationsForTheSelectedSentence") : tr("reframeIsNotConfiguredHere"),
          },
          { sep: true },
          {
            id: "btnOpenNewTextDock",
            icon: "plus",
            label: tr("newText"),
            title: tr("addNewText"),
          },
          active.deletable ? {
            id: "btnDelText",
            icon: "trash",
            label: tr("removeText"),
            danger: true,
            title: tr("removeTextZToUndo"),
          } : null,
          { sep: true },
          renderRecRailItem(),
          {
            id: "btnTextRailCmd",
            icon: "dots",
            label: tr("commands"),
            kbd: "⌘K",
            attrs: 'aria-haspopup="dialog"',
            ariaLabel: tr("openTheCommandPalette"),
          },
        ],
      })
    : "";

  const activeDecStatus = active
    ? (active.group === "reels" ? (active.reelStatus || "draft") : (active.decision || "pending"))
    : "pending";
  const decMeta = active ? decisionFrameMeta(activeDecStatus) : null;

  return `<section class="dz ${active ? "has-rail" : ""} ${active && ui.textPanelOpen ? "drawer-open" : ""} ${stripOpen ? "strip-open" : ""} ${stripPeek ? "strip-peek" : ""} ${stripPinned ? "strip-pinned" : ""}" id="textStageRoot">
    ${active ? `<div class="hud tl hud-single">
      <button type="button" id="textTitleBtn" class="rev-trigger ${stripOpen ? "on" : ""}" aria-expanded="${stripOpen}" title="${tr("openFilmstripAndFiltersQ", { value: esc(active.title) })}">
        <span class="dot ${bucketOf("texts", active, { proj })}" aria-hidden="true"></span>
        <span class="rev-full">${esc(active.title)}</span>
        <span class="rev-short">${esc(active.title)}</span>
        <span class="rev-pr">${esc(active.kindLabel)}</span>
        ${all.length > 1 ? `<span class="rev-chev" aria-hidden="true">▾</span>` : ""}
      </button>
      ${unreadHudPillHtml(active, { id: "textUnreadPill" })}
    </div>` : ""}
    ${textRailHtml}

    <div class="tstage">
      ${active ? `<article class="doc-sheet style-${esc(active.style || "editorial")}" id="textDocSheet"${decMeta ? ` data-decision-state="${decMeta.tone}"` : ""}>
        ${decisionTabHtml(activeDecStatus, { id: "textDecisionTab" })}
        <div class="doc-head">
          <div class="doc-toolbar">
            <span class="chip"><span class="dot ${bucketOf("texts", active, { proj })}"></span>${esc(active.kindLabel)}</span>
            ${active.group === "docs" && active.decision && active.decision !== "pending" ? `<span class="chip text-dec-chip dec-${esc(active.decision)}">${esc(TEXT_DECISION_LABEL[active.decision] || active.decision)}</span>` : ""}
            ${unreadHudPillHtml(active, { extraClass: "mob-only-pill" })}
            ${anns.length ? `<button type="button" id="btnOpenTextNotesChip" class="chip" title="${tr("openAnchoredNotesI")}">${trCount("openNoteChip", { icon: ic("mic"), count: openAnns.length, resolved: resolvedAnns.length ? ` · ${resolvedAnns.length} ok` : "" })}</button>` : ""}
            <span style="flex:1"></span>
            ${active.group === "docs" ? `<select id="selTextStyle" class="doc-style-sel" aria-label="${tr("presentationStyle")}" title="${tr("documentVisualStyle")}">${TEXT_STYLE_OPTS.map((o) => `<option value="${o.id}"${(active.style || "editorial") === o.id ? " selected" : ""}>${o.label}</option>`).join("")}</select>` : ""}
            <span class="doc-scope-seg" role="group" aria-label="${tr("textFormat")}">
              <button type="button" id="btnTextMdOn" class="${ui.textMarkdown ? "on" : ""}" aria-pressed="${ui.textMarkdown}" title="${tr("formattedMarkdownView")}">Markdown</button>
              <button type="button" id="btnTextMdRaw" class="${!ui.textMarkdown ? "on" : ""}" aria-pressed="${!ui.textMarkdown}" title="${tr("rawText")}">Raw</button>
            </span>
            ${notifyAgentBtnHtml({ mode: active.targetType === "reel" ? "reels" : "texts", targetId: active.targetId, sourceThreadId: active.sourceThreadId, callbackUrl: active.callbackUrl, lastNotifiedAt: active.lastNotifiedAt, compact: true })}
          </div>
          <h1>${esc(active.title)}</h1>
          ${active.subtitle ? `<div class="muted doc-sub">${esc(active.subtitle)}</div>` : ""}
          ${active.compliance?.ok === false ? `<div class="alert">${active.compliance.violations.map((v) => esc(v.message)).join("<br>")}</div>` : ""}
        </div>
        <div class="doc-body-wrap">
          <div id="textDocBody" class="doc-body ${ui.freeSelectMode ? "" : "block-mode"} ${ui.textMarkdown ? "md-mode" : "raw-mode"}">${renderBlockDocumentHtml(active.body, { markdown: ui.textMarkdown })}</div>
          <div id="textDocVa" class="va-layer" data-va-ui="true"></div>
          <div id="textDocNoteMap" class="doc-notemap" aria-label="${tr("notesMapOfTheDocument")}"></div>
        </div>
      </article>` : `<div class="empty">
        <h3>${rawAll.length ? tr("noTextsMatchThisFilter") : tr("noTextsYet")}</h3>
        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center">
          ${bCounts.out > 0 && ui.bucketFilter.texts === "active" ? `<button class="btn" id="btnShowOutTexts" type="button">${tr("viewExcluded", { value: bCounts.out })}</button>` : ""}
          ${rawAll.length ? `<button class="btn" id="btnResetTextFilter" type="button">${tr("showActiveQueue", { value: bCounts.active })}</button>` : ""}
          <button id="btnOpenNewTextEmpty" class="btn primary" type="button">${tr("pasteTextOrArticle", { icon: ic("plus") })}</button>
          <button class="btn" id="btnOpenHistoryTexts" type="button">${tr("viewHistoryArchives", { icon: ic("history") })}</button>
        </div>
      </div>`}
    </div>

    ${rawAll.length ? `<div class="dock-stack centered ${all.length > 1 ? "has-dots" : ""}">
      <div class="filmstrip-drawer" id="textStripDrawer" role="region" aria-label="${tr("copyAndScriptsFilmstrip")}">
        <div class="filmstrip-head">
          ${statusRulerHtml(bCounts, ui.bucketFilter.texts, { mode: "texts" })}
          <span style="flex:1"></span>
          <button id="btnOpenNewText" class="filmstrip-pin" type="button">${tr("newWithIcon", { icon: ic("plus") })}</button>
          <button type="button" id="btnPinTextStrip" class="filmstrip-pin ${stripPinned ? "on" : ""}" aria-pressed="${stripPinned}" title="${tr("pinFilmstrip")}">${ic("pin")} ${stripPinned ? tr("pinned") : tr("pin")}</button>
          <button type="button" id="btnCloseTextStrip" class="icon-btn" style="width:22px;height:22px" aria-label="${tr("closeFilmstrip")}" ${stripPinned ? "hidden" : ""}>${ic("x")}</button>
        </div>
        <div class="filmstrip-track" id="textStripTrack" data-strip-sig="${esc(stripSig)}">
          ${docs.map(stripTile).join("")}
          ${docs.length && scripts.length ? `<span class="fs-sep" aria-hidden="true"></span>` : ""}
          ${scripts.map(stripTile).join("")}
        </div>
      </div>
      <nav class="dock" id="textDock" role="toolbar" aria-label="${tr("copyActions")}">
        ${(() => {
          const uq = getUpdatesQueueSnapshot();
          const prevDisabled = uq ? uq.index <= 0 : (!active || activeIdx === 0);
          const nextDisabled = uq ? (uq.index >= uq.total - 1 && uq.unreadRemaining === 0) : (!active || activeIdx >= all.length - 1);
          const navPrevTip = uq ? tr("previousUpdate") : tr("previousText");
          const navNextTip = uq ? tr("nextUpdate") : tr("nextText");
          const counterText = uq ? `${uq.index + 1}/${uq.total}` : (active ? `${activeIdx + 1}/${all.length}` : `0/${bCounts.total}`);
          const dotCls = uq ? "unread" : (active ? bucketOf("texts", active, { proj }) : "todo");
          return `
        <button class="dk icon" type="button" data-text-nav="-1" data-tip="${navPrevTip}" data-kbd="←" aria-label="${navPrevTip}" aria-keyshortcuts="ArrowLeft" ${prevDisabled ? "disabled" : ""}>${ic("left")}</button>
        <button class="count-btn ${stripOpen ? "on" : ""} ${filterBadge ? "has-filter" : ""}" type="button" id="btnTextCounter" aria-expanded="${stripOpen}" aria-keyshortcuts="q" data-tip="${tr("filmstripAndFilters")}" data-kbd="Q"><span class="dot ${dotCls}" aria-hidden="true"></span><span>${counterText}</span>${filterBadge ? `<span class="filter-dot" aria-hidden="true"></span>` : ""}</button>
        ${filterBadge ? `<button type="button" id="chipActiveTextFilter" class="filter-chip" title="${tr("clearFilter")}">${esc(filterBadge)} <span aria-hidden="true">×</span></button>` : ""}
        <button class="dk icon" type="button" data-text-nav="1" data-tip="${navNextTip}" data-kbd="→" aria-label="${navNextTip}" aria-keyshortcuts="ArrowRight" ${nextDisabled ? "disabled" : ""}>${ic("right")}</button>`;
        })()}
        ${active ? (() => {
          const dec = active.group === "reels"
            ? (active.reelStatus === "approved_draft" || active.reelStatus === "ready_for_final" || active.reelStatus === "final" ? "approved" : active.reelStatus === "needs_changes" ? "needs_changes" : active.reelStatus === "discarded" ? "rejected" : "pending")
            : (active.decision || "pending");
          return `
        <span class="dk-sep"></span>
        <button class="dk ok ${dec === "approved" ? "on" : ""}" type="button" id="btnTextApprove" aria-pressed="${dec === "approved"}" aria-keyshortcuts="a" data-tip="${tr("approveText")}" data-kbd="A">${ic("check")}<span class="t">${tr("approve")}</span><kbd>A</kbd></button>
        <button class="dk warn ${dec === "needs_changes" ? "on" : ""}" type="button" id="btnTextAdjust" aria-pressed="${dec === "needs_changes"}" aria-keyshortcuts="c" data-tip="${tr("adjustAndNote")}" data-kbd="C">${ic("pencil")}<span class="t">${tr("adjust")}</span><kbd>C</kbd></button>
        <button class="dk err ${dec === "rejected" ? "on" : ""}" type="button" id="btnTextReject" aria-pressed="${dec === "rejected"}" aria-keyshortcuts="n" data-tip="${tr("rejectTextZUndoes")}" data-kbd="N">${ic("x")}<span class="t">${tr("reject")}</span><kbd>N</kbd></button>
        ${anns.length ? `
        <span class="dk-sep"></span>
        <button type="button" id="btnDockPrevNote" class="dk icon" data-tip="${tr("previousNote")}" data-kbd="⇧D" aria-label="${tr("previousNote")}">${ic("arrowUp")}</button>
        <button type="button" id="btnDockNextNote" class="dk icon" data-tip="${tr("nextNote")}" data-kbd="D" aria-label="${tr("nextNote")}">${ic("arrowDown")}</button>
        ` : ""}
        <span class="dk-sep"></span>
        <button type="button" id="btnVoiceTextDock" class="dk icon" aria-keyshortcuts="g" data-tip="${tr("recordVoiceOnThePassage")}" data-kbd="G" aria-label="${tr("recordVoiceOnTheSelectedSentence")}">${ic("mic")}</button>
        <button type="button" id="btnTextInfo" class="dk ${ui.textPanelOpen ? "on" : ""}" aria-pressed="${ui.textPanelOpen}" aria-keyshortcuts="i" data-tip="${tr("anchoredNotes")}" data-kbd="I" aria-label="${tr("notesInTheText")}">${ic("info")}${openTotal ? `<span class="mono" style="font-size:11px">${openTotal}</span>` : ""}</button>
        `;
        })() : ""}
      </nav>
      ${stripDotsHtml("texts", all, activeIdx, (it) => bucketOf("texts", it, { proj }), { getLabel: (it) => it.title || it.key })}
    </div>` : ""}

    ${active ? `<aside class="drawer" id="textDrawer" aria-label="${tr("notesInTheText")}">
      <div class="drawer-head">
        <span class="lbl" style="margin:0">${trCount("notesOpen", { count: openTotal })}</span>
        <span style="flex:1"></span>
        ${anns.length ? `<button class="icon-btn" type="button" id="btnDrawerPrevNote" title="${tr("previousNoteShiftD")}" aria-label="${tr("previousNote")}">↑</button><button class="icon-btn" type="button" id="btnDrawerNextNote" title="${tr("nextNoteD")}" aria-label="${tr("nextNote")}">↓</button>` : ""}
        <button class="icon-btn" type="button" id="btnCloseTextDrawer" title="${tr("closeNotesIOrEsc")}" aria-label="${tr("closeNotes")}">${ic("x")}</button>
      </div>
      <div class="drawer-body">
        ${roundContextCardHtml({ targetType: active.targetType, targetId: active.targetId, item: active })}
        ${openAnns.length
          ? `<div style="display:flex;flex-direction:column;gap:8px">${annotationsHtml(openAnns, false, proj.id)}</div>`
          : (!openRecs.length && !hasPendingRec ? `<div class="muted" style="line-height:1.6">${(resolvedAnns.length || resolvedRecs.length) ? tr("allNotesResolved") : `${tr("noAnchoredNotesYet")}<br><br>${tr("tapASentenceOr")} <strong>¶</strong> ${tr("forTheWholeParagraphTo")} <strong>Reframe</strong>${tr("recordVoiceOrAddAnAutoSaved")}`}</div>` : "")}
        ${(openRecs.length || hasPendingRec) ? `<div style="display:flex;flex-direction:column;gap:8px"><span class="lbl">${tr("recordings", { value: openRecs.length + (hasPendingRec && !openRecs.length ? 1 : 0) })}</span>${recordingsHtml(openRecs, proj.id, { targetType: active.targetType, targetId: active.targetId })}</div>` : ""}
        ${(resolvedAnns.length || resolvedRecs.length) ? `<details class="resolved-group"><summary>${tr("resolved", { value: resolvedAnns.length + resolvedRecs.length })}</summary><div style="display:flex;flex-direction:column;gap:8px">${annotationsHtml(resolvedAnns, false, proj.id)}${recordingsHtml(resolvedRecs, proj.id)}</div></details>` : ""}
      </div>
    </aside>` : ""}
  </section>`;
}

export function bindTexts(proj, openCommandPalette) {
  const main = document.getElementById("main");
  const openModal = () => {
    hydrateModalDrafts("newTextModal");
    document.getElementById("newTextModal").classList.add("open");
    document.getElementById("ntName").focus();
  };
  const toggleTextStrip = (e) => { e?.stopPropagation?.(); toggleModeStrip("texts"); };
  document.getElementById("btnTextCounter")?.addEventListener("click", toggleTextStrip);
  document.getElementById("textTitleBtn")?.addEventListener("click", toggleTextStrip);
  document.getElementById("chipActiveTextFilter")?.addEventListener("click", (e) => { e.stopPropagation(); setBucketFilter("texts", "active"); });
  document.getElementById("btnShowOutTexts")?.addEventListener("click", () => setBucketFilter("texts", "out"));
  document.getElementById("btnResetTextFilter")?.addEventListener("click", () => setBucketFilter("texts", "active"));
  document.getElementById("btnOpenHistoryTexts")?.addEventListener("click", () => openHistoryModal({ tab: "archived" }));

  const { all, rawAll } = filteredTextItems(proj);
  const active = all.find((x) => x.key === ui.textKey) || all[0] || null;

  bindFilmstripInteractions("texts", {
    drawerId: "textStripDrawer",
    trackId: "textStripTrack",
    pinBtnId: "btnPinTextStrip",
    closeBtnId: "btnCloseTextStrip",
    onHoverHtml: (tile) => {
      const it = rawAll.find((x) => x.key === tile.dataset.tkey);
      if (!it) return "";
      const bkt = bucketOf("texts", it, { proj });
      const n = (proj.annotations || []).filter((a) => a.targetType === it.targetType && a.targetId === it.targetId && a.quote && a.status === "open").length;
      const excerpt = String(it.body || it.subtitle || "").replace(/\s+/g, " ").trim().slice(0, 120);
      return `<div class="fhc-meta">
        <div class="fhc-sub"><span class="dot ${bkt}"></span><span>${esc(it.kindLabel)}</span>${n ? `<span style="color:var(--st-warn)">${tr("noteCount", { first: n, second: n > 1 ? "s" : "" })}</span>` : ""}${it.unread ? `<span style="color:var(--st-unread)">${tr("rNew", { value: it.round || 1 })}</span>` : ""}</div>
        <div class="fhc-title">${esc(it.title)}</div>
        ${excerpt ? `<div class="fhc-desc">${esc(excerpt)}</div>` : ""}
      </div>`;
    },
  });

  bindStripDots("texts", (nextIdx) => {
    const list = filteredTextItems(proj).all;
    const target = list[nextIdx];
    if (!target || target.key === ui.textKey) return;
    exitUpdatesQueue({ silent: true });
    hideFsHoverCard();
    flushActiveVaTextNoteAutoSave();
    ui.pinnedInFilter.texts = null;
    ui.textKey = target.key;
    ui.textNoteCursor = -1;
    renderAll();
  });

  bindToolRailTrigger();
  document.getElementById("btnTextRailCmd")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setToolsOpen(false);
    openCommandPalette("commands");
  });
  if (active && !safeGet("ls_hint_texts_v1", "")) {
    safeSet("ls_hint_texts_v1", "1");
    toast(tr("tapASentence2Paragraph"));
  }

  document.getElementById("btnTextApprove")?.addEventListener("click", () => decideText("approved").catch((e) => toast(e.message)));
  document.getElementById("btnTextAdjust")?.addEventListener("click", () => decideText("needs_changes", { openDrawer: true }).catch((e) => toast(e.message)));
  document.getElementById("btnTextReject")?.addEventListener("click", () => decideText("rejected").catch((e) => toast(e.message)));
  document.getElementById("selTextStyle")?.addEventListener("change", (e) => setTextStyle(e.target.value).catch((err) => toast(err.message)));
  document.getElementById("btnTextInfo")?.addEventListener("click", () => setTextDrawer(!ui.textPanelOpen));
  document.getElementById("btnOpenTextNotesChip")?.addEventListener("click", () => setTextDrawer(true));
  document.getElementById("btnCloseTextDrawer")?.addEventListener("click", () => setTextDrawer(false));
  document.getElementById("btnPrevTextNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(-1));
  document.getElementById("btnNextTextNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(1));
  document.getElementById("btnDockPrevNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(-1));
  document.getElementById("btnDockNextNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(1));
  document.getElementById("btnDrawerPrevNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(-1));
  document.getElementById("btnDrawerNextNote")?.addEventListener("click", () => runtime.activeVaActionBridge?.jumpNote?.(1));
  document.getElementById("btnToolReframe")?.addEventListener("click", () => {
    setToolsOpen(false);
    runtime.activeVaActionBridge?.reframe?.();
  });
  document.getElementById("btnVoiceTextDock")?.addEventListener("click", () => {
    runtime.activeVaActionBridge?.startVoice?.();
  });

  main.querySelectorAll("[data-text-nav]").forEach((b) => {
    b.onclick = () => gotoTextDoc(Number(b.dataset.textNav));
  });
  main.querySelectorAll("[data-tkey]").forEach((b) => {
    b.onclick = () => {
      const same = b.dataset.tkey === ui.textKey;
      hideFsHoverCard();
      if (!ui.stripPinned.texts) ui.stripOpen.texts = false;
      ui.stripPeek.texts = false;
      clearStripPeekTimer("texts");
      if (same) { syncStripClasses("texts"); return; }
      exitUpdatesQueue({ silent: true });
      flushActiveVaTextNoteAutoSave();
      ui.pinnedInFilter.texts = null;
      ui.textKey = b.dataset.tkey;
      ui.textNoteCursor = -1;
      renderAll();
    };
  });
  document.getElementById("btnOpenNewText")?.addEventListener("click", openModal);
  document.getElementById("btnOpenNewTextDock")?.addEventListener("click", () => { setToolsOpen(false); openModal(); });
  document.getElementById("btnOpenNewTextEmpty")?.addEventListener("click", openModal);
  document.getElementById("btnTextMdOn")?.addEventListener("click", () => {
    if (ui.textMarkdown) return;
    ui.textMarkdown = true;
    safeSet("ls_text_md", "1");
    renderAll();
  });
  document.getElementById("btnTextMdRaw")?.addEventListener("click", () => {
    if (!ui.textMarkdown) return;
    ui.textMarkdown = false;
    safeSet("ls_text_md", "0");
    renderAll();
  });
  document.getElementById("btnModeBlocks")?.addEventListener("click", () => {
    setToolsOpen(false);
    if (!ui.freeSelectMode) return;
    ui.freeSelectMode = false;
    safeSet("ls_free_select", "0");
    renderAll();
  });
  document.getElementById("btnModeFree")?.addEventListener("click", () => {
    setToolsOpen(false);
    if (ui.freeSelectMode) return;
    ui.freeSelectMode = true;
    safeSet("ls_free_select", "1");
    renderAll();
  });
  document.getElementById("btnDelText")?.addEventListener("click", async () => {
    setToolsOpen(false);
    if (!active?.deletable) return;
    const savedDoc = active.docRef || {
      id: active.targetId,
      title: active.title,
      subtitle: active.subtitle,
      kind: active.kind || "copy",
      body: active.body,
      sourceRef: active.sourceRef || "",
      sourceThreadId: active.sourceThreadId || "",
      callbackUrl: active.callbackUrl || "",
      lifecycleState: active.lifecycleState || "open",
      contextDigest: active.contextDigest || "",
      lastNotifiedAt: active.lastNotifiedAt || null,
    };
    const res = await req(projPath(proj, `/texts/${encodeURIComponent(active.targetId)}`), { method: "DELETE" });
    const undoEntry = pushUndo({
      mode: "texts",
      undo: async () => {
        const { id, title, subtitle, kind, body, sourceRef, sourceThreadId, callbackUrl, lifecycleState, contextDigest, lastNotifiedAt } = savedDoc;
        const restored = await send(projPath(proj, "/texts"), "POST", {
          id, title, subtitle, kind, body, sourceRef, sourceThreadId, callbackUrl, lifecycleState, contextDigest, lastNotifiedAt,
        });
        ui.textKey = `text:${savedDoc.id}`;
        toast(tr("undoneTextRestored"));
        await applyResultState(restored);
      },
    });
    ui.pinnedInFilter.texts = null;
    ui.textKey = "";
    showUndoBar(undoEntry, () => tr("textRemoved", { value: active.title.slice(0, 32) }));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  });

  const ensureTextNeedsChangesForVoice = async () => {
    if (!active) return;
    const isReelScript = active.group === "reels";
    const cur = isReelScript ? (active.reelStatus || "draft") : (active.decision || "pending");
    if (isReelScript ? cur !== "draft" : cur !== "pending") return;
    const targetRef = isReelScript ? active.reelRef : active.docRef;
    if (!targetRef?.contentHash || !targetRef?.round) return;
    const field = isReelScript ? "status" : "decision";
    const url = projPath(proj, `/${isReelScript ? "reels" : "texts"}/${encodeURIComponent(targetRef.id)}`);
    let res = null;
    try {
      res = await send(url, "PATCH", {
        [field]: "needs_changes",
        expectedRound: targetRef.round,
        expectedHash: targetRef.contentHash,
        expectedDecision: cur,
      });
    } catch {
      // Never force-refresh or interrupt an active voice recording on 409/network conflict.
      return;
    }
    if (!res) return;
    const change = decisionChange(proj, targetRef, field, "needs_changes");
    if (isReelScript) {
      pushReelStatusUndo("texts", change, cur);
    } else {
      pushUndo({
        mode: "texts",
        undo: async () => {
          const undone = await change.undo();
          if (!undone) return false;
          toast(tr("undoMessage", { value: TEXT_DECISION_LABEL[cur] || cur }));
          await applyResultState(undone);
        },
      });
    }
    if (res?.state) applyState(res.state, { force: false });
    const adjBtn = document.getElementById("btnTextAdjust");
    if (adjBtn) {
      adjBtn.classList.add("on");
      adjBtn.setAttribute("aria-pressed", "true");
    }
    syncDecisionFrameEl(document.getElementById("textDocSheet"), "needs_changes", { tabId: "textDecisionTab" });
  };

  const bodyEl = document.getElementById("textDocBody");
  const vaEl = document.getElementById("textDocVa");
  if (active && bodyEl && vaEl) {
    const anns = (proj.annotations || []).filter((a) => a.targetType === active.targetType && a.targetId === active.targetId && a.quote);
    attachTextVoiceAnnotations({
      rootEl: bodyEl,
      layerEl: vaEl,
      proj,
      targetType: active.targetType,
      targetId: active.targetId,
      rawBody: active.body || "",
      annotations: anns,
      sourceMeta: { sourceThreadId: active.sourceThreadId || "", callbackUrl: active.callbackUrl || "" },
      onStartVoice: () => { ensureTextNeedsChangesForVoice(); },
    });
  }
}

registerRecContextProvider("texts", (proj) => {
  const { all } = filteredTextItems(proj);
  const active = all.find((x) => x.key === ui.textKey) || all[0] || null;
  if (!active) return null;
  const stageEl = document.getElementById("textStageRoot");
  const sheetEl = stageEl?.querySelector(".doc-sheet") || null;
  const scrollEl = stageEl?.querySelector(".tstage") || null;
  return {
    projectId: proj.id,
    mode: "texts",
    targetType: active.targetType,
    targetId: active.targetId,
    itemId: active.targetId,
    bundleId: "",
    title: active.title || active.targetId,
    variant: active.kind || "copy",
    lens: ui.freeSelectMode ? "free" : "blocks",
    zoom: 1,
    pan: { x: 0, y: Math.round(scrollEl?.scrollTop || 0) },
    assetType: "text_doc",
    assetPath: active.sourceRef || active.title || active.targetId,
    stageEl,
    mediaEl: sheetEl || scrollEl,
    mediaRect: () => {
      const s = scrollEl?.getBoundingClientRect();
      const d = sheetEl?.getBoundingClientRect();
      if (s && d) {
        return {
          left: Math.max(s.left, d.left),
          top: Math.max(s.top, d.top),
          right: Math.min(s.right, d.right),
          bottom: Math.min(s.bottom, d.bottom),
          width: Math.max(1, Math.min(s.right, d.right) - Math.max(s.left, d.left)),
          height: Math.max(1, Math.min(s.bottom, d.bottom) - Math.max(s.top, d.top)),
        };
      }
      return d || s || null;
    },
    getClickLabel: (_nx, _ny, targetEl) => {
      const sel = String(window.getSelection?.()?.toString?.() || "").trim();
      const raw = sel || String(targetEl?.closest?.(".doc-sent, .doc-block")?.innerText || targetEl?.innerText || "").replace(/\s+/g, " ").trim();
      return raw ? `“${raw.slice(0, 56)}${raw.length > 56 ? "…" : ""}”` : "";
    },
  };
});
