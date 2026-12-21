import { applyArenaDefaultLens, itemScopeKey } from "./arena-state.mjs";
import { renderAll } from "../../core/runtime.mjs";
import { getInspector, setGroupMembersOpen, setDrawer, stopAutoPanic } from "./controls.mjs";
import { t as tr } from "../../core/i18n.mjs";
// The inspector stage: syncing <eyeball-inspector> from the model, pin pulses, preloading and the recorder context.
import { announce, currentProject, esc, projPath, req, runtime, toast, ui } from "../../core/context.mjs";
import { drawContained } from "../../ui/strokes.mjs";
import {
  PREV_ROUND_SLOT, activeAnchorId, activeViewedVariant, assetUrl, buildInspectorItemPayload, designModel,
  invalidateEvalSignalCache, itemVersionToken, prevRoundLabelFor,
} from "./model.mjs";

const ITEM_DETAIL_CACHE_MAX = 32;
const itemDetailCache = new Map();
const itemDetailInFlight = new Map();

function itemBandsSig(item) {
  if (!item) return "";
  const own = item.bands?.detailHash || (Array.isArray(item.bands?.bands) ? `full:${item.bands.bands.length}` : "");
  const vars = Array.isArray(item.variants)
    ? item.variants.map((v) => `${v.id}:${v?.bands?.detailHash || ""}`).join(",")
    : "";
  return `${own}|${vars}`;
}

function detailCacheKey(proj, bundle, item) {
  return `${proj.id}::${bundle.id}::${item.id}::${item.pairHash || ""}::${itemBandsSig(item)}`;
}

function itemNeedsBandsHydration(item) {
  if (!item) return false;
  if (item.bands?.deferred && !Array.isArray(item.bands.bands)) return true;
  if (Array.isArray(item.variants)) {
    return item.variants.some((v) => v?.bands?.deferred && !Array.isArray(v.bands.bands));
  }
  return false;
}

function attachItemDetail(item, detail) {
  if (!item || !detail) return false;
  let changed = false;
  if (detail.bands && (!item.bands || item.bands.deferred)) {
    const prevHash = item.bands?.detailHash;
    item.bands = prevHash ? { ...detail.bands, detailHash: prevHash } : detail.bands;
    changed = true;
  }
  if (Array.isArray(detail.variants) && Array.isArray(item.variants)) {
    const byId = new Map(detail.variants.map((v) => [v.id, v]));
    for (const v of item.variants) {
      const dv = byId.get(v.id);
      if (dv?.bands && (!v.bands || v.bands.deferred)) {
        const prevHash = v.bands?.detailHash;
        v.bands = prevHash ? { ...dv.bands, detailHash: prevHash } : dv.bands;
        changed = true;
      }
    }
  }
  if (changed) invalidateEvalSignalCache(item);
  return changed;
}

export function ensureActiveItemDetailHydrated({ attempt = 0 } = {}) {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const m = designModel(proj);
  const { bundle, item } = m;
  if (!bundle || !item || item.isTechnicalPolish || !itemNeedsBandsHydration(item)) return;
  const key = detailCacheKey(proj, bundle, item);
  const cached = itemDetailCache.get(key);
  if (cached) {
    if (attachItemDetail(item, cached)) syncInspectorFromModel({ resetCamera: false });
    return;
  }
  if (itemDetailInFlight.has(key)) return;
  const projId = proj.id;
  const bundleId = bundle.id;
  const itemId = item.id;
  const pairHash = item.pairHash || "";
  const bandsSig = itemBandsSig(item);
  const url = projPath(proj, `/bundles/${encodeURIComponent(bundleId)}/items/${encodeURIComponent(itemId)}/detail`);
  const isStillCurrentTarget = () => {
    const curProj = currentProject();
    if (!curProj || curProj.id !== projId || ui.mode !== "design") return false;
    const curM = designModel(curProj);
    return curM.bundle?.id === bundleId && curM.item?.id === itemId && itemBandsSig(curM.item) === bandsSig;
  };
  const promise = req(url)
    .then((detail) => {
      if (!detail?.ok) throw new Error("Failed to load alignment detail");
      if (itemDetailCache.size >= ITEM_DETAIL_CACHE_MAX) {
        itemDetailCache.delete(itemDetailCache.keys().next().value);
      }
      itemDetailCache.set(key, detail);
      const liveProj = (ui.state?.projects || []).find((p) => p.id === projId);
      const liveBundle = liveProj?.bundles?.find((b) => b.id === bundleId);
      const liveItem = liveBundle?.items?.find((i) => i.id === itemId);
      if (liveItem && (liveItem.pairHash || "") === pairHash && itemBandsSig(liveItem) === bandsSig) {
        attachItemDetail(liveItem, detail);
      }
      if (isStillCurrentTarget()) {
        syncInspectorFromModel({ resetCamera: false });
      }
    })
    .catch(() => {
      if (!isStillCurrentTarget() || !ui.bands) return;
      if (attempt < 1) {
        setTimeout(() => {
          if (isStillCurrentTarget() && ui.bands) {
            ensureActiveItemDetailHydrated({ attempt: attempt + 1 });
          }
        }, 600);
        return;
      }
      ui.bands = false;
      getInspector()?.setState?.({ bands: false }, "bands-error");
      toast(tr("noAlignmentDataForThisItem"));
    })
    .finally(() => {
      if (itemDetailInFlight.get(key) === promise) itemDetailInFlight.delete(key);
    });
  itemDetailInFlight.set(key, promise);
}

