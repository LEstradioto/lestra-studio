import {
  arenaExplicitLensByKey, arenaHideElimByKey, arenaOptimisticByKey, clearArenaAutoLens, itemArenaState,
  variantDisplayLabel, itemScopeKey,
} from "./arena-state.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Multi-variant Arena: optimistic per-item arena state, default lens, and blind/favorite/eliminate toggles.
import { announce, currentProject, projPath, runtime, send, toast, ui } from "../../core/context.mjs";
import { activeViewedVariant, designModel } from "./model.mjs";
import { syncInspectorFromModel } from "./stage.mjs";

const arenaSaveSeq = new Map();

const arenaInFlightByKey = new Map();

const arenaQueuedByKey = new Map();

export function markArenaExplicitLens(proj = currentProject(), bundle = null, item = null) {
  clearArenaAutoLens();
  if (!proj) return;
  const m = (!bundle || !item) ? designModel(proj) : { bundle, item };
  if (!m.bundle || !m.item || m.item.isTechnicalPolish) return;
  if (m.bundle.kind === "arena" && (m.item.variants?.length || 0) >= 2) {
    arenaExplicitLensByKey.add(itemScopeKey(proj, m.bundle, m.item));
  }
}

async function persistArenaPatch(proj, bundle, item, patch) {
  if (!proj || !bundle || !item || item.isTechnicalPolish || (item.variants?.length || 0) < 2) return;
  const scopeKey = itemScopeKey(proj, bundle, item);
  const cur = itemArenaState(bundle, item, proj);
  if (!cur) return;
  const nextOpt = {
    eliminated: patch.eliminated !== undefined ? [...patch.eliminated] : [...cur.eliminated],
    favorite: patch.favorite !== undefined ? patch.favorite : cur.favorite,
    blind: patch.blind !== undefined ? Boolean(patch.blind) : cur.blind,
    noneChosen: patch.noneChosen !== undefined ? Boolean(patch.noneChosen) : cur.noneChosen,
  };
  const seq = (arenaSaveSeq.get(scopeKey) || 0) + 1;
  arenaSaveSeq.set(scopeKey, seq);
  arenaOptimisticByKey.set(scopeKey, nextOpt);
  syncInspectorFromModel({ resetCamera: false });

  // Coalesce rapid triage clicks and serialize POSTs per item so out-of-order network latency never overwrites the latest choice.
  arenaQueuedByKey.set(scopeKey, { proj, bundle, item, fullArena: { ...nextOpt }, seq });
  if (arenaInFlightByKey.has(scopeKey)) return;

  const runner = (async () => {
    try {
      while (arenaQueuedByKey.has(scopeKey)) {
        const job = arenaQueuedByKey.get(scopeKey);
        arenaQueuedByKey.delete(scopeKey);
        try {
          // Triage-only saves omit `status` so stale decisions are never re-affirmed.
          const res = await send(projPath(job.proj, `/bundles/${encodeURIComponent(job.bundle.id)}/decision`), "POST", {
            itemId: job.item.id,
            arena: job.fullArena,
          });
          if (!arenaQueuedByKey.has(scopeKey) && arenaSaveSeq.get(scopeKey) === job.seq && res?.state) {
            const nextProj = (res.state.projects || []).find((p) => p.id === job.proj.id);
            const nextBundle = nextProj?.bundles?.find((b) => b.id === job.bundle.id);
            const nextItem = nextBundle?.items?.find((i) => i.id === job.item.id);
            if (nextItem?.arena && typeof nextItem.arena === "object") {
              arenaOptimisticByKey.delete(scopeKey);
            }
            ui.state = res.state;
            runtime.lastAppliedRevision = res.state.revision || "";
            if (ui.pendingState && ui.pendingState.revision === res.state.revision) {
              ui.pendingState = null;
            }
            syncInspectorFromModel({ resetCamera: false });
          }
        } catch (err) {
          if (!arenaQueuedByKey.has(scopeKey) && arenaSaveSeq.get(scopeKey) === job.seq) {
            arenaOptimisticByKey.delete(scopeKey);
            syncInspectorFromModel({ resetCamera: false });
          }
          toast(err?.message || tr("couldNotSaveTriage"));
        }
      }
    } finally {
      arenaInFlightByKey.delete(scopeKey);
    }
  })();
  arenaInFlightByKey.set(scopeKey, runner);
  await runner;
}

