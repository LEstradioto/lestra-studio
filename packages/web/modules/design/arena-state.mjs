import { currentProject, ui } from "../../core/context.mjs";
import { t as tr } from "../../core/i18n.mjs";

export function itemScopeKey(proj, bundle, item) {
  return `${proj?.id || ui.projectId || ""}::${bundle?.id || ui.bundleId || ""}::${item?.id || ""}`;
}

export const arenaOptimisticByKey = new Map();

export const arenaHideElimByKey = new Map();

export const arenaExplicitLensByKey = new Set();

let arenaAutoLensPrev = null;

export function clearArenaAutoLens() {
  arenaAutoLensPrev = null;
}

export function itemArenaState(bundle, item, proj = currentProject()) {
  if (!item || item.isTechnicalPolish || (item.variants?.length || 0) < 2) return null;
  const scopeKey = itemScopeKey(proj, bundle, item);
  const opt = arenaOptimisticByKey.get(scopeKey) || null;
  const raw = item.arena && typeof item.arena === "object" ? item.arena : null;
  const validIds = new Set(item.variants.map((v) => v.id));

  const rawElim = opt?.eliminated !== undefined ? opt.eliminated : raw?.eliminated;
  const eliminated = new Set(
    Array.isArray(rawElim) ? rawElim.filter((id) => typeof id === "string" && validIds.has(id)) : []
  );

  const rawFav = opt?.favorite !== undefined ? opt.favorite : raw?.favorite;
  const favorite = typeof rawFav === "string" && validIds.has(rawFav) ? rawFav : null;

  const rawBlind = opt?.blind !== undefined ? opt.blind : raw?.blind;
  const blind = typeof rawBlind === "boolean" ? rawBlind : bundle?.kind === "arena";

  const rawNone = opt?.noneChosen !== undefined ? opt.noneChosen : raw?.noneChosen;
  const noneChosen = Boolean(rawNone);

  return { eliminated, favorite, blind, noneChosen };
}

export function variantDisplayLabel(item, variant, idx, blind) {
  if (!variant) return "";
  const resolvedIdx = Number.isInteger(idx) && idx >= 0
    ? idx
    : Math.max(0, (item?.variants || []).findIndex((v) => v.id === variant.id));
  if (blind) return tr("proposal", { value: resolvedIdx + 1 });
  return variant.label && variant.label !== variant.id ? `${variant.id} · ${variant.label}` : variant.id;
}

export function isBlindVlmHidden(bundle, item, proj = currentProject()) {
  const arena = itemArenaState(bundle, item, proj);
  if (!arena?.blind) return false;
  return !item?.decision || item.decision === "pending";
}

export function applyArenaDefaultLens(proj, bundle, item) {
  if (!bundle || !item || item.isTechnicalPolish) return;
  const isArenaMulti = bundle.kind === "arena" && (item.variants?.length || 0) >= 2;
  if (!isArenaMulti) {
    if (arenaAutoLensPrev) {
      ui.lens = arenaAutoLensPrev.lens;
      ui.mosaicMode = arenaAutoLensPrev.mosaicMode;
      arenaAutoLensPrev = null;
    }
    return;
  }
  const scopeKey = itemScopeKey(proj, bundle, item);
  if (arenaExplicitLensByKey.has(scopeKey)) return;
  if (!arenaAutoLensPrev) {
    arenaAutoLensPrev = { lens: ui.lens, mosaicMode: ui.mosaicMode };
  }
  ui.lens = "mosaic";
  ui.mosaicMode = "grid";
}
