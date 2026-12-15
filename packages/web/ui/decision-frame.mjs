import { STATUS_LABEL, esc } from "../core/context.mjs";

const DECISION_TONE = {
  approved: "ok",
  approved_draft: "ok",
  ready_for_final: "ok",
  final: "ok",
  needs_changes: "warn",
  rejected: "bad",
  discarded: "bad",
};

export function decisionFrameMeta(status) {
  const raw = String(status || "").trim();
  const tone = DECISION_TONE[raw] || "";
  if (!tone) return null;
  return { tone, status: raw, label: STATUS_LABEL[raw] || raw };
}

export function decisionTabHtml(status, { id = "" } = {}) {
  const meta = decisionFrameMeta(status);
  if (!meta) return "";
  return `<div class="stage-dec-tab is-${meta.tone}"${id ? ` id="${esc(id)}"` : ""} data-decision-tone="${meta.tone}" aria-hidden="true"><span class="sdt-dot"></span><span class="sdt-lbl">${esc(meta.label)}</span></div>`;
}

export function syncDecisionFrameEl(containerEl, status, { tabId = "" } = {}) {
  if (!containerEl) return;
  const meta = decisionFrameMeta(status);
  const existingTab = tabId
    ? document.getElementById(tabId)
    : containerEl.querySelector(":scope > .stage-dec-tab");
  if (!meta) {
    delete containerEl.dataset.decisionState;
    if (existingTab) existingTab.remove();
    return;
  }
  containerEl.dataset.decisionState = meta.tone;
  const nextHtml = decisionTabHtml(status, { id: tabId });
  if (existingTab) {
    if (existingTab.outerHTML !== nextHtml) {
      const tmp = document.createElement("div");
      tmp.innerHTML = nextHtml;
      if (tmp.firstElementChild) existingTab.replaceWith(tmp.firstElementChild);
    }
  } else {
    containerEl.insertAdjacentHTML("afterbegin", nextHtml);
  }
}
