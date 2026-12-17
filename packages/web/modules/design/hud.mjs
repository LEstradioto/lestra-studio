import { itemScopeKey } from "./arena-state.mjs";
import { renderAll } from "../../core/runtime.mjs";
import { syncInspectorFromModel } from "./stage.mjs";
import { cancelAutoPanic, setDrawer, setInteractiveFullscreen, stopAutoPanic, setGroupMembersOpen, getInspector } from "./controls.mjs";
import { t as tr } from "../../core/i18n.mjs";
// HUD state: in-place HUD sync, lens/A-B/panic/fullscreen toggles, drawer and popover switches, HUD bindings.
/* ── Live HUD Sync (zero re-render on flip/lens/cut/zoom/variant; preserves focus) ── */
import { announce, currentProject, esc, safeSet, toast, ui } from "../../core/context.mjs";
import { countBuckets } from "../../ui/filmstrip.mjs";
import { syncDecisionFrameEl } from "../../ui/decision-frame.mjs";
import { notifyRecContextChange } from "../../ui/recorder/telemetry.mjs";
import { unreadHudPillHtml } from "../../ui/review-cards.mjs";
import { markArenaExplicitLens, toggleArenaBlind, toggleArenaHideEliminated } from "./arena.mjs";
import { decideNone } from "./decisions.mjs";
import { syncBatchBar } from "./batch.mjs";
import { syncGroupActionBar } from "./group.mjs";
import { syncNerdMetrics } from "./metrics.mjs";
import { PREV_ROUND_SLOT, activeAnchorId, allQueueItems, designModel, isInvalidCapture, prevRoundLabelFor } from "./model.mjs";
import { cycleVariantLocal, pinAnchor, selectLocalVariant } from "./navigation.mjs";
import {
  decisionPillHtml, drawerVariantsHtml, evalSignalHtml, hudAbZoneHtml, lensParamStripHtml, modifierWordsHtml,
  overlayParamText, progressBarHtml, variantRailHtml,
} from "./templates.mjs";