export function renderInspectorFallback() {
  const host = document.getElementById("stageHost");
  const proj = currentProject();
  if (!host || !proj) return;
  const m = designModel(proj);
  const refSrc = m.activeRef || m.before || m.previousRoundImage;
  const src = m.effectiveShow === "before" && refSrc ? refSrc : m.after || refSrc;
  if (!src) return;
  host.innerHTML = `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;width:100%;height:100%;padding:64px 24px 96px">
    <img src="${esc(src)}" alt="${esc(m.item?.title || tr("preview"))}" style="max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;box-shadow:var(--shadow)">
    <span class="muted" style="font-size:12px">${tr("inspectorCompatibilityHint")}</span>
  </div>`;
}

export const autoPulsedReturnKeys = new Set();

let pendingReturnPulse = null;

let stagePinPulseTimer = null;

function tagInspectorPinMarkers(insp, pins = []) {
  const shadow = insp?.shadowRoot;
  if (!shadow) return;
  const els = shadow.querySelectorAll(".eb-pins-layer .eb-pin:not(.is-pending)");
  els.forEach((el, idx) => {
    const p = pins[idx];
    if (p?.id) el.setAttribute("data-ann-id", String(p.id));
    else el.removeAttribute("data-ann-id");
  });
}

/** Drop any queued return pulse and stop the one playing. */
export function resetStagePinPulse() {
  pendingReturnPulse = null;
  clearStagePinPulse();
}

/** After the inspector loads an image, play the pin pulse queued for this item, if it is still current. */
export function consumeReturnPulse() {
  if (!pendingReturnPulse) return;
  const curProj = currentProject();
  const curM = curProj ? designModel(curProj) : null;
  const curKey = curM?.bundle && curM?.item ? itemScopeKey(curProj, curM.bundle, curM.item) : "";
  const { scopeKey, nx, ny, annId } = pendingReturnPulse;
  pendingReturnPulse = null;
  if (curKey && curKey === scopeKey) requestAnimationFrame(() => triggerStagePinPulse(nx, ny, annId));
}

function clearStagePinPulse() {
  clearTimeout(stagePinPulseTimer);
  stagePinPulseTimer = null;
  document.querySelectorAll("#stageHost .stage-pin-ring").forEach((el) => el.remove());
  const shadow = getInspector()?.shadowRoot;
  shadow?.querySelectorAll(".eb-pin.pin-pulse").forEach((el) => el.classList.remove("pin-pulse"));
}

