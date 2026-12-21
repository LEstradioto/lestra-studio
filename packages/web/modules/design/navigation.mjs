import { setInteractiveFullscreen, stopAutoPanic, getInspector } from "./controls.mjs";
import { itemArenaState, itemScopeKey } from "./arena-state.mjs";
import { renderAll } from "../../core/runtime.mjs";
import { resetItemState, toggleAB, syncInspectorFromModel } from "./stage.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Moving through Design: bundles, items, local variants, versions and pinned anchors.
import { announce, currentProject, flushAllVisibleDrafts, sessionStore, toast, ui } from "../../core/context.mjs";
import { saveSessionState } from "../../core/deep-link.mjs";
import { exitUpdatesQueue, gotoUpdatesQueueEdge, isUpdatesQueueActive, stepUpdatesQueue } from "../../core/updates-queue.mjs";
import { triggerStripPeek } from "../../ui/filmstrip.mjs";
import { markArenaExplicitLens } from "./arena.mjs";
import { flushActiveDesignAutoSave } from "./decisions.mjs";
import { resetGroupBundleState } from "./group.mjs";
import {
  PREV_ROUND_SLOT, activeAnchorId, activeViewedVariant, designModel, filteredItems, formatBundleDisplay,
  itemVersionToken, prevRoundLabelFor, sortedBundles,
} from "./model.mjs";

export function selectBundle(bundleId, { announceChange = false, stackIdx, stackTotal } = {}) {
  const proj = currentProject();
  if (!proj || !bundleId) return;
  const target = (proj.bundles || []).find((b) => b.id === bundleId);
  if (!target) return;
  exitUpdatesQueue({ silent: true });
  flushActiveDesignAutoSave();
  flushAllVisibleDrafts();
  saveSessionState();
  ui.bundleId = target.id;
  resetGroupBundleState(`${proj.id}::${target.id}`);
  ui.bucketFilter.design = "active";
  ui.pinnedInFilter.design = null;
  ui.filter = { surface: "all", status: "active", q: "" };
  ui.pkgOpen = false;
  ui.filterOpen = false;
  const savedItemId = sessionStore.itemByBundle[`${proj.id}::${target.id}`];
  const items = filteredItems(target, proj);
  const savedIdx = savedItemId ? items.findIndex((it) => it.id === savedItemId) : -1;
  ui.designIdx = savedIdx >= 0 ? savedIdx : 0;
  resetItemState();
  renderAll();
  if (announceChange) {
    const d = formatBundleDisplay(target, proj);
    const ordered = sortedBundles(proj);
    const totalB = stackTotal ?? ordered.length;
    const idxB = stackIdx !== undefined ? stackIdx : ordered.findIndex((b) => b.id === target.id);
    const msg = totalB > 1 && idxB >= 0
      ? tr("reviewPosition", { first: idxB + 1, totalB, third: d.displayTitle })
      : tr("reviewTitle", { value: d.displayTitle });
    toast(msg);
    announce(msg, { immediate: true });
  }
}

export function stepBundle(delta = 1) {
  const proj = currentProject();
  const ordered = sortedBundles(proj);
  if (ordered.length < 2) return;
  const curIdx = ordered.findIndex((b) => b.id === ui.bundleId);
  const dir = delta >= 0 ? 1 : -1;
  const nextIdx = ((curIdx >= 0 ? curIdx : 0) + dir + ordered.length) % ordered.length;
  const next = ordered[nextIdx];
  if (next) selectBundle(next.id, { announceChange: true, stackIdx: nextIdx, stackTotal: ordered.length });
}

function flashDpad(selector) {
  const el = document.querySelector(selector);
  if (!el) return;
  const cls = el.classList.contains("dk") ? "dpad-lit" : "lit";
  el.classList.add(cls);
  clearTimeout(el._litT);
  el._litT = setTimeout(() => el.classList.remove(cls), 110);
}

export function gotoItem(delta) {
  if (isUpdatesQueueActive()) {
    flushActiveDesignAutoSave();
    flashDpad(delta < 0 ? '#designDock [data-nav="-1"]' : '#designDock [data-nav="1"]');
    stepUpdatesQueue(delta);
    return;
  }
  const proj = currentProject();
  const m = proj && designModel(proj);
  if (!m?.item) return;
  const next = ui.designIdx + delta;
  if (next < 0 || next >= m.items.length) return;
  flushActiveDesignAutoSave();
  flashDpad(delta < 0 ? '#designDock [data-nav="-1"]' : '#designDock [data-nav="1"]');
  const targetId = m.items[next]?.id || null;
  ui.pinnedInFilter.design = null;
  resetItemState();
  const nextList = filteredItems(m.bundle, proj);
  const resolvedIdx = targetId ? nextList.findIndex((x) => x.id === targetId) : -1;
  ui.designIdx = resolvedIdx >= 0 ? resolvedIdx : Math.max(0, Math.min(nextList.length - 1, next));
  renderAll();
  triggerStripPeek("design");
}

