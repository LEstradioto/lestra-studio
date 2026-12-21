import { itemScopeKey } from "./arena-state.mjs";
import {
  groupMembersOpen, setGroupMembersOpen, setDrawer, setInteractiveFullscreen, stopAutoPanic, getInspector,
} from "./controls.mjs";
import { bucketOf } from "../../core/buckets.mjs";
import { applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Event wiring for the rendered Design view and its document-level listeners.
import { STATUS_LABEL, announce, currentProject, esc, projPath, safeSet, saveViewerPrefs, send, toast, ui } from "../../core/context.mjs";
import { undoLast } from "../../core/undo.mjs";
import { exitUpdatesQueue } from "../../core/updates-queue.mjs";
import { openCommandPalette } from "../../shell/command-palette.mjs";
import {
  bindFilmstripInteractions, bindStripDots, clearStripPeekTimer, hideFsHoverCard, setBucketFilter,
  syncStripClasses, toggleModeStrip,
} from "../../ui/filmstrip.mjs";
import { openHistoryModal } from "../../ui/history.mjs";
import { bindToolRailTrigger, setToolsOpen } from "../../ui/tool-rail.mjs";
import { startVoiceDictation } from "../../ui/voice.mjs";
import { markArenaExplicitLens, toggleArenaEliminate, toggleArenaFavorite } from "./arena.mjs";
import {
  decide, flushActiveDesignAutoSave, flushDesignCommentAutoSave, requestAdjustAndComment,
  scheduleDesignCommentAutoSave, startDesignVoiceDictation,
} from "./decisions.mjs";
import { bindBatchBar } from "./batch.mjs";
import { bindGroupActionBar } from "./group.mjs";
import {
  bindEvalInteraction, bindLensStrip, bindModifierWords, bindTopAbZone, bindVariantChips, setLens, setPinMode,
  setPkg, syncDesignHud, syncLensParam, syncShownSide, toggleAutoPanic, toggleColumns, toggleInteractivePreview,
} from "./hud.mjs";
import { bindNerdMetrics } from "./metrics.mjs";
import {
  PREV_ROUND_SLOT, activeAnchorId, activeViewedVariant, assetUrl, designModel, filteredItems,
  itemVersionToken, prevRoundLabelFor,
} from "./model.mjs";
import { gotoItem, selectBundle, selectLocalVariant } from "./navigation.mjs";
import {
  resetItemState, autoPulsedReturnKeys, consumeReturnPulse, ensureActiveItemDetailHydrated,
  focusAnnotationPinOnStage, focusStagePin, syncInspectorFromModel,
} from "./stage.mjs";

let designEventsBound = false;

export function initDesignEvents() {
  if (designEventsBound) return;
  designEventsBound = true;
  document.addEventListener("studio-inspector-sync", syncDesignHud);
  document.addEventListener("click", (e) => {
    if (groupMembersOpen && document.contains(e.target) && !e.target.closest?.("#groupMembersPop, #btnGroupMembers")) {
      setGroupMembersOpen(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && groupMembersOpen) {
      e.preventDefault();
      e.stopPropagation();
      setGroupMembersOpen(false);
    }
  }, true);
}

export function bindDesign(proj) {
  const main = document.getElementById("main");
  document.getElementById("btnOpenHistoryDesign")?.addEventListener("click", () => openHistoryModal({ tab: "archived" }));
  const m = designModel(proj);
  if (!m.bundle) return;
  const { bundle, item } = m;

  document.getElementById("btnReview")?.addEventListener("click", (e) => { e.stopPropagation(); setPkg(!ui.pkgOpen); });
  document.getElementById("btnDesignCounter")?.addEventListener("click", (e) => { e.stopPropagation(); toggleModeStrip("design"); });
  document.getElementById("chipActiveDesignFilter")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setBucketFilter("design", "active");
  });
  document.getElementById("chipActiveSurface")?.addEventListener("click", (e) => {
    e.stopPropagation();
    ui.pinnedInFilter.design = null;
    ui.filter.surface = "all";
    ui.designIdx = 0;
    resetItemState();
    renderAll();
  });
  document.getElementById("btnShowUnchangedDesign")?.addEventListener("click", () => setBucketFilter("design", "unchanged"));
  document.getElementById("btnShowErrorsDesign")?.addEventListener("click", () => setBucketFilter("design", "error"));
  document.getElementById("btnShowOutDesign")?.addEventListener("click", () => setBucketFilter("design", "out"));
  bindToolRailTrigger();
  document.getElementById("btnMore")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setToolsOpen(false);
    openCommandPalette("commands");
  });
  main.querySelectorAll("[data-pick-bundle]").forEach((b) => {
    b.onclick = () => selectBundle(b.dataset.pickBundle);
  });
  main.querySelectorAll("[data-fsurface]").forEach((b) => {
    b.onclick = () => {
      ui.pinnedInFilter.design = null;
      ui.filter.surface = b.dataset.fsurface;
      ui.designIdx = 0;
      ui.pkgOpen = false;
      resetItemState();
      renderAll();
    };
  });
  document.getElementById("btnClearFilters")?.addEventListener("click", () => {
    ui.pinnedInFilter.design = null;
    ui.bucketFilter.design = "active";
    ui.filter = { surface: "all", status: "active", q: "" };
    ui.designIdx = 0;
    renderAll();
  });
  let hoverPrefetchTimer = null;
  bindFilmstripInteractions("design", {
    drawerId: "designStripDrawer",
    trackId: "designStripTrack",
    pinBtnId: "btnPinDesignStrip",
    closeBtnId: "btnCloseDesignStrip",
    onHoverHtml: (tile) => {
      const idx = Number(tile.dataset.designIdx);
      const it = m.items[idx];
      if (!it) return "";
      const bkt = bucketOf("design", it, { proj, bundle });
      const rel = it.isTechnicalPolish ? "" : (it.variants?.[0]?.afterImage || it.afterImage || it.beforeImage || "");
      const ver = it.isTechnicalPolish ? "" : itemVersionToken(it);
      const thumb = rel ? assetUrl(proj, bundle, rel, { v: ver, thumb: 320 }) : "";
      if (rel) {
        clearTimeout(hoverPrefetchTimer);
        hoverPrefetchTimer = setTimeout(() => {
          if (!document.getElementById("fsHoverCard")?.classList.contains("show")) return;
          const fullUrl = assetUrl(proj, bundle, rel, { v: ver });
          if (fullUrl) getInspector()?.preloadUrls?.([fullUrl], { immediate: true });
        }, 90);
      }
      const varCount = (it.variants || []).length;
      const stLbl = STATUS_LABEL[it.decision || "pending"] || it.decision || tr("pending");
      return `${thumb ? `<div class="fhc-img"><img src="${esc(thumb)}" alt=""></div>` : ""}
        <div class="fhc-meta">
          <div class="fhc-sub"><span class="dot ${bkt}"></span><span class="mono">${esc(it.isTechnicalPolish ? tr("technical") : it.id)}</span><span>· ${esc(stLbl)}</span>${varCount > 1 ? `<span>· ${varCount} var</span>` : ""}${!it.isTechnicalPolish && it.unread ? `<span style="color:var(--st-unread)">${tr("rNew", { value: it.round || 1 })}</span>` : ""}</div>
          <div class="fhc-title">${esc(it.title)}</div>
          ${it.surface || it.comment ? `<div class="fhc-desc">${esc(it.comment ? `“${it.comment}”` : it.surface)}</div>` : ""}
        </div>`;
    },
  });
  const designTrack = document.getElementById("designStripTrack");
  if (designTrack) {
    designTrack.onclick = (ev) => {
      const btn = ev.target?.closest?.("[data-design-idx]");
      if (!btn || !designTrack.contains(btn)) return;
      const nextIdx = Number(btn.dataset.designIdx);
      hideFsHoverCard();
      if (!ui.stripPinned.design) ui.stripOpen.design = false;
      ui.stripPeek.design = false;
      clearStripPeekTimer("design");
      if (nextIdx === ui.designIdx) { syncStripClasses("design"); return; }
      exitUpdatesQueue({ silent: true });
      const pickedId = m.items[nextIdx]?.id || null;
      ui.pinnedInFilter.design = null;
      flushActiveDesignAutoSave();
      resetItemState();
      const nextList = filteredItems(bundle, proj);
      const resolvedIdx = pickedId ? nextList.findIndex((x) => x.id === pickedId) : -1;
      ui.designIdx = resolvedIdx >= 0 ? resolvedIdx : Math.max(0, Math.min(nextList.length - 1, nextIdx));
      renderAll();
    };
  }
  bindStripDots("design", (nextIdx) => {
    if (nextIdx === ui.designIdx) return;
    exitUpdatesQueue({ silent: true });
    hideFsHoverCard();
    const pickedId = m.items[nextIdx]?.id || null;
    ui.pinnedInFilter.design = null;
    flushActiveDesignAutoSave();
    resetItemState();
    const nextList = filteredItems(bundle, proj);
    const resolvedIdx = pickedId ? nextList.findIndex((x) => x.id === pickedId) : -1;
    ui.designIdx = resolvedIdx >= 0 ? resolvedIdx : Math.max(0, Math.min(nextList.length - 1, nextIdx));
    renderAll();
  });
  document.getElementById("btnApproveTechCard")?.addEventListener("click", () => {
    decide(bundle.technicalPolishApproved ? "pending" : "approved").catch((e) => toast(e.message));
  });
  if (!item) return;
  if (item.isTechnicalPolish) {
    main.querySelectorAll("[data-nav]").forEach((b) => { b.onclick = () => gotoItem(Number(b.dataset.nav)); });
    main.querySelectorAll("[data-dec]").forEach((b) => {
      b.onclick = () => decide(b.dataset.dec).catch((e) => toast(e.message));
    });
    return;
  }

  // Bind <eyeball-inspector> events once per element instance
  const insp = getInspector();
  if (insp && !insp._studioBound) {
    insp._studioBound = true;
    insp.addEventListener("eyeball-change", (ev) => {
      const st = ev.detail?.state;
      const reason = ev.detail?.reason;
      if (!st) return;
      if (reason === "auto-panic-tick") {
        ui.show = st.show;
        syncShownSide();
        return;
      }
      const lensChosen = ["lens", "mosaic", "mosaic-mode", "mosaic-enter", "auto-panic-start"].includes(reason);
      if (reason !== "host-sync") {
        if (lensChosen || reason === "flip") markArenaExplicitLens();
        if (st.hasPair || lensChosen) ui.lens = st.lens;
        if (st.hasPair) ui.show = st.show;
      }
      if (lensChosen) safeSet("ls_lens", st.lens);
      if (reason === "auto-panic-start") {
        ui.autoPanicWanted = true;
        ui.autoPanicExplicit = true;
        ui.autoPanicHold = false;
      } else if (reason === "auto-panic-pause") {
        ui.autoPanicHold = true;
      } else if (reason === "auto-panic-stop" || (lensChosen && st.lens !== "panic")) {
        ui.autoPanicWanted = false;
      }
      if (reason === "columns") ui.columnsPreferred = st.columns;
      ui.overlayOpacity = st.overlayOpacity;
      ui.diffTolerance = st.diffTolerance;
      ui.cut = st.cut;
      ui.mosaicMode = st.mosaicMode;
      ui.columns = st.columns;
      ui.bands = st.bands;
      ui.zoom = st.zoom;
      ui.autoPanicActive = st.autoPanicActive;
      ui.autoPanicMs = st.autoPanicMs;
      if (lensChosen || reason === "param" || reason === "columns" || reason === "auto-panic-stop") saveViewerPrefs();
      if (reason === "param") {
        syncLensParam();
        return;
      }
      if (reason === "bands" && st.bands) {
        ensureActiveItemDetailHydrated();
      }
      if (reason === "bands" && !st.bands && ui.columnsPreferred && !st.columns) {
        insp.setState({ columns: true }, "columns-restored");
        return;
      }
      if (reason === "bands-unavailable") {
        toast(tr("noAlignmentDataForThisItem"));
      }
      if (reason === "image-loaded") consumeReturnPulse();
      if (reason === "image-loaded" && st.columnLayout?.shouldHint) {
        if (!ui.longHintShown && !ui.columns) {
          ui.longHintShown = true;
          ui.longHintVisible = true;
          setTimeout(() => {
            if (ui.longHintVisible) {
              ui.longHintVisible = false;
              syncDesignHud();
            }
          }, 4000);
        }
      }
      syncDesignHud();
    });
    insp.addEventListener("eyeball-pin", (ev) => {
      const { x, y, side } = ev.detail || {};
      ui.pendingPin = { x, y, side: side || "after" };
      ui.pinMode = false;
      ui.drawerOpen = true;
      renderAll();
      requestAnimationFrame(() => document.getElementById("designComment")?.focus({ preventScroll: true }));
    });
    insp.addEventListener("eyeball-command", (ev) => {
      const { command, delta, variantId } = ev.detail || {};
      if (command === "nav") gotoItem(delta);
      else if (command === "select-variant-id" && variantId) selectLocalVariant(variantId);
      else if (command === "arena-favorite" && variantId) toggleArenaFavorite(variantId);
      else if (command === "arena-eliminate" && variantId) toggleArenaEliminate(variantId);
    });
  }

  // Push current item & state into persistent inspector (resets camera automatically only when item identity changes)
  syncInspectorFromModel({ resetCamera: true });

  const showInteractive = Boolean(m.hasPreview && (!m.hasImage || ui.interactive));
  if (!showInteractive && item.unread && Number(item.round || 1) > 1) {
    const firstOpenPin = (m.anns || []).find((a) => a.status === "open" && a.pin);
    if (firstOpenPin) {
      const pulseKey = `${itemScopeKey(proj, bundle, item)}@r${item.round}`;
      if (!autoPulsedReturnKeys.has(pulseKey)) {
        autoPulsedReturnKeys.add(pulseKey);
        focusStagePin(firstOpenPin.pin, { annId: firstOpenPin.id, pulse: true, zoom: false });
      }
    }
  }

  // Lens radiogroup + roving tabindex arrow keys
  const lensSeg = document.getElementById("lensSeg");
  const lensBtns = [...(lensSeg?.querySelectorAll("[data-lens]") || [])];
  lensBtns.forEach((b, i) => {
    b.onclick = () => setLens(b.dataset.lens);
    b.onkeydown = (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const next = lensBtns[(i + (e.key === "ArrowRight" ? 1 : -1) + lensBtns.length) % lensBtns.length];
        next.focus();
        setLens(next.dataset.lens);
      }
    };
  });

  // Dock toolbar roving arrow keys
  const dock = document.getElementById("designDock");
  dock?.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const btns = [...dock.querySelectorAll("button:not(:disabled)")];
    const idx = btns.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    btns[(idx + (e.key === "ArrowRight" ? 1 : -1) + btns.length) % btns.length]?.focus();
  });

  // Eval signal inline disclosure + single 1px --eb-diff highlight box on hover/focus
  bindEvalInteraction(m);

  bindModifierWords();
  bindLensStrip();
  bindTopAbZone();
  bindVariantChips();
  bindGroupActionBar();
  bindBatchBar();
  bindNerdMetrics(item);

  const scopeKey = itemScopeKey(proj, bundle, item);
  main.querySelectorAll("[data-nav]").forEach((b) => { b.onclick = () => gotoItem(Number(b.dataset.nav)); });
  main.querySelectorAll("[data-dec]").forEach((b) => {
    b.onclick = () => decide(b.dataset.dec, { advance: b.dataset.dec === "approved" }).catch((e) => toast(e.message));
  });
  document.getElementById("btnAutoPanic")?.addEventListener("click", () => toggleAutoPanic());
  document.getElementById("btnToolZoom")?.addEventListener("click", () => { getInspector()?.toggleZoom?.(); });
  document.getElementById("btnToolCols")?.addEventListener("click", () => toggleColumns());
  document.getElementById("btnToolBands")?.addEventListener("click", () => { getInspector()?.toggleBands?.(); });
  document.getElementById("btnInteractiveToggle")?.addEventListener("click", () => { setToolsOpen(false); toggleInteractivePreview(); });
  document.querySelectorAll("[data-ivp]").forEach((b) => {
    b.onclick = () => {
      const vp = b.dataset.ivp;
      ui.interactiveViewport = vp;
      ui.interactiveViewportByItem[scopeKey] = vp;
      document.getElementById("interactiveWrap")?.setAttribute("data-vp", vp);
      document.querySelectorAll("[data-ivp]").forEach((x) => x.classList.toggle("on", x.dataset.ivp === vp));
    };
  });
  document.getElementById("btnReloadInteractive")?.addEventListener("click", () => {
    const f = document.getElementById("interactiveFrame");
    if (f) { const s = f.src; f.src = s; }
  });
  document.getElementById("btnInteractiveFullscreen")?.addEventListener("click", () => setInteractiveFullscreen(true));
  document.getElementById("btnExitInteractiveFs")?.addEventListener("click", () => setInteractiveFullscreen(false));
  document.querySelectorAll("#interactiveFsPill [data-fs-var]").forEach((b) => {
    b.onclick = () => selectLocalVariant(b.dataset.fsVar);
  });
  document.getElementById("btnFsAdjust")?.addEventListener("click", () => {
    setInteractiveFullscreen(false, { skipRender: true });
    requestAdjustAndComment().catch((e) => toast(e.message));
  });
  document.getElementById("btnFsVoice")?.addEventListener("click", () => {
    const btn = document.getElementById("btnFsVoice");
    const startProjId = proj.id;
    const startBundleId = bundle.id;
    const startItemId = item.id;
    startVoiceDictation(async (txt) => {
      if (!txt) return;
      const cur = item.comment ? `${item.comment}\n${txt}` : txt;
      ui.pinnedInFilter.design = { projId: proj.id, bundleId: bundle.id, itemId: item.id };
      const voicePayload = {
        itemId: item.id,
        variant: activeViewedVariant(item, proj, bundle),
        comment: cur,
        ...(item.decision === "approved" ? {} : { status: "needs_changes" }),
        ...(item.pairHash ? { expectedPairHash: item.pairHash } : {}),
        ...(item.round !== undefined && item.round !== null ? { expectedRound: item.round } : {}),
      };
      try {
        const res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", voicePayload);
        toast(tr("voiceNoteSaved"));
        if (res?.state) applyState(res.state, { force: true });
        else await refreshState();
      } catch (err) {
        if (err?.status === 409) {
          toast(tr("staleItemOnSave"));
          await refreshState();
          return;
        }
        throw err;
      }
    }, btn, {
      shouldStart: () => {
        if (ui.mode !== "design") return false;
        const liveProj = currentProject();
        if (!liveProj || liveProj.id !== startProjId) return false;
        const liveModel = designModel(liveProj);
        return liveModel.bundle?.id === startBundleId && liveModel.item?.id === startItemId;
      },
    });
  });
  document.getElementById("btnAdjust")?.addEventListener("click", () => requestAdjustAndComment().catch((e) => toast(e.message)));
  document.getElementById("btnInfo")?.addEventListener("click", () => setDrawer(!ui.drawerOpen));
  document.getElementById("btnCloseDrawer")?.addEventListener("click", () => setDrawer(false));
  document.getElementById("btnPin")?.addEventListener("click", () => { setToolsOpen(false); setPinMode(!ui.pinMode); });
  document.getElementById("btnDropPin")?.addEventListener("click", () => { ui.pendingPin = null; renderAll(); });
  document.getElementById("btnUndoDesign")?.addEventListener("click", () => undoLast("design"));
  const commentTa = document.getElementById("designComment");
  if (commentTa) {
    if (!Object.prototype.hasOwnProperty.call(commentTa.dataset, "focusBaseline")) {
      commentTa.dataset.focusBaseline = commentTa.value;
      commentTa.dataset.editedSinceFocus = "0";
    }
    commentTa.onfocus = () => {
      if (commentTa.dataset.preservingDom) return;
      commentTa.dataset.focusBaseline = commentTa.value;
      commentTa.dataset.editedSinceFocus = "0";
    };
    commentTa.oninput = (e) => {
      commentTa.dataset.editedSinceFocus = commentTa.value === (commentTa.dataset.focusBaseline ?? "") ? "0" : "1";
      scheduleDesignCommentAutoSave(e.target.value);
    };
    commentTa.onblur = () => {
      if (commentTa.dataset.preservingDom || commentTa.dataset.submittingEnter) return;
      flushDesignCommentAutoSave(proj, bundle, item);
    };
    commentTa.onkeydown = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        flushDesignCommentAutoSave(proj, bundle, item, { explicitText: commentTa.value, returnStatus: true }).then((status) => {
          if (status === "saved" || (status === "unchanged" && commentTa.value.trim())) toast(tr("saved"));
        });
        commentTa.dataset.submittingEnter = "1";
        commentTa.blur();
        delete commentTa.dataset.submittingEnter;
      }
    };
  }
  document.getElementById("btnVoiceDesign")?.addEventListener("click", () => startDesignVoiceDictation());
  document.getElementById("btnDictateDesignNote")?.addEventListener("click", () => startDesignVoiceDictation());
  document.querySelector("#drawer [data-compare-prev-round]")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!item?.previousRoundImage) return;
    stopAutoPanic();
    const alreadyPrev = activeAnchorId(item, proj, bundle) === PREV_ROUND_SLOT;
    ui.anchorByItem[scopeKey] = PREV_ROUND_SLOT;
    if (ui.viewedVariantByItem[scopeKey] === "before") {
      ui.viewedVariantByItem[scopeKey] = item.variants?.[0]?.id || "A";
    }
    if (ui.lens === "panic") {
      ui.show = alreadyPrev && ui.show === "before" ? "after" : "before";
    }
    syncInspectorFromModel({ resetCamera: false });
    announce(ui.show === "before" ? tr("viewing", { value: prevRoundLabelFor(item) }) : tr("viewingR", { value: item.round || 2 }));
  });
  document.querySelectorAll("#drawer [data-focus-return-pin]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      focusAnnotationPinOnStage(btn.dataset.focusReturnPin);
    };
  });
  document.querySelectorAll("#drawer [data-ann-focus-pin]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      focusAnnotationPinOnStage(btn.dataset.annFocusPin);
    };
  });
}
