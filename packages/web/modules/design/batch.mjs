import { bucketOf, hasComparison, normalizeBucketFilter } from "../../core/buckets.mjs";
import { announce, currentProject, esc, projPath, send, toast, ui } from "../../core/context.mjs";
import { getLang, t as tr, tCount as trCount } from "../../core/i18n.mjs";
import { applyResultState, refreshState } from "../../core/runtime.mjs";
import { pushUndo } from "../../core/undo.mjs";
import { triggerStripPeek } from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { copyTextWithFeedback } from "../../ui/markdown.mjs";
import { flushActiveDesignAutoSave } from "./decisions.mjs";
import { verifiedGroupForItem } from "./group.mjs";
import { allQueueItems, designModel, itemEvalData } from "./model.mjs";
import { resetItemState } from "./stage.mjs";
// Contextual batch bar: new baselines, low-noise diffs and failed captures, with the agent's assessment.

const BATCH_FILTERS = new Set(["active", "all", "todo", "new_baseline", "unread"]);
const VERDICTS = new Set(["approve", "review", "caution"]);
let busy = false;

const evalOf = (item, proj, bundle) => itemEvalData(item, proj, bundle).evalMeta || {};

/** Why the engine rejected a capture, e.g. "blank_page". */
function captureReason(item) {
  const status = String(item.eval?.captureStatus || "").trim();
  return status && status !== "stable" ? status : String(item.baselineState);
}

function newBaselineRationale(items, evals) {
  const clean = evals.filter((ev) => Number(ev.httpStatus) === 200 && !ev.pageErrorsCount && !ev.consoleErrorsCount).length;
  if (clean === items.length) return trCount("batchNewClean", { count: items.length });
  if (evals.some((ev) => ev.httpStatus)) return tr("batchNewUnverified", { value: items.length - clean, total: items.length });
  return trCount("batchNewPlain", { count: items.length });
}

function smartPassRationale(evals) {
  const reasons = [...new Set(evals.map((ev) => ev.smartPassReason).filter((r) => typeof r === "string" && r))];
  if (reasons.length === 1 && getLang().startsWith("en")) return reasons[0];
  const largest = Math.max(0, ...evals.map((ev) => Number(ev.rawDiffPct ?? ev.diffPct) || 0));
  return tr("batchSmartLargest", { value: largest.toLocaleString(getLang(), { maximumFractionDigits: 2 }) });
}

/**
 * What the reviewer can settle in one click from here, or null.
 * @returns {{ kind, items, label, rationale, verdict, source, assessmentId } | { kind: "errors", items, rationale } | null}
 */