function triggerStagePinPulse(nx, ny, annId = "") {
  const host = document.getElementById("stageHost");
  if (!host) return false;
  // Clear any prior pulse ring BEFORE measuring so fallback queries never match an old .stage-pin-ring.
  clearStagePinPulse();
  const hostRect = host.getBoundingClientRect();
  if (hostRect.width < 16 || hostRect.height < 16) return false;

  const insp = getInspector();
  const shadow = insp?.shadowRoot || null;
  let marker = null;
  if (annId && shadow) {
    marker = [...shadow.querySelectorAll(".eb-pin[data-ann-id]")].find((el) => el.getAttribute("data-ann-id") === String(annId)) || null;
  }
  if (!marker && annId) {
    marker = [...host.querySelectorAll("[data-ann-id]:not(.stage-pin-ring)")].find((el) => el.getAttribute("data-ann-id") === String(annId)) || null;
  }

  let px = null;
  let py = null;
  if (marker) {
    const mr = marker.getBoundingClientRect();
    if (mr.width > 0 && mr.height > 0) {
      px = mr.left + mr.width / 2 - hostRect.left;
      py = mr.top + mr.height / 2 - hostRect.top;
    }
  }
  if (px === null || py === null) {
    const fr = insp?.getMediaRect?.() || host.querySelector("img")?.getBoundingClientRect();
    if (!fr || fr.width < 24 || fr.height < 24) return false;
    px = fr.left + fr.width * nx - hostRect.left;
    py = fr.top + fr.height * ny - hostRect.top;
  }

  if (marker) {
    marker.classList.remove("pin-pulse");
    void marker.offsetWidth;
    marker.classList.add("pin-pulse");
  }
  const ring = document.createElement("span");
  ring.className = "stage-pin-ring pin-pulse";
  if (annId) ring.setAttribute("data-ann-id", String(annId));
  ring.setAttribute("aria-hidden", "true");
  ring.style.left = `${px.toFixed(1)}px`;
  ring.style.top = `${py.toFixed(1)}px`;
  host.appendChild(ring);
  stagePinPulseTimer = setTimeout(() => {
    ring.remove();
    marker?.classList.remove("pin-pulse");
    stagePinPulseTimer = null;
  }, 1650);
  return true;
}

export function focusStagePin(pin, { annId = "", pulse = true, zoom = true } = {}) {
  if (!pin || !Number.isFinite(Number(pin.x)) || !Number.isFinite(Number(pin.y))) return false;
  const nx = Math.max(0, Math.min(1, Number(pin.x)));
  const ny = Math.max(0, Math.min(1, Number(pin.y)));
  const insp = getInspector();

  if (zoom) {
    clearStagePinPulse();
    if (insp && typeof insp.focusPoint === "function") {
      insp.focusPoint(nx, ny);
    } else if (insp && typeof insp.zoomToBox === "function") {
      const bw = 0.28;
      const bh = 0.28;
      insp.zoomToBox({
        x: Math.max(0, Math.min(1 - bw, nx - bw / 2)),
        y: Math.max(0, Math.min(1 - bh, ny - bh / 2)),
        width: bw,
        height: bh,
      });
      insp.setEvalHighlight?.(null);
    } else {
      const host = document.getElementById("stageHost");
      if (host && typeof host.scrollTo === "function") {
        const tx = Math.max(0, host.scrollWidth * nx - host.clientWidth / 2);
        const ty = Math.max(0, host.scrollHeight * ny - host.clientHeight / 2);
        host.scrollTo({ left: tx, top: ty, behavior: "smooth" });
      }
    }
  }

  if (pulse) {
    // Wait two frames when zooming so the inspector's camera transform flushes before reading marker rects.
    const fire = () => {
      const ok = triggerStagePinPulse(nx, ny, annId);
      if (!ok) {
        const proj = currentProject();
        const m = proj ? designModel(proj) : null;
        if (m?.bundle && m?.item) {
          pendingReturnPulse = { scopeKey: itemScopeKey(proj, m.bundle, m.item), nx, ny, annId };
        }
      }
    };
    requestAnimationFrame(() => (zoom ? requestAnimationFrame(fire) : fire()));
  }
  return true;
}

export function focusAnnotationPinOnStage(annId) {
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item || m.item.isTechnicalPolish) return;
  const ann = (m.anns || []).find((a) => a.id === annId && a.pin);
  if (!ann) return;
  stopAutoPanic();
  const scopeKey = itemScopeKey(proj, m.bundle, m.item);
  const needAfter = ui.show === "before" || activeViewedVariant(m.item, proj, m.bundle) === "before";
  if (needAfter) {
    ui.show = "after";
    if (ui.viewedVariantByItem[scopeKey] === "before") {
      ui.viewedVariantByItem[scopeKey] = m.item.variants?.[0]?.id || "A";
    }
  }
  if (ui.interactive && m.hasImage) {
    ui.interactive = false;
    renderAll();
    requestAnimationFrame(() => focusStagePin(ann.pin, { annId: ann.id, pulse: true, zoom: true }));
  } else {
    if (needAfter) syncInspectorFromModel({ resetCamera: false });
    focusStagePin(ann.pin, { annId: ann.id, pulse: true, zoom: true });
  }
  if (window.innerWidth <= 900 && ui.drawerOpen) {
    setDrawer(false);
  }
  announce(tr("focusingNoteLocationOnStage"));
}

