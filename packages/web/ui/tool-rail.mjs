import { t as tr } from "../core/i18n.mjs";
import { esc, ui } from "../core/context.mjs";
import { ic } from "./icons.mjs";

/**
 * Single-DOM Contextual Tool Rail:
 * - Desktop (>=900px & min-height 641px): vertical 44px floating glass rail on the left.
 * - Tablet/Mobile (<900px or max-height 640px): #btnToolsTrigger at top-right opens #toolRail as a popover.
 * Zero duplicated DOM IDs: every control keeps its canonical ID & aria-keyshortcuts.
 */
export function setToolsOpen(open) {
  ui.toolsOpen = Boolean(open);
  const rail = document.getElementById("toolRail");
  const trigger = document.getElementById("btnToolsTrigger");
  if (rail) rail.classList.toggle("open", ui.toolsOpen);
  if (trigger) {
    trigger.classList.toggle("on", ui.toolsOpen);
    trigger.setAttribute("aria-expanded", String(ui.toolsOpen));
  }
}

export function bindToolRailTrigger() {
  const trigger = document.getElementById("btnToolsTrigger");
  if (!trigger) return;
  trigger.onclick = (e) => {
    e.stopPropagation();
    setToolsOpen(!ui.toolsOpen);
  };
}

function renderItemHtml(item) {
  if (!item) return "";
  if (item.html) return item.html;
  if (item.sep) return `<span class="tr-sep" aria-hidden="true"></span>`;
  const cls = [
    "tr-btn",
    item.className || "",
    item.active ? "on" : "",
    item.danger ? "danger" : "",
  ].filter(Boolean).join(" ");
  const tip = item.tip || item.label || "";
  const kbd = item.kbd || "";
  const titleAttr = item.title || (kbd ? `${tip} (${kbd})` : tip);
  const ariaLabel = item.ariaLabel || item.label || tip;
  const pressedAttr = item.pressed !== undefined ? ` aria-pressed="${Boolean(item.pressed)}"` : "";
  const idAttr = item.id ? ` id="${esc(item.id)}"` : "";
  const disAttr = item.disabled ? " disabled" : "";
  const extraAttrs = item.attrs ? ` ${item.attrs}` : "";
  const iconHtml = item.textIcon
    ? `<span class="tr-txt-ic">${esc(item.textIcon)}</span>`
    : item.icon
      ? ic(item.icon)
      : "";

  return `<button type="button"${idAttr} class="${cls}"${pressedAttr}${disAttr}${extraAttrs} aria-label="${esc(ariaLabel)}" data-tip="${esc(tip)}"${kbd ? ` data-kbd="${esc(kbd)}"` : ""}>
    <span class="tr-ic">${iconHtml}${item.accentDot ? `<span class="tr-dot" aria-hidden="true"></span>` : ""}</span>
    <span class="tr-lbl">${esc(item.label || "")}</span>
    ${item.badgeHtml ? `<span class="tr-val">${item.badgeHtml}</span>` : ""}
    ${kbd ? `<kbd class="tr-kbd">${esc(kbd)}</kbd>` : ""}
  </button>`;
}

export function canUseDisplayMedia() {
  return typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getDisplayMedia);
}

export function resolveRecDefaultScope() {
  const canScreen = canUseDisplayMedia();
  const cfgScope = ui.state?.recordingSettings?.recordingDefaultScope;
  const raw = cfgScope || ui.rec?.scope || "stage";
  if (raw === "screen" && canScreen) return "screen";
  return "stage";
}

export function renderRecRailItem() {
  const isRec = Boolean(ui.rec?.active);
  const canScreen = canUseDisplayMedia();
  const scope = resolveRecDefaultScope();
  const lbl = isRec ? tr("stopRecording") : tr("recordReview");
  return {
    isRecItem: true,
    html: `<div class="tr-rec-wrap ${isRec ? "is-rec" : ""}">
      <button type="button" id="btnRec" class="tr-btn tr-rec-btn ${isRec ? "on" : ""}" aria-pressed="${isRec}" aria-keyshortcuts="Shift+R" aria-label="${esc(lbl)}" data-tip="${esc(lbl)}" data-kbd="⇧R">
        <span class="tr-ic">${isRec ? '<span class="va-rec-dot" aria-hidden="true"></span>' : ic("rec")}</span>
        <span class="tr-lbl">${esc(lbl)}</span>
        <kbd class="tr-kbd">⇧R</kbd>
        ${!isRec && canScreen ? '<span class="tr-rec-notch" aria-hidden="true"></span>' : ""}
      </button>
      ${!isRec ? `<div class="tr-rec-scope" role="group" aria-label="${tr("recordingScope")}">
        <div class="seg">
          <button type="button" data-rec-scope="stage" class="${scope === "stage" ? "on" : ""}" title="${tr("recordTheStageNoSystemDialog")}">${tr("stageWithIcon", { value: scope === "stage" ? '<span class="rec-scope-dot" aria-hidden="true"></span>' : "" })}</button>
          ${canScreen ? `<button type="button" data-rec-scope="screen" class="${scope === "screen" ? "on" : ""}" title="${tr("recordTheWholeScreenOrAWindow")}">${tr("screenWithIcon", { value: scope === "screen" ? '<span class="rec-scope-dot" aria-hidden="true"></span>' : "" })}</button>` : ""}
        </div>
      </div>` : ""}
    </div>`,
  };
}

export function renderToolRail({
  label = tr("tools"),
  triggerLabel = tr("tools"),
  badgeDot = false,
  extraClass = "",
  lensesHtml = "",
  lensStripHtml = "",
  items = [],
  includeRecQuick = false,
} = {}) {
  const hasContent = Boolean(lensesHtml || lensStripHtml || items.some(Boolean));
  if (!hasContent) return "";

  const hasRecItem = includeRecQuick || items.some((it) => it && (it.isRecItem || it.id === "btnRec"));
  const isRec = Boolean(ui.rec?.active);
  const recQuickHtml = hasRecItem
    ? `<button type="button" id="btnRecQuick" class="rec-quick-btn ${isRec ? "on" : ""}" aria-pressed="${isRec}" aria-label="${isRec ? tr("stopRecording") : tr("recordReview")}" title="${isRec ? tr("stopRecordingR") : tr("recordReviewR")}">
        ${isRec ? '<span class="va-rec-dot" aria-hidden="true"></span>' : ic("rec")}
      </button>`
    : "";

  const openCls = ui.toolsOpen ? "open" : "";
  return `
    ${recQuickHtml}
    <button type="button" id="btnToolsTrigger" class="tools-trigger ${ui.toolsOpen ? "on" : ""}" aria-haspopup="true" aria-expanded="${ui.toolsOpen}" aria-controls="toolRail" aria-label="${esc(triggerLabel)}" title="${esc(triggerLabel)}">
      ${ic("tools")}${badgeDot ? `<span class="tr-badge-dot" aria-hidden="true"></span>` : ""}
    </button>
    <div class="tool-rail ${openCls} ${extraClass}" id="toolRail" role="toolbar" aria-label="${esc(label)}">
      ${lensesHtml ? `<div class="tr-lenses">${lensesHtml}</div>` : ""}
      ${lensStripHtml ? `<div class="tr-strip-slot">${lensStripHtml}</div>` : ""}
      ${lensesHtml && items.some(Boolean) ? `<span class="tr-sep tr-sep-lens" aria-hidden="true"></span>` : ""}
      <div class="tr-items">${items.map(renderItemHtml).join("")}</div>
    </div>`;
}