export function bindEvalInteraction(m) {
  const sigBtn = document.getElementById("evalSignalBtn");
  if (sigBtn) {
    sigBtn.onclick = (e) => {
      e.stopPropagation();
      setEvalExpanded(!ui.evalExpanded);
    };
  }
  const seeAll = document.getElementById("btnEvalSeeAll");
  if (seeAll) {
    seeAll.onclick = () => {
      setEvalExpanded(false);
      setDrawer(true, false);
      requestAnimationFrame(() => document.getElementById("drawerSignals")?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    };
  }
  document.querySelectorAll("#evalDisc [data-eval-idx], #drawerSignals [data-eval-idx]").forEach((row) => {
    const f = m.evalSignal?.findings?.[Number(row.dataset.evalIdx)];
    if (!f) return;
    const showBox = () => getInspector()?.setEvalHighlight?.(f.bbox || null);
    const clearBox = () => getInspector()?.setEvalHighlight?.(null);
    row.onmouseenter = showBox;
    row.onfocus = showBox;
    row.onmouseleave = clearBox;
    row.onblur = clearBox;
    row.onclick = () => {
      if (f.bbox) getInspector()?.zoomToBox?.(f.bbox);
    };
  });
}

function replaceIfChanged(id, nextHtml, onReplaced) {
  const el = document.getElementById(id);
  if (!el || !nextHtml) return;
  if (el.outerHTML === nextHtml) return;
  const tmp = document.createElement("div");
  tmp.innerHTML = nextHtml;
  if (tmp.firstElementChild) {
    el.replaceWith(tmp.firstElementChild);
    onReplaced?.();
  }
}

/** The overlay sliders are updated in place: replacing them would cancel the drag that changed them. */
function syncLensStrip(m) {
  const strip = document.getElementById("lensStrip");
  if (ui.lens !== "overlay" || !m.hasPair || !strip?.classList.contains("ls-overlay")) {
    replaceIfChanged("lensStrip", lensParamStripHtml(m), bindLensStrip);
    return;
  }
  strip.querySelectorAll("[data-overlay-param]").forEach((input) => {
    const value = ui[input.dataset.overlayParam];
    if (Number(input.value) !== value) input.value = String(value);
    input.nextElementSibling.textContent = overlayParamText(input.dataset.overlayParam);
  });
}

/** After a lens parameter moves, only its own strip is stale. */
export function syncLensParam() {
  const proj = currentProject();
  if (proj && ui.mode === "design") syncLensStrip(designModel(proj));
}

/** Auto-Panic ticks several times a second, so it only refreshes which side is showing. */
export function syncShownSide() {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const m = designModel(proj);
  if (!m.item) return;
  replaceIfChanged("hudAbZone", hudAbZoneHtml(m), bindTopAbZone);
  replaceIfChanged("variantRail", variantRailHtml(m), bindVariantChips);
}

export function syncDesignHud() {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const m = designModel(proj);
  if (!m.bundle) return;

  const allBundleItems = allQueueItems(m.bundle);
  const surfaceScoped = ui.filter.surface !== "all" ? allBundleItems.filter((i) => i.surface === ui.filter.surface) : allBundleItems;
  const bCounts = countBuckets("design", surfaceScoped, { proj, bundle: m.bundle });
  replaceIfChanged("designProgress", progressBarHtml(bCounts));

  if (!m.item) return;

  const isTechCard = Boolean(m.item.isTechnicalPolish);
  const showInteractive = Boolean(!isTechCard && m.hasPreview && (!m.hasImage || ui.interactive));

  replaceIfChanged("hudAbZone", hudAbZoneHtml(m, showInteractive), bindTopAbZone);
  const abSep = document.getElementById("hudAbSep");
  if (abSep) abSep.hidden = !showInteractive && !m.hasPair;
  if (!m.evalSignal?.findings?.length && ui.evalExpanded) ui.evalExpanded = false;
  replaceIfChanged("hudDecPill", decisionPillHtml(m.item));
  const stageDecStatus = isTechCard
    ? (m.bundle.technicalPolishApproved ? "approved" : "pending")
    : (m.item.decision || "pending");
  const frameEl = isTechCard
    ? document.getElementById("designTechCard")
    : showInteractive
      ? document.getElementById("interactiveWrap")
      : document.getElementById("stageHost");
  syncDecisionFrameEl(frameEl, stageDecStatus, { tabId: "designDecisionTab" });
  replaceIfChanged("hudUnreadPill", unreadHudPillHtml(m.item, { id: "hudUnreadPill" }));
  const invalidCap = Boolean(!isTechCard && isInvalidCapture(m.item));
  document.querySelectorAll('#designDock [data-dec="approved"], #interactiveFsPill [data-dec="approved"]').forEach((btn) => {
    if (invalidCap) {
      btn.setAttribute("data-invalid-capture", "1");
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("title", tr("invalidCaptureBeforeApproval"));
      if (btn.classList.contains("dk")) btn.setAttribute("data-tip", tr("invalidCapture"));
    } else {
      btn.removeAttribute("data-invalid-capture");
      btn.removeAttribute("aria-disabled");
      if (btn.classList.contains("dk")) {
        btn.removeAttribute("title");
        btn.setAttribute("data-tip", isTechCard ? tr("approveTechnicalPolish") : tr("approveAndAdvance"));
      } else {
        btn.setAttribute("title", tr("approveA"));
      }
    }
  });
  const cmpBtn = document.querySelector("#drawer [data-compare-prev-round]");
  if (cmpBtn) {
    const isPrevAnc = activeAnchorId(m.item, proj, m.bundle) === PREV_ROUND_SLOT;
    cmpBtn.classList.toggle("on", isPrevAnc);
    cmpBtn.setAttribute("aria-pressed", String(isPrevAnc));
  }
  replaceIfChanged("evalSignalWrap", evalSignalHtml(m, showInteractive), () => bindEvalInteraction(m));

  replaceIfChanged("drawerVariants", drawerVariantsHtml(m, proj));
  const drawerSig = document.getElementById("drawerSignals");
  if (drawerSig) {
    const findings = m.evalSignal?.findings || [];
    const nextInner = findings.length
      ? `<span class="lbl">${tr("signals", { value: findings.length })}</span>${findings.map((f, idx) => `<button type="button" class="eval-row" data-eval-idx="${idx}"><span class="eg ${f.kind}" aria-hidden="true">${esc(f.glyph)}</span><span class="ec">${esc(f.criterion)}</span><span class="ee">${esc(f.evidence)}${f.isVlm ? " " + tr("ai") : ""}</span></button>`).join("")}`
      : "";
    if (drawerSig.innerHTML !== nextInner) {
      drawerSig.hidden = !findings.length;
      drawerSig.innerHTML = nextInner;
      bindEvalInteraction(m);
    }
  }

  replaceIfChanged("modWords", modifierWordsHtml(m), bindModifierWords);

  const lensSeg = document.getElementById("lensSeg");
  if (lensSeg) {
    lensSeg.querySelectorAll("[data-lens]").forEach((btn) => {
      const on = !ui.interactive && btn.dataset.lens === ui.lens;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-checked", String(on));
      btn.tabIndex = on ? 0 : -1;
    });
  }

  syncLensStrip(m);
  replaceIfChanged("variantRail", variantRailHtml(m), bindVariantChips);
  syncGroupActionBar();
  syncBatchBar(m, proj);
  syncNerdMetrics(m.item);

  const ap = document.getElementById("btnAutoPanic");
  if (ap) {
    ap.classList.toggle("on", ui.autoPanicActive);
    ap.setAttribute("aria-pressed", String(ui.autoPanicActive));
  }
  const tZoom = document.getElementById("btnToolZoom");
  if (tZoom) {
    const zoomed = ui.zoom > 1.02;
    tZoom.classList.toggle("on", zoomed);
    tZoom.setAttribute("aria-pressed", String(zoomed));
    const valEl = tZoom.querySelector(".tr-val");
    if (zoomed) {
      if (valEl) valEl.textContent = `${Math.round(ui.zoom * 100)}%`;
      else {
        const sp = document.createElement("span");
        sp.className = "tr-val";
        sp.textContent = `${Math.round(ui.zoom * 100)}%`;
        tZoom.insertBefore(sp, tZoom.querySelector(".tr-kbd"));
      }
    } else if (valEl) {
      valEl.remove();
    }
  }
  const tCols = document.getElementById("btnToolCols");
  if (tCols) {
    tCols.classList.toggle("on", ui.columns);
    tCols.setAttribute("aria-pressed", String(ui.columns));
  }
  const tBands = document.getElementById("btnToolBands");
  if (tBands) {
    tBands.classList.toggle("on", ui.bands);
    tBands.setAttribute("aria-pressed", String(ui.bands));
  }
  notifyRecContextChange();
}

export function setLens(nextLens) {
  if (!["panic", "slider", "overlay", "mosaic"].includes(nextLens)) return;
  markArenaExplicitLens();
  if (nextLens !== "panic") cancelAutoPanic();
  const wasInteractive = ui.interactive;
  ui.interactive = false;
  ui.lens = nextLens;
  safeSet("ls_lens", nextLens);
  if (wasInteractive) {
    renderAll();
    return;
  }
  const insp = getInspector();
  if (insp && typeof insp.setLens === "function") {
    insp.setLens(nextLens);
  }
  syncDesignHud();
  announce(tr("lens", { nextLens }));
}

export function toggleInteractivePreview(forceVal) {
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.hasPreview) {
    toast(tr("noInteractiveHtmlPrototypeForThisItem"));
    return;
  }
  if (!m.hasImage) return;
  ui.interactive = forceVal !== undefined ? Boolean(forceVal) : !ui.interactive;
  if (ui.interactive) cancelAutoPanic();
  if (!ui.interactive && ui.interactiveFullscreen) {
    setInteractiveFullscreen(false, { skipRender: true });
  }
  renderAll();
}