export function preloadNeighbors(proj, m) {
  const urls = [];
  const pushUnique = (u) => {
    if (u && !urls.includes(u)) urls.push(u);
  };
  const primaryRel = (it) => it?.variants?.[0]?.afterImage || it?.afterImage || it?.beforeImage || "";
  // Active item's secondary layers first so Space/flip and ↑/↓ variants switch in the same frame.
  // Skip previousRoundImage unless the user actively chose the previous-round comparison anchor.
  if (m.item && !m.item.isTechnicalPolish) {
    const v = itemVersionToken(m.item);
    const curPrimary = primaryRel(m.item);
    const includePrevRound = activeAnchorId(m.item, proj, m.bundle) === PREV_ROUND_SLOT;
    const curSecondary = [
      m.item.beforeImage,
      ...(includePrevRound ? [m.item.previousRoundImage] : []),
      m.item.diffImage,
      ...(m.item.variants || []).map((vr) => vr.afterImage),
    ];
    curSecondary.filter((rel) => rel && rel !== curPrimary).forEach((rel) => pushUnique(assetUrl(proj, m.bundle, rel, { v })));
  }
  // Priority order for sequential review: +1 (after + before), +2 (after), then -1 (after)
  const nextItem = m.items[ui.designIdx + 1];
  if (nextItem && !nextItem.isTechnicalPolish) {
    const v = itemVersionToken(nextItem);
    const mainRel = primaryRel(nextItem);
    if (mainRel) pushUnique(assetUrl(proj, m.bundle, mainRel, { v }));
    if (nextItem.beforeImage && nextItem.beforeImage !== mainRel) {
      pushUnique(assetUrl(proj, m.bundle, nextItem.beforeImage, { v }));
    }
  }
  for (const nb of [m.items[ui.designIdx + 2], m.items[ui.designIdx - 1]]) {
    if (!nb || nb.isTechnicalPolish) continue;
    const v = itemVersionToken(nb);
    const mainRel = primaryRel(nb);
    if (mainRel) pushUnique(assetUrl(proj, m.bundle, mainRel, { v }));
  }
  const insp = getInspector();
  if (insp && typeof insp.preloadUrls === "function") {
    insp.preloadUrls(urls);
  }
}

export function syncInspectorFromModel({ resetCamera = true } = {}) {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const m = designModel(proj);
  applyArenaDefaultLens(proj, m.bundle, m.item);
  if (runtime.inspectorLoadFailed) {
    renderInspectorFallback();
    return;
  }
  const insp = getInspector();
  if (!insp || typeof insp.setItem !== "function" || !m.item) return;
  if (ui.rec?.active) insp.setAttribute("data-recording", "true");
  else insp.removeAttribute("data-recording");

  if (m.bundle && m.item && !m.item.isTechnicalPolish && itemNeedsBandsHydration(m.item)) {
    const cached = itemDetailCache.get(detailCacheKey(proj, m.bundle, m.item));
    if (cached) attachItemDetail(m.item, cached);
  }

  const prevPayloadId = insp._item?.id || null;
  const payload = buildInspectorItemPayload(proj, m);
  const itemChanged = prevPayloadId !== payload.id;
  if (itemChanged) {
    ui.autoPanicHold = false;
    ui.columns = ui.columnsPreferred;
  }
  const hostState = {
    lens: m.hasPair || ui.lens === "mosaic" ? ui.lens : "panic",
    show: m.effectiveShow,
    overlayOpacity: ui.overlayOpacity,
    diffTolerance: ui.diffTolerance,
    cut: ui.cut,
    mosaicMode: ui.mosaicMode,
    columns: ui.columns,
    ...(itemChanged ? {} : { bands: ui.bands }),
    pinMode: ui.pinMode,
    autoPanicMs: ui.autoPanicMs,
    autoPanicWanted: ui.autoPanicWanted && !ui.autoPanicHold,
    autoPanicExplicit: ui.autoPanicExplicit,
    anchorId: activeAnchorId(m.item, proj, m.bundle),
    candidateId: activeViewedVariant(m.item, proj, m.bundle),
    singleKeyShortcuts: ui.singleKeyShortcuts,
  };
  insp.setItem(payload, { resetCamera, state: hostState });
  tagInspectorPinMarkers(insp, payload.pins);
  const st = insp.getState();
  ui.autoPanicActive = st.autoPanicActive;
  if (itemChanged) {
    ui.bands = Boolean(st.bands);
    ui.zoom = st.zoom || 1;
  }
  if (ui.bands && itemNeedsBandsHydration(m.item)) {
    ensureActiveItemDetailHydrated();
  }
  preloadNeighbors(proj, m);
  document.dispatchEvent(new Event("studio-inspector-sync"));
}

