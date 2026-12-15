import { clearDraft, getDraft, safeSet, syncDraftBadges, ui } from "../core/context.mjs";
import { ic } from "../ui/icons.mjs";

export function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  document.querySelector('meta[name="theme-color"]').content = theme === "dark" ? "#0b0b0d" : "#f6f5f2";
  document.getElementById("btnTheme").innerHTML = ic(theme === "dark" ? "sun" : "moon");
}

export function applyDecisionFrame(enabled) {
  const on = Boolean(enabled);
  ui.decisionFrame = on;
  document.documentElement.dataset.decisionFrame = on ? "on" : "off";
  safeSet("ls_decision_frame", on ? "1" : "0");
}

export function hydrateModalDrafts(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.querySelectorAll("[data-draft-key]").forEach((el) => {
    const key = el.dataset.draftKey;
    const saved = getDraft(key);
    if (saved !== undefined) el.value = saved;
  });
  syncDraftBadges();
}

export function clearModalDrafts(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.querySelectorAll("[data-draft-key]").forEach((el) => {
    const key = el.dataset.draftKey;
    clearDraft(key);
    if (el.tagName === "SELECT") el.selectedIndex = 0;
    else el.value = "";
  });
}