/** The inspector reports the start back through "auto-panic-start", which stores the intent. */
export function startAutoPanic(explicit = true) {
  getInspector()?.startAutoPanic?.({ explicit });
}

export function toggleAutoPanic() {
  const proj = currentProject();
  // On a single image the timer is idle but the intent may still be on, so P has to be able to clear it.
  const idling = ui.autoPanicWanted && !(proj && designModel(proj).hasPair);
  if (ui.autoPanicActive || idling) cancelAutoPanic();
  else startAutoPanic(true);
}

export function toggleColumns(on = !ui.columns) {
  ui.columns = on;
  ui.longHintVisible = false;
  getInspector()?.setState?.({ columns: on }, "columns");
}

export function setPkg(open) {
  ui.pkgOpen = open;
  if (open) { setMore(false); setFilterPop(false); setGroupMembersOpen(false); }
  document.getElementById("reviewPop")?.classList.toggle("open", open);
  const btn = document.getElementById("btnReview");
  if (btn) {
    btn.classList.toggle("on", open);
    btn.setAttribute("aria-expanded", String(open));
  }
}

export function setFilterPop(open) {
  ui.filterOpen = open;
  if (open) { setPkg(false); setMore(false); setGroupMembersOpen(false); }
  document.getElementById("filterPop")?.classList.toggle("open", open);
  const btn = document.getElementById("btnFilter");
  if (btn) {
    btn.classList.toggle("on", open);
    btn.setAttribute("aria-expanded", String(open));
  }
}