/** What the review recorder captures while Design is on screen. */
export function designRecContext(proj) {
  const m = designModel(proj);
  const { bundle, item } = m;
  if (!bundle || !item || item.isTechnicalPolish) return null;
  const showInteractive = Boolean(m.hasPreview && (!m.hasImage || ui.interactive));
  const viewed = activeViewedVariant(item, proj, bundle);
  const variantObj = item.variants?.find((v) => v.id === viewed) || item.variants?.[0] || null;
  const showingBefore = !showInteractive && ui.lens === "panic" && m.effectiveShow === "before";
  const isPrevAnchor = activeAnchorId(item, proj, bundle) === PREV_ROUND_SLOT;
  const variantLabel = showingBefore ? (isPrevAnchor ? prevRoundLabelFor(item) : "before") : (viewed || "after");
  const assetPath = showInteractive
    ? (variantObj?.previewHtml || item.previewHtml || variantObj?.previewUrl || item.previewUrl || "")
    : showingBefore
      ? (isPrevAnchor ? (item.previousRoundImage || item.beforeImage || "") : (item.beforeImage || ""))
      : (variantObj?.afterImage || item.afterImage || item.beforeImage || "");
  const insp = getInspector();
  const st = insp?.getState?.() || {};
  const fallbackImg = document.querySelector("#stageHost img");
  const iframeEl = showInteractive ? document.getElementById("interactiveFrame") : null;

  return {
    projectId: proj.id,
    mode: "design",
    targetType: "bundle_item",
    targetId: item.id,
    itemId: item.id,
    bundleId: bundle.id,
    title: `${item.id} · ${item.title}`,
    variant: variantLabel,
    lens: showInteractive ? "interactive" : (m.hasPair || ui.lens === "mosaic" ? ui.lens : "panic"),
    zoom: Number(ui.zoom || 1),
    pan: { x: Math.round(Number(st.tx || 0)), y: Math.round(Number(st.ty || 0)) },
    assetType: showInteractive ? "html_preview" : "image",
    assetPath,
    stageEl: document.getElementById("dz"),
    mediaEl: showInteractive ? iframeEl : fallbackImg,
    iframeEl,
    mediaRect: () => {
      if (showInteractive && iframeEl) return iframeEl.getBoundingClientRect();
      return insp?.getMediaRect?.() || document.getElementById("stageHost")?.getBoundingClientRect() || null;
    },
    drawCompositorFrame: showInteractive
      ? null
      : (c2d, cw, ch) => insp?.renderToCanvas?.(c2d, cw, ch)
        || (fallbackImg?.complete && fallbackImg.naturalWidth > 0 ? drawContained(c2d, fallbackImg, cw, ch) : null),
    getClickLabel: (nx, ny) => `x ${Math.round(nx * 100)}% · y ${Math.round(ny * 100)}%`,
  };
}

/** Reset what belongs to one item. Lens, columns, overlay settings and Auto-Panic are the reviewer's and stay. */
export function resetItemState() {
  ui.autoPanicHold = false;
  ui.zoom = 1;
  ui.interactive = false;
  ui.pendingPin = null;
  ui.pinMode = false;
  ui.evalExpanded = false;
  ui.evalDiffCursor = -1;
  ui.longHintVisible = false;
  setGroupMembersOpen(false);
  resetStagePinPulse();
}

export function toggleAB() {
  const insp = getInspector();
  if (insp && typeof insp.flip === "function") {
    insp.flip();
    return;
  }
  ui.show = ui.show === "after" ? "before" : "after";
  if (runtime.inspectorLoadFailed) renderInspectorFallback();
  document.dispatchEvent(new Event("studio-inspector-sync"));
}