export function toggleArenaBlind() {
  if (ui.mode !== "design") return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item) return;
  const arena = itemArenaState(m.bundle, m.item, proj);
  if (!arena) return;
  const nextBlind = !arena.blind;
  persistArenaPatch(proj, m.bundle, m.item, { blind: nextBlind });
  announce(nextBlind ? tr("blindModeOn") : tr("blindModeOffAuthorsRevealed"), { immediate: true });
}

export function toggleArenaHideEliminated() {
  if (ui.mode !== "design") return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item) return;
  const arena = itemArenaState(m.bundle, m.item, proj);
  if (!arena || arena.eliminated.size === 0) return;
  const scopeKey = itemScopeKey(proj, m.bundle, m.item);
  const next = !arenaHideElimByKey.get(scopeKey);
  arenaHideElimByKey.set(scopeKey, next);
  if (next) {
    const vs = m.item.variants || [];
    const curViewed = activeViewedVariant(m.item, proj, m.bundle);
    if (curViewed && curViewed !== "before" && arena.eliminated.has(curViewed)) {
      const live = (arena.favorite && !arena.eliminated.has(arena.favorite) ? arena.favorite : null)
        || vs.find((v) => !arena.eliminated.has(v.id))?.id
        || null;
      if (live) ui.viewedVariantByItem[scopeKey] = live;
    }
  }
  syncInspectorFromModel({ resetCamera: false });
  announce(next ? tr("eliminatedProposalsHiddenInGrid") : tr("showingEliminatedProposalsInGrid"), { immediate: true });
}

export function toggleArenaFavorite(variantId) {
  if (ui.mode !== "design" || !variantId) return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item) return;
  const arena = itemArenaState(m.bundle, m.item, proj);
  if (!arena) return;
  const vs = m.item.variants || [];
  const idx = vs.findIndex((v) => v.id === variantId);
  if (idx < 0) return;
  const scopeKey = itemScopeKey(proj, m.bundle, m.item);
  const nextFav = arena.favorite === variantId ? null : variantId;
  const patch = { favorite: nextFav };
  if (nextFav) {
    // Selecting the starred favorite as the active proposal ensures pressing A approves what the user just starred.
    ui.viewedVariantByItem[scopeKey] = nextFav;
    if (arena.eliminated.has(variantId)) {
      const nextElim = [...arena.eliminated].filter((id) => id !== variantId);
      patch.eliminated = nextElim;
      if (nextElim.length === 0) arenaHideElimByKey.delete(scopeKey);
    }
  }
  persistArenaPatch(proj, m.bundle, m.item, patch);
  const lbl = variantDisplayLabel(m.item, vs[idx], idx, arena.blind);
  announce(nextFav ? tr("addedToFavorites", { lbl }) : tr("removedFromFavorites", { lbl }));
}

export function toggleArenaEliminate(variantId) {
  if (ui.mode !== "design" || !variantId) return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item) return;
  const arena = itemArenaState(m.bundle, m.item, proj);
  if (!arena) return;
  const vs = m.item.variants || [];
  const idx = vs.findIndex((v) => v.id === variantId);
  if (idx < 0) return;
  const scopeKey = itemScopeKey(proj, m.bundle, m.item);
  const wasElim = arena.eliminated.has(variantId);
  const nextElimSet = new Set(arena.eliminated);
  if (wasElim) nextElimSet.delete(variantId);
  else nextElimSet.add(variantId);

  const patch = { eliminated: [...nextElimSet] };
  if (!wasElim && arena.favorite === variantId) {
    patch.favorite = null;
  }
  if (nextElimSet.size === 0) {
    arenaHideElimByKey.delete(scopeKey);
  }
  if (!wasElim && activeViewedVariant(m.item, proj, m.bundle) === variantId) {
    for (let step = 1; step < vs.length; step++) {
      const cand = vs[(idx + step) % vs.length];
      if (cand && !nextElimSet.has(cand.id)) {
        ui.viewedVariantByItem[scopeKey] = cand.id;
        break;
      }
    }
  }
  persistArenaPatch(proj, m.bundle, m.item, patch);
  const lbl = variantDisplayLabel(m.item, vs[idx], idx, arena.blind);
  announce(wasElim ? tr("restored", { lbl }) : tr("eliminated", { lbl }));
}