export function setMore(open) {
  ui.moreOpen = open;
  if (open) { setPkg(false); setFilterPop(false); setGroupMembersOpen(false); }
  document.getElementById("morePop")?.classList.toggle("open", open);
  const btn = document.getElementById("btnMore");
  if (btn) {
    btn.classList.toggle("on", open);
    btn.setAttribute("aria-expanded", String(open));
  }
}

export function setEvalExpanded(open) {
  ui.evalExpanded = open;
  const disc = document.getElementById("evalDisc");
  const btn = document.getElementById("evalSignalBtn");
  if (disc) disc.hidden = !open;
  if (btn) btn.setAttribute("aria-expanded", String(open));
  if (!open) getInspector()?.setEvalHighlight?.(null);
}

export function setPinMode(on) {
  ui.pinMode = on;
  const btn = document.getElementById("btnPin");
  if (btn) {
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  getInspector()?.setState?.({ pinMode: on }, "pin-mode");
  if (on) toast(tr("clickTheImageToPlaceAPin"));
}

export function bindModifierWords() {
  document.querySelectorAll("#modWords [data-mod]").forEach((btn) => {
    btn.onclick = () => {
      const kind = btn.dataset.mod;
      if (kind === "columns-on") {
        toggleColumns(true);
      } else if (kind === "bands") {
        ui.bands = false;
        getInspector()?.setState?.({ bands: false }, "bands");
      } else if (kind === "zoom") {
        getInspector()?.resetZoom?.();
      }
      syncDesignHud();
    };
  });
}

export function bindLensStrip() {
  const strip = document.getElementById("lensStrip");
  if (!strip) return;
  strip.querySelectorAll("[data-param]").forEach((b) => {
    b.onclick = (e) => getInspector()?.adjustParam?.(Number(b.dataset.param), e.shiftKey ? 5 : 1);
  });
  strip.querySelectorAll("[data-overlay-param]").forEach((input) => {
    let frame = 0;
    input.oninput = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        getInspector()?.setState?.({ [input.dataset.overlayParam]: Number(input.value) }, "param");
      });
    };
    // Give the keyboard back to the review after a mouse drag.
    input.onpointerup = () => input.blur();
  });
  strip.querySelectorAll("[data-mosaic]").forEach((b) => {
    b.onclick = () => {
      markArenaExplicitLens();
      ui.mosaicMode = b.dataset.mosaic;
      getInspector()?.setState?.({ mosaicMode: ui.mosaicMode }, "mosaic-mode");
      syncDesignHud();
    };
  });
  const blindBtn = document.getElementById("btnArenaBlind");
  if (blindBtn) {
    blindBtn.onclick = (e) => {
      e.stopPropagation();
      toggleArenaBlind();
    };
  }
  const hideElimBtn = document.getElementById("btnArenaHideElim");
  if (hideElimBtn) {
    hideElimBtn.onclick = (e) => {
      e.stopPropagation();
      toggleArenaHideEliminated();
    };
  }
}

