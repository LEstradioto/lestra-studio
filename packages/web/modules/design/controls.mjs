import { toggleInstantNoAnim, ui } from "../../core/context.mjs";
import { saveSessionState } from "../../core/deep-link.mjs";
import { renderAll } from "../../core/runtime.mjs";
import { notifyRecContextChange } from "../../ui/recorder/telemetry.mjs";

export function getInspector() {
  return document.getElementById("designInspector");
}

export function setInteractiveFullscreen(open, { skipRender = false } = {}) {
  const next = Boolean(open);
  ui.interactiveFullscreen = next;
  if (next) {
    // Try native OS fullscreen on Mac/desktop; iPad Safari falls back cleanly to fixed edge-to-edge CSS
    if (!document.fullscreenElement && document.documentElement?.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } else if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
  }
  if (!skipRender) renderAll();
}

export function stopAutoPanic() {
  const insp = getInspector();
  if (insp && typeof insp.stopAutoPanic === "function") {
    insp.stopAutoPanic();
  }
  if (ui.autoPanicActive) {
    ui.autoPanicActive = false;
    document.dispatchEvent(new Event("studio-inspector-sync"));
  }
}

export function setDrawer(open, focusComment = false, { instant = false } = {}) {
  ui.drawerOpen = open;
  const dz = document.getElementById("dz");
  if (instant) toggleInstantNoAnim(dz);
  dz?.classList.toggle("drawer-open", open);
  const infoBtn = document.getElementById("btnInfo");
  if (infoBtn) {
    infoBtn.classList.toggle("on", open);
    infoBtn.setAttribute("aria-pressed", String(open));
  }
  saveSessionState();
  if (ui.rec?.active) requestAnimationFrame(() => notifyRecContextChange());
  if (open && focusComment) {
    requestAnimationFrame(() => document.getElementById("designComment")?.focus({ preventScroll: true }));
  }
}

export let groupMembersOpen = false;

export function setGroupMembersOpen(open) {
  groupMembersOpen = Boolean(open);
  const pop = document.getElementById("groupMembersPop");
  const btn = document.getElementById("btnGroupMembers");
  if (pop) pop.classList.toggle("open", groupMembersOpen);
  if (btn) {
    btn.classList.toggle("on", groupMembersOpen);
    btn.setAttribute("aria-expanded", String(groupMembersOpen));
  }
}