export function gotoEdge(edge) {
  if (isUpdatesQueueActive()) {
    flushActiveDesignAutoSave();
    gotoUpdatesQueueEdge(edge);
    return;
  }
  const proj = currentProject();
  const m = proj && designModel(proj);
  if (!m?.items?.length) return;
  const target = edge === "first" ? 0 : m.items.length - 1;
  if (target === ui.designIdx) return;
  flushActiveDesignAutoSave();
  const targetId = m.items[target]?.id || null;
  ui.pinnedInFilter.design = null;
  resetItemState();
  const nextList = filteredItems(m.bundle, proj);
  const resolvedIdx = targetId ? nextList.findIndex((x) => x.id === targetId) : -1;
  ui.designIdx = resolvedIdx >= 0 ? resolvedIdx : (edge === "last" ? Math.max(0, nextList.length - 1) : 0);
  renderAll();
  triggerStripPeek("design");
}

// Local candidate view (does NOT mutate server; A approves the viewed variant)
export function selectLocalVariant(variantId) {
  const proj = currentProject();
  const prevModel = designModel(proj);
  const { bundle, item } = prevModel;
  if (!bundle || !item || item.isTechnicalPolish) return;
  const scopeKey = itemScopeKey(proj, bundle, item);
  ui.viewedVariantByItem[scopeKey] = variantId;

  const arena = itemArenaState(bundle, item, proj);
  const vIdx = (item.variants || []).findIndex((v) => v.id === variantId);
  const announcedVar = variantId === "before"
    ? tr("viewingBefore")
    : (arena?.blind && vIdx >= 0 ? tr("proposal", { value: vIdx + 1 }) : tr("variant", { anchorId: variantId }));

  const nextModel = designModel(proj);
  if (nextModel.item?.id !== item.id) {
    // Switching variant caused current item to enter/leave active filter (e.g. "Com alertas") · re-render stage + drawer + HUD atomically!
    resetItemState();
    renderAll();
    announce(announcedVar);
    return;
  }
  syncInspectorFromModel({ resetCamera: false });
  const iframe = document.getElementById("interactiveFrame");
  if (iframe && nextModel.previewUrl) {
    const nextKey = `${nextModel.previewUrl}|${itemVersionToken(nextModel.item)}`;
    if (iframe.dataset.previewKey !== nextKey || iframe.src !== new URL(nextModel.previewUrl, location.href).href) {
      iframe.dataset.previewKey = nextKey;
      iframe.src = nextModel.previewUrl;
    }
  }
  const wrap = document.getElementById("interactiveWrap");
  if (wrap && !ui.interactiveViewportByItem[scopeKey]) {
    const nextVp = ui.interactiveFullscreen && nextModel.previewViewport !== "mobile" ? "fit" : (nextModel.previewViewport || "fit");
    wrap.setAttribute("data-vp", nextVp);
    document.querySelectorAll("[data-ivp]").forEach((x) => x.classList.toggle("on", x.dataset.ivp === nextVp));
  }
  document.querySelectorAll("#interactiveFsPill [data-fs-var]").forEach((btn) => {
    btn.classList.toggle("on", btn.dataset.fsVar === variantId);
  });
  announce(announcedVar);
}

export function selectLocalVariantByIndex(digit) {
  const proj = currentProject();
  const { item } = designModel(proj);
  if (!item) return;
  if (digit === 0) {
    if (item.beforeImage) selectLocalVariant("before");
    return;
  }
  const vs = item.variants || [];
  if (!vs.length && digit === 1) {
    // Item without explicit variants: digit 1 returns from Before back to default After ("A")
    selectLocalVariant("A");
    return;
  }
  const v = vs[digit - 1];
  if (v) selectLocalVariant(v.id);
}

export function cycleVariantLocal() {
  const proj = currentProject();
  const { bundle, item } = designModel(proj);
  const vs = item?.variants || [];
  if (vs.length < 2) return;
  const curId = activeViewedVariant(item, proj, bundle);
  const cur = vs.findIndex((v) => v.id === curId);
  const nextIdx = (cur + 1) % vs.length;
  const next = vs[nextIdx].id;
  const arena = itemArenaState(bundle, item, proj);
  selectLocalVariant(next);
  toast(arena?.blind ? tr("proposalLocalView", { value: nextIdx + 1 }) : tr("variantLocalView", { next }));
}