export function batchPlan({ bundle, item, proj, filter = ui.bucketFilter.design, surface = ui.filter.surface }) {
  if (!bundle || !item || item.isTechnicalPolish) return null;
  const scoped = allQueueItems(bundle).filter((it) => !it.isTechnicalPolish && (surface === "all" || it.surface === surface));
  const bucket = (it) => bucketOf("design", it, { proj, bundle });
  const here = bucket(item);
  const view = normalizeBucketFilter(filter);

  if (view === "error" || here === "error") {
    const items = scoped.filter((it) => bucket(it) === "error");
    const byReason = new Map();
    for (const it of items) byReason.set(captureReason(it), (byReason.get(captureReason(it)) || 0) + 1);
    const rationale = [...byReason].sort((a, b) => b[1] - a[1]).map(([reason, n]) => `${n} ${reason}`).join(" · ");
    return items.length ? { kind: "errors", items, rationale } : null;
  }
  if (!BATCH_FILTERS.has(view)) return null;

  // Every batched decision is bound to a hash, and multi-variant items need a person to pick the variant.
  const open = scoped.filter((it) => it.pairHash && (it.variants?.length || 0) < 2 && ["todo", "new_baseline"].includes(bucket(it)));
  const pools = {
    new_baselines: open.filter((it) => bucket(it) === "new_baseline"),
    smart_pass: open.filter((it) => bucket(it) === "todo" && hasComparison(it)),
    custom: open,
  };
  const recs = (bundle.agentAssessment?.recommendations || []).filter((r) => VERDICTS.has(r?.verdict));
  const normalizeRecKind = (raw) => {
    const k = String(raw || "").trim().toLowerCase();
    if (k === "new_baseline" || k === "new_baselines") return "new_baselines";
    if (k === "smart_pass") return "smart_pass";
    return "custom";
  };
  const resolveRec = (rec) => {
    const kind = normalizeRecKind(rec.kind);
    const ids = rec.itemIds?.length ? new Set(rec.itemIds) : null;
    const pool = pools[kind] || pools.custom;
    const items = pool.filter((it) => (ids
      ? ids.has(it.id)
      : kind === "new_baselines" || (kind === "smart_pass" && evalOf(it, proj, bundle).smartPass === true)));
    if (!items.length) return null;
    const source = rec.source || bundle.agentAssessment.source || "agent";
    const evals = items.map((it) => evalOf(it, proj, bundle));
    const rationale = source === "engine"
      ? (kind === "new_baselines" ? newBaselineRationale(items, evals) : kind === "smart_pass" ? smartPassRationale(evals) : rec.rationale)
      : rec.rationale;
    return { kind, items, label: rec.label, rationale, verdict: rec.verdict, source, assessmentId: rec.id };
  };

  // Prefer an agent/engine recommendation that explicitly targets the screen the reviewer is looking at.
  const matchingRecs = recs.map(resolveRec).filter(Boolean);
  const directRec = matchingRecs.find((plan) => plan.items.some((it) => it.id === item.id));
  if (directRec) return directRec;

  const preferredOrder = here === "new_baseline" ? ["new_baselines", "custom"] : ["smart_pass", "new_baselines", "custom"];
  for (const kind of preferredOrder) {
    const rec = matchingRecs.find((plan) => plan.kind === kind);
    if (rec) return rec;
    const items = kind === "new_baselines" && here === "new_baseline"
      ? pools.new_baselines
      : kind === "smart_pass"
        ? pools.smart_pass.filter((it) => evalOf(it, proj, bundle).smartPass === true)
        : [];
    if (!items.length) continue;
    const evals = items.map((it) => evalOf(it, proj, bundle));
    const rationale = kind === "smart_pass" ? smartPassRationale(evals) : newBaselineRationale(items, evals);
    return { kind, items, label: "", rationale, verdict: null, source: kind === "smart_pass" ? "engine" : "studio", assessmentId: null };
  }
  return null;
}

function planText(plan) {
  const count = plan.items.length;
  if (plan.kind === "errors") return { title: trCount("batchErrorsTitle", { count }), action: tr("copyErrorRoutes") };
  if (plan.kind === "new_baselines") return { title: trCount("batchNewTitle", { count }), action: trCount("approveNewBaselines", { count }) };
  if (plan.kind === "smart_pass") return { title: trCount("batchSmartTitle", { count }), action: trCount("approveSubtle", { count }) };
  return { title: `${plan.label} · ${count}`, action: trCount("approveRecommended", { count }) };
}

function verdictHtml({ verdict, source }) {
  const sourceLabel = { agent: tr("sourceAgent"), engine: tr("sourceEngine"), studio: "Studio" }[source] || source;
  const verdictLabel = verdict ? { approve: tr("verdictApprove"), review: tr("verdictReview"), caution: tr("verdictCaution") }[verdict] : "";
  return `<span class="batch-verdict ${verdict || ""}">${esc([sourceLabel, verdictLabel].filter(Boolean).join(" · "))}</span>`;
}

export function batchBarHtml(m, proj) {
  // A verified group for this screen is the more specific offer.
  if (!m.item || verifiedGroupForItem(m.bundle, m.item)) return "";
  const plan = batchPlan({ ...m, proj });
  if (!plan) return "";
  const { title, action } = planText(plan);
  const errors = plan.kind === "errors";
  const key = [plan.kind, plan.assessmentId, getLang(), busy, plan.items.map((it) => `${it.id}:${it.pairHash}`).join()].join("|");
  return `<div class="group-bar batch-bar" id="batchActionBar" data-batch-kind="${plan.kind}" data-render-key="${esc(key)}" role="region" aria-label="${tr("batchActions")}">
    ${errors ? `<span class="dot error" aria-hidden="true"></span>` : verdictHtml(plan)}
    <span class="batch-copy"><span class="batch-title">${esc(title)}</span><span class="batch-why" title="${esc(plan.rationale)}">${esc(plan.rationale)}</span></span>
    <button type="button" id="btnBatchAction" class="grp-act ${errors ? "neutral" : plan.verdict && plan.verdict !== "approve" ? "warn" : "ok"}" ${busy ? "disabled" : ""}>${ic(errors ? "copy" : "check")}<span>${esc(action)}</span></button>
  </div>`;
}

