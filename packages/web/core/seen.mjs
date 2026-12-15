import { applyState, refreshState } from "./runtime.mjs";
import { textItemsForProject } from "../modules/texts/model.mjs";
import { t as tr } from "./i18n.mjs";
/* ───────── Unread / Round Badges, Drawer Context & Auto-Mark-Seen (1.5s dwell) ───────── */
import { designModel } from "../modules/design/model.mjs";
import { currentProject, projPath, send, toast, ui } from "./context.mjs";

export const AUTO_SEEN_DWELL_MS = 1500;

let autoSeenTimer = null;

let autoSeenTargetKey = "";

let lastDwellKey = "";

const manuallyUnreadKeys = new Set();

const seenInFlightKeys = new Set();

const seenSeqByKey = new Map();

function makeSeenKey(projId, targetType, bundleId, targetId) {
  return `${projId || ""}::${targetType || ""}::${bundleId || ""}::${targetId || ""}`;
}

export function cancelAutoMarkSeen({ clearDwell = false } = {}) {
  if (autoSeenTimer) {
    clearTimeout(autoSeenTimer);
    autoSeenTimer = null;
  }
  autoSeenTargetKey = "";
  if (clearDwell && lastDwellKey) {
    manuallyUnreadKeys.delete(lastDwellKey);
    lastDwellKey = "";
  }
}

function resolveActiveVisibleSeenTarget() {
  const proj = currentProject();
  if (!proj) return null;
  if (ui.mode === "design") {
    const m = designModel(proj);
    if (!m?.bundle || !m?.item || m.item.isTechnicalPolish) return null;
    return {
      proj,
      mode: "design",
      targetType: "bundle_item",
      targetId: m.item.id,
      bundleId: m.bundle.id,
      item: m.item,
      key: makeSeenKey(proj.id, "bundle_item", m.bundle.id, m.item.id),
    };
  }
  if (ui.mode === "reels") {
    const active = (proj.reels || []).find((r) => r.id === ui.reelId);
    if (!active) return null;
    return {
      proj,
      mode: "reels",
      targetType: "reel",
      targetId: active.id,
      bundleId: "",
      item: active,
      key: makeSeenKey(proj.id, "reel", "", active.id),
    };
  }
  if (ui.mode === "texts") {
    const { all } = textItemsForProject(proj);
    const active = all.find((x) => x.key === ui.textKey);
    if (!active) return null;
    return {
      proj,
      mode: "texts",
      targetType: active.targetType,
      targetId: active.targetId,
      bundleId: "",
      item: active,
      key: makeSeenKey(proj.id, active.targetType, "", active.targetId),
    };
  }
  return null;
}

export async function setItemSeenState({ proj, mode, targetType, targetId, bundleId = "", unread = false, isAuto = false } = {}) {
  if (!proj || !targetType || !targetId) return false;
  const key = makeSeenKey(proj.id, targetType, bundleId, targetId);
  if (autoSeenTargetKey === key) cancelAutoMarkSeen();
  const nextUnread = Boolean(unread);
  if (nextUnread) manuallyUnreadKeys.add(key);
  else manuallyUnreadKeys.delete(key);

  // Pin item BEFORE network call so auto/manual mark-read inside `Atualizados` filter never yanks the screen
  if (!nextUnread && mode && ui.bucketFilter[mode] === "unread") {
    if (mode === "design" && bundleId) {
      ui.pinnedInFilter.design = { projId: proj.id, bundleId, itemId: targetId };
    } else if (mode === "reels") {
      ui.pinnedInFilter.reels = { projId: proj.id, reelId: targetId };
    } else if (mode === "texts") {
      ui.pinnedInFilter.texts = { projId: proj.id, key: targetType === "reel" ? `reel:${targetId}` : `text:${targetId}` };
    }
  }

  const seq = (seenSeqByKey.get(key) || 0) + 1;
  seenSeqByKey.set(key, seq);
  seenInFlightKeys.add(key);
  try {
    const body = { targetType, targetId, unread: nextUnread };
    if (targetType === "bundle_item") body.bundleId = bundleId;
    const res = await send(projPath(proj, "/seen"), "POST", body);
    if (seenSeqByKey.get(key) !== seq) return false;
    if (isAuto && manuallyUnreadKeys.has(key)) return false;
    if (!isAuto) {
      toast(nextUnread ? tr("markedAsUnread") : tr("markedAsRead"));
    }
    if (res?.state) {
      applyState(res.state, { force: !isAuto });
    } else if (!isAuto) {
      await refreshState();
    }
    return true;
  } catch (err) {
    if (!isAuto) toast(err.message || tr("couldNotUpdateReadStatus"));
    return false;
  } finally {
    seenInFlightKeys.delete(key);
  }
}

export function syncAutoMarkSeen() {
  const target = resolveActiveVisibleSeenTarget();
  const nextKey = target?.key || "";
  if (nextKey !== lastDwellKey) {
    if (lastDwellKey) manuallyUnreadKeys.delete(lastDwellKey);
    cancelAutoMarkSeen();
    lastDwellKey = nextKey;
  }
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    cancelAutoMarkSeen();
    return;
  }
  if (!target || !target.item?.unread) {
    cancelAutoMarkSeen();
    return;
  }
  if (manuallyUnreadKeys.has(target.key) || seenInFlightKeys.has(target.key)) {
    cancelAutoMarkSeen();
    return;
  }
  if (autoSeenTimer && autoSeenTargetKey === target.key) {
    return;
  }
  cancelAutoMarkSeen();
  autoSeenTargetKey = target.key;
  autoSeenTimer = setTimeout(() => {
    autoSeenTimer = null;
    autoSeenTargetKey = "";
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const cur = resolveActiveVisibleSeenTarget();
    if (!cur || cur.key !== target.key || !cur.item?.unread) return;
    if (manuallyUnreadKeys.has(cur.key) || seenInFlightKeys.has(cur.key)) return;
    setItemSeenState({
      proj: cur.proj,
      mode: cur.mode,
      targetType: cur.targetType,
      targetId: cur.targetId,
      bundleId: cur.bundleId,
      unread: false,
      isAuto: true,
    });
  }, AUTO_SEEN_DWELL_MS);
}

export async function toggleUnreadFromButton(btn) {
  const proj = currentProject();
  if (!proj || !btn) return;
  const targetType = btn.dataset.seenType || "";
  const targetId = btn.dataset.seenId || "";
  const bundleId = btn.dataset.seenBundle || "";
  const nextUnread = btn.dataset.seenNextUnread === "true";
  if (!targetType || !targetId) return;
  btn.disabled = true;
  try {
    await setItemSeenState({
      proj,
      mode: ui.mode,
      targetType,
      targetId,
      bundleId,
      unread: nextUnread,
      isAuto: false,
    });
  } finally {
    if (document.contains(btn)) btn.disabled = false;
  }
}