export function stepVersionLocal(delta = 1) {
  const proj = currentProject();
  const { bundle, item, hasPair } = designModel(proj);
  if (!bundle || !item) return;
  flashDpad(delta < 0 ? "#variantRail .v-up" : "#variantRail .v-dn");
  const vs = item.variants || [];
  const anchorId = activeAnchorId(item, proj, bundle);
  const curCand = activeViewedVariant(item, proj, bundle);
  const hasBefore = Boolean(item.beforeImage);
  const hasPrevRound = Boolean(item.previousRoundImage);

  if (vs.length <= 1) {
    if (hasPrevRound && hasBefore) {
      const slots = ["before", PREV_ROUND_SLOT, "after"];
      const curSlot = ui.lens === "panic" && ui.show === "before" ? anchorId : "after";
      const curIdx = slots.indexOf(curSlot);
      const dir = delta >= 0 ? 1 : -1;
      const nextSlot = slots[((curIdx >= 0 ? curIdx : 0) + dir + slots.length) % slots.length];
      stopAutoPanic();
      ui.lens = "panic";
      if (nextSlot === "before" || nextSlot === PREV_ROUND_SLOT) {
        ui.anchorByItem[itemScopeKey(proj, bundle, item)] = nextSlot;
        ui.show = "before";
        syncInspectorFromModel({ resetCamera: false });
        announce(nextSlot === PREV_ROUND_SLOT ? tr("viewing", { value: prevRoundLabelFor(item) }) : tr("viewingBefore"));
      } else {
        ui.show = "after";
        syncInspectorFromModel({ resetCamera: false });
        announce(tr("viewingAfter"));
      }
      return;
    }
    if (curCand === "before") {
      ui.show = "after";
      selectLocalVariant(vs[0]?.id || "A");
      return;
    }
    if (hasPair) toggleAB();
    return;
  }

  const slots = [
    ...(hasBefore ? ["before"] : []),
    ...(hasPrevRound ? [PREV_ROUND_SLOT] : []),
    ...vs.map((v) => v.id),
  ];
  const curSlot = ui.lens === "panic" && ui.show === "before" && (anchorId === "before" || anchorId === PREV_ROUND_SLOT) ? anchorId : curCand;
  const curIdx = slots.indexOf(curSlot);
  const dir = delta >= 0 ? 1 : -1;
  const nextId = slots[((curIdx >= 0 ? curIdx : 0) + dir + slots.length) % slots.length];

  if (nextId === "before" || nextId === PREV_ROUND_SLOT) {
    markArenaExplicitLens(proj, bundle, item);
    ui.anchorByItem[itemScopeKey(proj, bundle, item)] = nextId;
    ui.lens = "panic";
    ui.show = "before";
    syncInspectorFromModel({ resetCamera: false });
    announce(nextId === PREV_ROUND_SLOT ? tr("viewing", { value: prevRoundLabelFor(item) }) : tr("viewingBefore"));
    return;
  }

  ui.show = "after";
  selectLocalVariant(nextId);
}

export function pinAnchor(anchorId) {
  const proj = currentProject();
  const { bundle, item } = designModel(proj);
  if (!bundle || !item) return;
  ui.anchorByItem[itemScopeKey(proj, bundle, item)] = anchorId;
  syncInspectorFromModel({ resetCamera: false });
  const arena = itemArenaState(bundle, item, proj);
  const aIdx = (item.variants || []).findIndex((v) => v.id === anchorId);
  const lbl = anchorId === "before"
    ? tr("before")
    : anchorId === PREV_ROUND_SLOT
      ? prevRoundLabelFor(item)
      : (arena?.blind && aIdx >= 0 ? tr("proposal", { value: aIdx + 1 }) : tr("variant", { anchorId }));
  toast(tr("anchor", { lbl }));
  announce(tr("anchorPinnedTo", { lbl }));
}

export function pinAnchorByIndex(digit) {
  const proj = currentProject();
  const { item } = designModel(proj);
  if (!item) return;
  if (digit === 0) {
    pinAnchor("before");
    return;
  }
  const v = item.variants?.[digit - 1];
  if (v) pinAnchor(v.id);
}

export function toggleFullscreen() {
  const proj = currentProject();
  const m = ui.mode === "design" && proj ? designModel(proj) : null;
  const inInteractive = Boolean(m?.hasPreview && (!m.hasImage || ui.interactive));
  if (inInteractive) {
    setInteractiveFullscreen(!ui.interactiveFullscreen);
    return;
  }
  if (document.fullscreenElement) document.exitFullscreen?.();
  else document.getElementById("main").requestFullscreen?.().catch(() => {});
}

export function jumpDiffRegion(delta) {
  const proj = currentProject();
  const m = designModel(proj);
  const withBox = (m?.evalSignal?.findings || []).filter((f) => f.bbox);
  if (!withBox.length) {
    toast(tr("noMappedDifferences"));
    return;
  }
  ui.evalDiffCursor = (ui.evalDiffCursor + delta + withBox.length) % withBox.length;
  const target = withBox[ui.evalDiffCursor];
  getInspector()?.zoomToBox?.(target.bbox);
  announce(tr("regionOf", { first: ui.evalDiffCursor + 1, second: withBox.length, third: target.criterion }));
}
