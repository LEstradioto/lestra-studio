import { announce, toast, ui } from "./context.mjs";
import { getLang, t as tr } from "./i18n.mjs";

const MODE_ORDER = { design: 0, reels: 1, texts: 2 };

let queueNavigator = null;

/** Register the shell deep-link navigator once to avoid circular imports. */
export function bindUpdatesQueueNavigator(fn) {
  queueNavigator = typeof fn === "function" ? fn : null;
}

function parseTs(raw) {
  if (!raw || typeof raw !== "string") return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function designItemEntry(proj, bundle, item) {
  const updatedAt = item.agentUpdatedAt || item.updatedAt || bundle.decisionUpdatedAt || bundle.createdAt || "";
  return {
    key: `design::${proj.id}::${bundle.id}::${item.id}`,
    projectId: proj.id,
    projectName: proj.name || proj.id,
    accent: proj.brand?.palette?.primary || "#c66b3d",
    hasBrandLogo: Boolean(proj.hasBrandLogo),
    mode: "design",
    targetType: "bundle_item",
    bundleId: bundle.id,
    bundleTitle: bundle.title || bundle.id,
    targetId: item.id,
    title: item.title || item.id,
    subtitle: bundle.title || bundle.id,
    round: item.round || 1,
    agentNote: String(item.agentNote || "").trim(),
    updatedAt,
    updatedMs: parseTs(updatedAt),
    decision: item.decision || "pending",
    staleDecision: item.staleDecision || null,
    stillUnread: Boolean(item.unread),
    deepLink: {
      hasAny: true,
      project: proj.id,
      mode: "design",
      review: bundle.id,
      item: item.id,
      reel: "",
      text: "",
      filter: "",
      drawer: null,
    },
  };
}

function reelEntry(proj, reel) {
  const updatedAt = reel.agentUpdatedAt || reel.updatedAt || reel.createdAt || "";
  return {
    key: `reels::${proj.id}::${reel.id}`,
    projectId: proj.id,
    projectName: proj.name || proj.id,
    accent: proj.brand?.palette?.primary || "#c66b3d",
    hasBrandLogo: Boolean(proj.hasBrandLogo),
    mode: "reels",
    targetType: "reel",
    bundleId: "",
    bundleTitle: "",
    targetId: reel.id,
    reelId: reel.id,
    title: reel.title || reel.id,
    subtitle: reel.tag || "",
    round: reel.round || 1,
    agentNote: String(reel.agentNote || "").trim(),
    updatedAt,
    updatedMs: parseTs(updatedAt),
    decision: reel.status || "draft",
    staleDecision: reel.staleDecision || null,
    stillUnread: Boolean(reel.unread),
    deepLink: {
      hasAny: true,
      project: proj.id,
      mode: "reels",
      review: "",
      item: "",
      reel: reel.id,
      text: "",
      filter: "",
      drawer: null,
    },
  };
}

function textEntry(proj, doc) {
  const updatedAt = doc.agentUpdatedAt || doc.updatedAt || doc.createdAt || "";
  const textKey = `text:${doc.id}`;
  return {
    key: `texts::${proj.id}::${textKey}`,
    projectId: proj.id,
    projectName: proj.name || proj.id,
    accent: proj.brand?.palette?.primary || "#c66b3d",
    hasBrandLogo: Boolean(proj.hasBrandLogo),
    mode: "texts",
    targetType: "text_doc",
    bundleId: "",
    bundleTitle: "",
    targetId: doc.id,
    textKey,
    title: doc.title || doc.id,
    subtitle: doc.subtitle || doc.kind || "",
    round: doc.round || 1,
    agentNote: String(doc.agentNote || "").trim(),
    updatedAt,
    updatedMs: parseTs(updatedAt),
    decision: doc.decision || "pending",
    staleDecision: doc.staleDecision || null,
    stillUnread: Boolean(doc.unread),
    deepLink: {
      hasAny: true,
      project: proj.id,
      mode: "texts",
      review: "",
      item: "",
      reel: "",
      text: textKey,
      filter: "",
      drawer: null,
    },
  };
}

function indexAllLiveItems(state) {
  const byKey = new Map();
  for (const proj of state?.projects || []) {
    for (const bundle of proj.bundles || []) {
      if (["resolved", "archived"].includes(bundle.lifecycle?.state)) continue;
      for (const item of bundle.items || []) {
        if (!item?.id || item.isTechnicalPolish) continue;
        const entry = designItemEntry(proj, bundle, item);
        byKey.set(entry.key, entry);
      }
    }
    for (const reel of proj.reels || []) {
      if (!reel?.id) continue;
      const entry = reelEntry(proj, reel);
      byKey.set(entry.key, entry);
    }
    for (const doc of proj.texts || []) {
      if (!doc?.id || ["resolved", "archived"].includes(doc.lifecycleState)) continue;
      const entry = textEntry(proj, doc);
      byKey.set(entry.key, entry);
    }
  }
  return byKey;
}

/** Return every unread ("azulzinho") review item across all projects, newest agent update first. */
export function collectUnreadUpdates(state = ui.state) {
  const items = [];
  for (const entry of indexAllLiveItems(state).values()) {
    if (entry.stillUnread) items.push(entry);
  }
  const lang = getLang();
  items.sort((a, b) => (
    (b.updatedMs - a.updatedMs)
    || a.projectName.localeCompare(b.projectName, lang)
    || ((MODE_ORDER[a.mode] ?? 9) - (MODE_ORDER[b.mode] ?? 9))
    || a.title.localeCompare(b.title, lang)
    || a.key.localeCompare(b.key)
  ));
  return items;
}

export function totalUnreadCount(state = ui.state) {
  return collectUnreadUpdates(state).length;
}

export function isUpdatesQueueActive() {
  return Boolean(ui.updatesQueue?.active && Array.isArray(ui.updatesQueue.items) && ui.updatesQueue.items.length > 0);
}

/**
 * Reconcile the active session queue with the latest server state:
 * - Keep previously queued items that still exist (even after 1.5s auto-read) so Back (<-) works.
 * - Drop deleted/archived items while preserving the current cursor.
 * - Append newly arrived unread updates at the end so the current screen never jumps.
 */
export function reconcileUpdatesQueue(state = ui.state) {
  const q = ui.updatesQueue;
  if (!q?.active || !Array.isArray(q.items)) return null;
  const liveByKey = indexAllLiveItems(state);
  const nextItems = [];
  const seenKeys = new Set();
  let nextIdx = q.index;

  for (let i = 0; i < q.items.length; i++) {
    const prev = q.items[i];
    const fresh = liveByKey.get(prev.key);
    if (!fresh) {
      if (i < q.index) nextIdx -= 1;
      continue;
    }
    seenKeys.add(fresh.key);
    nextItems.push(fresh);
  }

  for (const unreadItem of collectUnreadUpdates(state)) {
    if (!seenKeys.has(unreadItem.key)) {
      seenKeys.add(unreadItem.key);
      nextItems.push(unreadItem);
    }
  }

  if (!nextItems.length) {
    ui.updatesQueue = null;
    return null;
  }

  q.items = nextItems;
  q.index = Math.max(0, Math.min(nextItems.length - 1, nextIdx));
  return getUpdatesQueueSnapshot();
}

export function getUpdatesQueueSnapshot() {
  if (!isUpdatesQueueActive()) return null;
  const q = ui.updatesQueue;
  const idx = Math.max(0, Math.min(q.items.length - 1, q.index));
  q.index = idx;
  const unreadRemaining = q.items.reduce((sum, it) => sum + (it.stillUnread ? 1 : 0), 0);
  return {
    active: true,
    index: idx,
    total: q.items.length,
    unreadRemaining,
    current: q.items[idx],
    items: q.items,
  };
}

function openQueueCursor(idx) {
  const q = ui.updatesQueue;
  if (!q?.active || !q.items[idx] || !queueNavigator) return false;
  q.index = idx;
  const entry = q.items[idx];
  const ok = queueNavigator(entry.deepLink);
  if (ok) {
    announce(tr("updatesQueuePosition", {
      index: idx + 1,
      total: q.items.length,
      project: entry.projectName,
    }), { immediate: true });
  }
  return Boolean(ok);
}

export function startUpdatesQueue(startKey = "") {
  const items = collectUnreadUpdates(ui.state);
  if (!items.length) {
    toast(tr("noUpdatesToReview"));
    return false;
  }
  const foundIdx = startKey ? items.findIndex((it) => it.key === startKey) : 0;
  const startIdx = foundIdx >= 0 ? foundIdx : 0;
  ui.updatesQueue = { active: true, items, index: startIdx };
  return openQueueCursor(startIdx);
}

export function stepUpdatesQueue(delta = 1) {
  reconcileUpdatesQueue(ui.state);
  const snap = getUpdatesQueueSnapshot();
  if (!snap) return false;
  const dir = delta >= 0 ? 1 : -1;
  const nextIdx = snap.index + dir;
  if (nextIdx < 0) return false;
  if (nextIdx >= snap.total) {
    const remainingIdx = snap.items.findIndex((it, i) => i !== snap.index && it.stillUnread);
    if (remainingIdx >= 0) {
      toast(tr("jumpedToRemainingUpdate"));
      return openQueueCursor(remainingIdx);
    }
    toast(tr("allUpdatesReviewed"));
    announce(tr("allUpdatesReviewed"), { immediate: true });
    return false;
  }
  return openQueueCursor(nextIdx);
}

export function gotoUpdatesQueueEdge(edge = "first") {
  reconcileUpdatesQueue(ui.state);
  const snap = getUpdatesQueueSnapshot();
  if (!snap) return false;
  const targetIdx = edge === "last" ? snap.total - 1 : 0;
  if (targetIdx === snap.index) return false;
  return openQueueCursor(targetIdx);
}

export function exitUpdatesQueue({ silent = false } = {}) {
  if (!ui.updatesQueue) return false;
  ui.updatesQueue = null;
  if (!silent) {
    toast(tr("exitedUpdatesQueue"));
    announce(tr("exitedUpdatesQueue"), { immediate: true });
  }
  return true;
}

export function formatRelativeTime(iso) {
  const ms = parseTs(iso);
  if (!ms) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return tr("justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr("minutesAgoShort", { value: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return tr("hoursAgoShort", { value: diffHr });
  const diffDays = Math.floor(diffHr / 24);
  return tr("daysAgoShort", { value: diffDays });
}
