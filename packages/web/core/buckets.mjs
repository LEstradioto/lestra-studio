import { currentProject } from "./context.mjs";

export function normalizeBucketFilter(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "pending" || v === "draft") return "todo";
  if (v === "needs_changes") return "warn";
  if (v === "approved" || v === "approved_draft" || v === "ready_for_final" || v === "final") return "done";
  if (v === "rejected" || v === "discarded") return "out";
  if (v === "unread" || v === "atualizados" || v === "new") return "unread";
  if (v === "unchanged" || v === "iguais") return "unchanged";
  if (v === "errors" || v === "erros") return "error";
  if (v === "new_baselines" || v === "novas") return "new_baseline";
  if (["active", "all", "todo", "warn", "done", "out", "alerts", "unread", "unchanged", "error", "new_baseline"].includes(v)) return v;
  return "active";
}

export const isRegression = (bundle) => bundle?.kind === "regression";

export function isInvalidCapture(item) {
  const bs = String(item?.baselineState || "").trim().toLowerCase();
  return bs === "capture_error" || bs === "missing";
}

/** Something to compare against: the approved baseline or the previous round. */
export const hasComparison = (item) => Boolean(item?.beforeImage || item?.previousRoundImage);

export function isItemUnread(kind, item) {
  if (!item || item.isTechnicalPolish) return false;
  if (kind === "texts") return Boolean(item.unread || item.docRef?.unread || item.reelRef?.unread);
  return Boolean(item.unread);
}

export function bucketOf(kind, item, ctx = {}) {
  if (!item) return "todo";
  if (kind === "design") {
    if (item.isTechnicalPolish) return item.technicalPolishApproved ? "done" : "todo";
    if (isRegression(ctx.bundle) && isInvalidCapture(item)) return "error";
    const d = item.decision || "pending";
    if (d === "approved") return "done";
    if (d === "needs_changes") return "warn";
    if (d === "rejected") return "out";
    if (item.unchanged) return "unchanged";
    if (isRegression(ctx.bundle) && item.baselineState === "new" && !hasComparison(item)) return "new_baseline";
    return "todo";
  }
  if (kind === "reels") {
    const s = item.status || "draft";
    if (s === "approved_draft" || s === "ready_for_final" || s === "final") return "done";
    if (s === "needs_changes") return "warn";
    if (s === "discarded") return "out";
    return "todo";
  }
  if (kind === "texts") {
    if (item.group === "reels") {
      return bucketOf("reels", item.reelRef || { status: item.reelStatus || "draft" }, ctx);
    }
    const dec = item.decision || item.docRef?.decision || "pending";
    if (dec === "rejected") return "out";
    const proj = ctx.proj || currentProject();
    const openAnns = (proj?.annotations || []).filter(
      (a) => a.targetType === item.targetType && a.targetId === item.targetId && a.quote && a.status === "open"
    ).length;
    if (openAnns > 0 || dec === "needs_changes") return "warn";
    const lc = item.lifecycleState || item.lifecycle?.state;
    if (dec === "approved" || lc === "resolved" || lc === "archived") return "done";
    return "todo";
  }
  return "todo";
}

/**
 * Buckets shown by the default queue. Regression runs never mix single captures or failed ones with real
 * diffs; a first run has only new captures, so it shows those instead of an empty screen.
 */
export function activeBuckets(counts, bundle) {
  const comparing = ["todo", "warn", "done"];
  if (!isRegression(bundle) || counts.todo + counts.warn > 0 || !counts.new_baseline) return comparing;
  return ["new_baseline"];
}

export function filterByBucket(kind, items, filter, ctx = {}) {
  const f = normalizeBucketFilter(filter);
  if (f === "all") return items;
  if (f === "active") {
    const buckets = items.map((it) => bucketOf(kind, it, ctx));
    const counts = { todo: 0, warn: 0, new_baseline: 0 };
    for (const b of buckets) counts[b] = (counts[b] || 0) + 1;
    const shown = activeBuckets(counts, ctx.bundle);
    const keepComparableOnly = isRegression(ctx.bundle) &&
      shown.includes("todo") &&
      items.some((it, i) => shown.includes(buckets[i]) && hasComparison(it));
    return items.filter((it, i) => shown.includes(buckets[i]) && (!keepComparableOnly || hasComparison(it)));
  }
  if (f === "unread") return items.filter((it) => isItemUnread(kind, it));
  if (f === "alerts") return items.filter((it) => !it.isTechnicalPolish && ctx.hasAlerts?.(it, ctx.proj, ctx.bundle));
  return items.filter((it) => bucketOf(kind, it, ctx) === f);
}