export function bindTopAbZone() {
  document.querySelectorAll("#hudAbZone [data-ab-top]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const side = btn.dataset.abTop;
      const proj = currentProject();
      const m = proj ? designModel(proj) : null;
      if (!m?.item) return;
      stopAutoPanic();
      const scopeKey = itemScopeKey(proj, m.bundle, m.item);
      if (side === PREV_ROUND_SLOT) {
        ui.anchorByItem[scopeKey] = PREV_ROUND_SLOT;
        if (ui.lens === "panic") ui.show = "before";
        if (ui.viewedVariantByItem[scopeKey] === "before") {
          ui.viewedVariantByItem[scopeKey] = m.item.variants?.[0]?.id || "A";
        }
        syncInspectorFromModel({ resetCamera: false });
        announce(tr("comparingWithCurrent", { value: prevRoundLabelFor(m.item) }));
        return;
      }
      if (side === "before") {
        const wasPrevAnchor = activeAnchorId(m.item, proj, m.bundle) === PREV_ROUND_SLOT;
        ui.anchorByItem[scopeKey] = "before";
        if (ui.lens === "panic" || !wasPrevAnchor) {
          markArenaExplicitLens(proj, m.bundle, m.item);
          ui.lens = "panic";
          ui.show = "before";
        }
        syncInspectorFromModel({ resetCamera: false });
        return;
      }
      markArenaExplicitLens(proj, m.bundle, m.item);
      ui.lens = "panic";
      ui.show = "after";
      if (ui.viewedVariantByItem[scopeKey] === "before") {
        const firstVar = m.item.variants?.[0]?.id || "A";
        ui.viewedVariantByItem[scopeKey] = firstVar;
      }
      syncInspectorFromModel({ resetCamera: false });
    };
  });
  document.querySelectorAll("#hudAbZone [data-ab-mode]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const wantInteractive = btn.dataset.abMode === "interactive";
      if (wantInteractive !== Boolean(ui.interactive)) {
        toggleInteractivePreview(wantInteractive);
      }
    };
  });
}

export function bindVariantChips() {
  document.querySelectorAll("#variantRail [data-vlocal]").forEach((b) => {
    let pressTimer = null;
    let longPressed = false;
    b.onpointerdown = (e) => {
      if (e.pointerType !== "touch") return;
      if (b.dataset.vlocal === "after") return;
      longPressed = false;
      pressTimer = setTimeout(() => {
        longPressed = true;
        pinAnchor(b.dataset.vlocal);
      }, 450);
    };
    b.onpointerup = () => clearTimeout(pressTimer);
    b.onpointercancel = () => clearTimeout(pressTimer);
    b.onclick = (e) => {
      if (longPressed) { longPressed = false; return; }
      const vId = b.dataset.vlocal;
      const proj = currentProject();
      const { bundle, item } = designModel(proj);
      if (!bundle || !item) return;
      const scopeKey = itemScopeKey(proj, bundle, item);
      const isSimplePair = (item?.variants?.length || 0) <= 1;
      if (vId === PREV_ROUND_SLOT) {
        stopAutoPanic();
        ui.anchorByItem[scopeKey] = PREV_ROUND_SLOT;
        if (!e.shiftKey && ui.lens === "panic") ui.show = "before";
        if (ui.viewedVariantByItem[scopeKey] === "before") {
          ui.viewedVariantByItem[scopeKey] = item.variants?.[0]?.id || "A";
        }
        syncInspectorFromModel({ resetCamera: false });
        announce(tr("comparingWithCurrent", { value: prevRoundLabelFor(item) }));
        return;
      }
      if (isSimplePair) {
        stopAutoPanic();
        if (vId === "before") {
          ui.anchorByItem[scopeKey] = "before";
          if (ui.lens === "panic") ui.show = "before";
        } else {
          ui.lens = "panic";
          ui.show = "after";
        }
        syncInspectorFromModel({ resetCamera: false });
        return;
      }
      if (e.shiftKey) {
        pinAnchor(vId);
      } else {
        if (vId === "before") {
          ui.anchorByItem[scopeKey] = "before";
          if (ui.lens === "panic") ui.show = "before";
          syncInspectorFromModel({ resetCamera: false });
        } else {
          ui.show = "after";
          selectLocalVariant(vId);
        }
      }
    };
  });
  document.getElementById("btnVariantCompact")?.addEventListener("click", () => cycleVariantLocal());
  const noneBtn = document.getElementById("btnArenaNone");
  if (noneBtn) {
    noneBtn.onclick = (e) => {
      e.stopPropagation();
      decideNone().catch((err) => toast(err.message));
    };
  }
}