export function syncBatchBar(m, proj) {
  const bar = document.getElementById("batchActionBar");
  const tmp = document.createElement("div");
  tmp.innerHTML = batchBarHtml(m, proj);
  const next = tmp.firstElementChild;
  if (bar && next && bar.dataset.renderKey === next.dataset.renderKey) return;
  bar?.remove();
  if (!next) return;
  document.getElementById("designDock")?.before(next);
  bindBatchBar();
}

function refreshBar() {
  const proj = currentProject();
  if (proj && ui.mode === "design") syncBatchBar(designModel(proj), proj);
}

/** Stay on the same item when it is still queued, otherwise open the first one left to decide. */
function keepPlace(itemId) {
  const proj = currentProject();
  const m = proj && designModel(proj);
  if (!m?.items?.length) return;
  const open = (it) => ["todo", "new_baseline", "warn"].includes(bucketOf("design", it, { proj, bundle: m.bundle }));
  let idx = m.items.findIndex((it) => it.id === itemId && open(it));
  if (idx < 0) idx = m.items.findIndex(open);
  if (idx < 0) idx = m.items.findIndex((it) => it.id === itemId);
  ui.designIdx = Math.max(0, idx);
}

async function postBatch(proj, bundleId, body, conflictText) {
  try {
    return await send(projPath(proj, `/bundles/${encodeURIComponent(bundleId)}/batch-decision`), "POST", body);
  } catch (err) {
    if (err?.status !== 409 && err?.code !== "INVALID_CAPTURE") throw err;
    toast(conflictText);
    announce(conflictText, { immediate: true });
    await refreshState(null, { force: true });
    return null;
  }
}

async function approveBatch(plan, proj, bundle, itemId) {
  if (busy) return;
  busy = true;
  refreshBar();
  try {
    await flushActiveDesignAutoSave();
    const meta = { batchKind: plan.kind, assessmentId: plan.assessmentId, agentVerdict: plan.verdict };
    const res = await postBatch(proj, bundle.id, {
      status: "approved",
      itemIds: plan.items.map((it) => it.id),
      expectedHashes: Object.fromEntries(plan.items.map((it) => [it.id, it.pairHash])),
      expectedUpdatedAt: Object.fromEntries(plan.items.map((it) => [it.id, it.updatedAt ?? null])),
      ...meta,
    }, tr("batchStale"));
    if (!res) return;

    const count = res.updatedIds.length;
    pushUndo({
      mode: "design",
      undo: async () => {
        const undone = await postBatch(proj, bundle.id, {
          restoreEntries: res.previousStates,
          appliedAt: res.appliedAt,
          ...meta,
        }, tr("groupUndoConflict"));
        if (!undone) return false;
        await applyResultState(undone, { beforeRender: () => keepPlace(itemId) });
        const msg = trCount("batchUndone", { count });
        toast(msg);
        announce(msg, { immediate: true });
      },
    });
    busy = false;
    ui.pinnedInFilter.design = null;
    resetItemState();
    await applyResultState(res, { beforeRender: () => keepPlace(itemId) });
    const msg = trCount("batchApproved", { count });
    toast(msg);
    announce(msg, { immediate: true });
    triggerStripPeek("design");
  } finally {
    busy = false;
    refreshBar();
  }
}

export function bindBatchBar() {
  const btn = document.getElementById("btnBatchAction");
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    const proj = currentProject();
    const m = proj && designModel(proj);
    const plan = m && batchPlan({ ...m, proj });
    if (!plan) return;
    if (plan.kind === "errors") {
      const lines = plan.items.map((it) => {
        const route = typeof it.path === "string" && it.path.trim() ? it.path.trim() : typeof it.url === "string" && it.url.trim() ? it.url.trim() : "";
        const title = it.title || it.id;
        return route && route !== title
          ? `${route}\t${title}\t${it.id}\t${captureReason(it)}`
          : `${title}\t${it.id}\t${captureReason(it)}`;
      });
      copyTextWithFeedback(lines.join("\n"), btn, trCount("errorRoutesCopied", { count: lines.length }));
      return;
    }
    approveBatch(plan, proj, m.bundle, m.item.id).catch((err) => toast(err.message));
  };
}
