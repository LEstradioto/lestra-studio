import { setDrawer } from "./controls.mjs";
import { arenaHideElimByKey, arenaOptimisticByKey, itemArenaState, variantDisplayLabel, itemScopeKey } from "./arena-state.mjs";
import { isRegression } from "../../core/buckets.mjs";
import { applyResultState, applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr, tCount as trCount } from "../../core/i18n.mjs";
// Design decisions: comment autosave, approve/adjust/reject, undo of each, and voice dictation into the comment.
/* ───────── Auto-save real-time + Undo (⌘Z) + sync de rascunhos locais ───────── */
import {
  STATUS_LABEL, announce, apiUrl, clearDraft, currentProject, getDraft, projPath, registerDraftBaseline, req, runtime,
  send, setDraft, syncDraftBadges, toast, ui,
} from "../../core/context.mjs";
import { pushUndo } from "../../core/undo.mjs";
import { isUpdatesQueueActive, stepUpdatesQueue } from "../../core/updates-queue.mjs";
import { triggerStripPeek } from "../../ui/filmstrip.mjs";
import { startVoiceDictation } from "../../ui/voice.mjs";
import { activeViewedVariant, allQueueItems, designModel, filteredItems, isInvalidCapture } from "./model.mjs";
import { resetItemState, syncInspectorFromModel } from "./stage.mjs";

const designAutoSaveTimers = new Map();

const designSaveSeq = new Map();

const decisionInFlight = new Set();

function setDecisionBusy(status, busy) {
  const sels = status === "needs_changes"
    ? ["#btnAdjust", "#btnFsAdjust"]
    : [`#designDock [data-dec="${status}"]`, `#interactiveFsPill [data-dec="${status}"]`];
  for (const sel of sels) {
    document.querySelectorAll(sel).forEach((btn) => {
      if (busy) btn.setAttribute("aria-busy", "true");
      else btn.removeAttribute("aria-busy");
    });
  }
}

function isNewerOrEqualState(nextState) {
  if (!nextState || typeof nextState !== "object") return false;
  for (const ref of [ui.state, ui.pendingState]) {
    if (!ref || typeof ref !== "object") continue;
    if (ref.serverInstanceId && nextState.serverInstanceId === ref.serverInstanceId &&
        Number.isFinite(ref.stateSeq) && Number.isFinite(nextState.stateSeq) &&
        nextState.stateSeq < ref.stateSeq) {
      return false;
    }
  }
  return true;
}

function setDesignSaveIndicator(mode, label) {
  const el = document.getElementById("designSaveState");
  if (!el) return;
  el.className = `save-state ${mode || ""}`.trim();
  el.textContent = label;
}

export function pushDesignUndo(entry) {
  if (!entry || !entry.projectId || !entry.bundleId) return;
  if (entry.kind === "group_decision") {
    if (!entry.groupId || !Array.isArray(entry.previousDecisions)) return;
  } else if (!entry.itemId) {
    return;
  }
  pushUndo({
    mode: "design",
    undo: () => undoDesignEntry(entry),
    // Rapid comment edits on one item coalesce within 6 seconds so Undo reverts the whole burst
    coalesceKey: entry.kind === "comment" ? `comment::${entry.projectId}::${entry.bundleId}::${entry.itemId}` : "",
  });
}

export async function flushDesignCommentAutoSave(proj, bundle, item, { keepalive = false, explicitText, recordUndo = true, returnStatus = false } = {}) {
  const result = (status) => (returnStatus ? status : status === "saved");
  if (!proj || !bundle || !item || item.isTechnicalPolish) return result("unchanged");
  const scopeKey = itemScopeKey(proj, bundle, item);
  const draftKey = `design:${scopeKey}`;
  clearTimeout(designAutoSaveTimers.get(scopeKey));
  designAutoSaveTimers.delete(scopeKey);

  const commentEl = document.getElementById("designComment");
  const domVal = commentEl && commentEl.dataset.itemKey === scopeKey ? commentEl.value : undefined;
  const text = explicitText !== undefined ? explicitText : (domVal !== undefined ? domVal : (getDraft(draftKey) ?? item.comment ?? ""));
  const prevComment = item.comment || "";
  const hasPin = Boolean(ui.pendingPin && text.trim());

  if (text === prevComment && !hasPin) {
    clearDraft(draftKey);
    return result("unchanged");
  }

  const seq = (designSaveSeq.get(scopeKey) || 0) + 1;
  designSaveSeq.set(scopeKey, seq);

  if (recordUndo && text !== prevComment) {
    pushDesignUndo({
      kind: "comment",
      projectId: proj.id,
      bundleId: bundle.id,
      itemId: item.id,
      prevStatus: item.decision || "pending",
      prevComment,
      prevVariant: item.selectedVariant || "A",
      pairHash: item.pairHash || null,
      round: item.round ?? null,
    });
  }

  setDesignSaveIndicator("saving", tr("saving"));
  // Comment-only saves intentionally omit `status` so typing while an agent pushes r2 can never re-affirm a stale approval.
  const payload = { itemId: item.id, comment: text };
  const url = apiUrl(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`));

  if (keepalive) {
    try {
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
        cache: "no-store",
      }).catch(() => {});
    } catch {}
    return result("saved");
  }

  try {
    const res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", payload);
    let pinRes = null;
    if (hasPin) {
      pinRes = await send(projPath(proj, "/annotations"), "POST", {
        targetType: "bundle_item",
        targetId: item.id,
        bundleId: bundle.id,
        text,
        pin: ui.pendingPin,
      });
      ui.pendingPin = null;
    }
    // Ignore stale response if user kept typing after this request started
    const latestEl = document.getElementById("designComment");
    const stillMatches = !latestEl || latestEl.dataset.itemKey !== scopeKey || latestEl.value === text;
    if (designSaveSeq.get(scopeKey) === seq && stillMatches) {
      item.comment = text;
      registerDraftBaseline(draftKey, text);
      clearDraft(draftKey);
      if (pinRes?.state) {
        applyState(pinRes.state, { force: true });
      } else if (res?.state && isNewerOrEqualState(res.state)) {
        ui.state = res.state;
        runtime.lastAppliedRevision = res.state.revision || "";
        if (ui.pendingState && ui.pendingState.revision === res.state.revision) {
          ui.pendingState = null;
        }
      }
      if (latestEl && latestEl.dataset.itemKey === scopeKey) {
        setDesignSaveIndicator("saved", tr("saved"));
      }
    }
    return result("saved");
  } catch (err) {
    setDesignSaveIndicator("err", tr("offlineSavedLocally"));
    return result("error");
  }
}

export function scheduleDesignCommentAutoSave(text) {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const { bundle, item } = designModel(proj);
  if (!bundle || !item || item.isTechnicalPolish) return;
  const scopeKey = itemScopeKey(proj, bundle, item);
  setDesignSaveIndicator("saving", tr("saving"));
  clearTimeout(designAutoSaveTimers.get(scopeKey));
  designAutoSaveTimers.set(
    scopeKey,
    setTimeout(() => {
      flushDesignCommentAutoSave(proj, bundle, item, { explicitText: text });
    }, 450)
  );
}

export function flushActiveDesignAutoSave({ keepalive = false } = {}) {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return Promise.resolve(false);
  const { bundle, item } = designModel(proj);
  if (!bundle || !item || item.isTechnicalPolish) return Promise.resolve(false);
  return flushDesignCommentAutoSave(proj, bundle, item, { keepalive });
}

async function undoDesignEntry(entry) {
  const proj = (ui.state?.projects || []).find((p) => p.id === entry.projectId);
  if (!proj) throw new Error(tr("couldNotUndo"));

  if (entry.kind === "group_decision") {
    for (const itemId of entry.appliedIds || []) {
      const sk = `${entry.projectId}::${entry.bundleId}::${itemId}`;
      clearTimeout(designAutoSaveTimers.get(sk));
      designAutoSaveTimers.delete(sk);
    }
    const restorePayload = {
      mode: "restore",
      appliedAt: entry.appliedAt,
      entries: (entry.previousDecisions || []).map((d) => ({
        ...d,
        expectedPairHash: entry.expectedHashes?.[d.itemId] ?? d.pairHash ?? null,
        expectedRound: entry.expectedRounds?.[d.itemId] ?? d.round ?? null,
      })),
    };
    let res;
    try {
      res = await send(projPath(proj, `/bundles/${encodeURIComponent(entry.bundleId)}/group-decision`), "POST", restorePayload);
    } catch (err) {
      if (err?.status === 409) {
        const conflictMsg = tr("groupUndoConflict");
        toast(conflictMsg);
        announce(conflictMsg, { immediate: true });
        await refreshState();
        return false;
      }
      throw err;
    }
    const restoredIds = Array.isArray(res?.restoredIds) && res.restoredIds.length
      ? res.restoredIds.map(String)
      : (entry.appliedIds || []).map(String);
    const firstId = restoredIds[0] || "";
    ui.projectId = entry.projectId;
    ui.mode = "design";
    ui.bundleId = entry.bundleId;
    ui.pinnedInFilter.design = null;
    resetItemState();
    const applyTarget = () => {
      const p = currentProject();
      const m = p ? designModel(p) : null;
      if (!m || !firstId) return;
      let idx = m.items.findIndex((i) => i.id === firstId);
      if (idx < 0) {
        const all = allQueueItems(m.bundle);
        if (all.some((i) => i.id === firstId)) {
          ui.bucketFilter.design = "active";
          ui.filter = { surface: "all", status: "active", q: "" };
          let nextItems = filteredItems(m.bundle, p);
          idx = nextItems.findIndex((i) => i.id === firstId);
          if (idx < 0) {
            ui.bucketFilter.design = "all";
            ui.filter = { surface: "all", status: "all", q: "" };
            nextItems = filteredItems(m.bundle, p);
            idx = nextItems.findIndex((i) => i.id === firstId);
          }
        }
      }
      if (idx >= 0) ui.designIdx = idx;
    };
    if (res?.state) applyState(res.state, { force: true, beforeRender: applyTarget });
    else await refreshState(applyTarget);
    const n = restoredIds.length;
    const undoMsg = tr("groupUndone", { first: n, second: n === 1 ? tr("screen") : tr("screens") });
    toast(undoMsg);
    announce(undoMsg, { immediate: true });
    return;
  }

  const scopeKey = `${entry.projectId}::${entry.bundleId}::${entry.itemId}`;
  clearTimeout(designAutoSaveTimers.get(scopeKey));
  designAutoSaveTimers.delete(scopeKey);
  clearDraft(`design:${scopeKey}`);

  const payload = entry.isTechnicalPolish
    ? { itemId: "__technical_polish__", approved: Boolean(entry.prevApproved) }
    : entry.kind === "comment"
      ? {
          itemId: entry.itemId,
          comment: entry.prevComment ?? "",
        }
      : {
          itemId: entry.itemId,
          status: entry.prevStatus || "pending",
          comment: entry.prevComment ?? "",
          ...(entry.prevVariant && entry.prevStatus === "approved" ? { variant: entry.prevVariant } : {}),
          ...(entry.prevArena
            ? { arena: entry.prevArena }
            : entry.hadArenaNoneChosen
              ? { arena: { noneChosen: Boolean(entry.prevNoneChosen) } }
              : {}),
          ...(entry.pairHash ? { expectedPairHash: entry.pairHash } : {}),
          ...(entry.round !== undefined && entry.round !== null ? { expectedRound: entry.round } : {}),
        };

  let res;
  try {
    res = await send(projPath(proj, `/bundles/${encodeURIComponent(entry.bundleId)}/decision`), "POST", payload);
  } catch (err) {
    if (err?.status === 409) {
      toast(tr("theAgentUpdatedThisItemCouldNot"));
      announce(tr("theAgentUpdatedThisItemUndoCanceled"), { immediate: true });
      await refreshState();
      return false;
    }
    throw err;
  }
  if (entry.prevArena || entry.hadArenaNoneChosen) {
    const nextProj = (res?.state?.projects || []).find((p) => p.id === entry.projectId);
    const nextBundle = nextProj?.bundles?.find((b) => b.id === entry.bundleId);
    const nextItem = nextBundle?.items?.find((i) => i.id === entry.itemId);
    if (nextItem?.arena && typeof nextItem.arena === "object") {
      arenaOptimisticByKey.delete(scopeKey);
    } else if (entry.prevArena) {
      arenaOptimisticByKey.set(scopeKey, { ...entry.prevArena });
    } else {
      const prevOpt = arenaOptimisticByKey.get(scopeKey) || {};
      arenaOptimisticByKey.set(scopeKey, { ...prevOpt, noneChosen: Boolean(entry.prevNoneChosen) });
    }
  }
  const activeTa = document.getElementById("designComment");
  if (activeTa) {
    if (activeTa.dataset.itemKey === scopeKey) {
      activeTa.value = entry.prevComment ?? "";
      activeTa.dataset.focusBaseline = activeTa.value;
      activeTa.dataset.editedSinceFocus = "0";
    }
    if (document.activeElement === activeTa) {
      activeTa.blur();
    }
  }
  ui.projectId = entry.projectId;
  ui.mode = "design";
  ui.bundleId = entry.bundleId;
  const applyTarget = () => {
    const p = currentProject();
    const m = p ? designModel(p) : null;
    const idx = m?.items?.findIndex((i) => i.id === entry.itemId) ?? -1;
    if (idx >= 0) ui.designIdx = idx;
  };
  if (res?.state) applyState(res.state, { force: true, beforeRender: applyTarget });
  else await refreshState(applyTarget);
  toast(tr("undoneItem", { value: entry.itemId }));
  announce(tr("undone", { value: entry.itemId }), { immediate: true });
}

// Sincroniza automaticamente rascunhos design:* presos no localStorage que ainda não foram gravados no servidor
export async function syncPendingDesignDraftsToServer() {
  if (!ui.state?.projects?.length) return;
  let synced = 0;
  for (const key of Object.keys(ui.drafts)) {
    if (!key.startsWith("design:")) continue;
    const text = String(ui.drafts[key] || "");
    if (!text.trim()) continue;
    const parts = key.slice("design:".length).split("::");
    if (parts.length !== 3) continue;
    const [projId, bundleId, itemId] = parts;
    const proj = ui.state.projects.find((p) => p.id === projId);
    const bundle = proj?.bundles?.find((b) => b.id === bundleId);
    const item = bundle?.items?.find((i) => i.id === itemId);
    if (!proj || !bundle || !item) continue;
    if (String(item.comment || "").trim()) continue; // Server already has a comment; do not overwrite silently
    try {
      const res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", {
        itemId: item.id,
        comment: text,
      });
      item.comment = text;
      registerDraftBaseline(key, text);
      clearDraft(key);
      if (res?.state && isNewerOrEqualState(res.state)) {
        ui.state = res.state;
        runtime.lastAppliedRevision = res.state.revision || "";
      }
      synced += 1;
    } catch {}
  }
  if (synced > 0) {
    toast(trCount("autoSavedPendingNote", { count: synced }));
    renderAll();
  }
}

export async function decide(status, {
  advance = false, comment, focusComment = false, preserveDraft = false, quiet = false,
  expectedDecision, omitComment = false, preservePendingPin = false, silentConflict = false,
} = {}) {
  if (ui.mode !== "design") return;
  const proj = currentProject();
  const m = designModel(proj);
  const { bundle, item, evalSignal } = m;
  if (!bundle || !item) return;
  const clickedStatus = status;
  if (item.isTechnicalPolish) {
    if (status === "approved" || status === "pending") {
      const lockKey = `${proj.id}::${bundle.id}::__technical_polish__`;
      if (decisionInFlight.has(lockKey)) return;
      decisionInFlight.add(lockKey);
      setDecisionBusy(clickedStatus, true);
      try {
        const approved = status === "approved" ? !bundle.technicalPolishApproved : false;
        pushDesignUndo({
          kind: "decision",
          isTechnicalPolish: true,
          projectId: proj.id,
          bundleId: bundle.id,
          itemId: "__technical_polish__",
          prevApproved: Boolean(bundle.technicalPolishApproved),
        });
        const res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", { itemId: "__technical_polish__", approved });
        const msg = approved ? tr("technicalPolishApproved") : tr("technicalPolishReopened");
        toast(msg);
        announce(msg, { immediate: true });
        await applyResultState(res, {
          beforeRender: () => {
            const idx = designModel(currentProject()).items.findIndex((i) => i.id === "__technical_polish__");
            if (idx >= 0) ui.designIdx = idx;
          },
        });
      } finally {
        decisionInFlight.delete(lockKey);
        setDecisionBusy(clickedStatus, false);
      }
    } else {
      toast(tr("technicalPolishSupportsApproveAOrReopen"));
    }
    return;
  }
  const scopeKey = itemScopeKey(proj, bundle, item);
  if (decisionInFlight.has(scopeKey)) return;
  clearTimeout(designAutoSaveTimers.get(scopeKey));
  designAutoSaveTimers.delete(scopeKey);
  const draftKey = `design:${scopeKey}`;
  const commentEl = document.getElementById("designComment");
  const domComment = commentEl && commentEl.dataset.itemKey === scopeKey ? commentEl.value : undefined;
  const text = comment ?? domComment ?? getDraft(draftKey) ?? item.comment ?? "";
  const viewed = activeViewedVariant(item, proj, bundle);
  const arena = itemArenaState(bundle, item, proj);
  if ((status === "rejected" || status === "needs_changes") && item.decision === status) {
    status = "pending";
    advance = false;
  }
  const payload = omitComment ? { itemId: item.id, status } : { itemId: item.id, status, comment: text };
  if (item.pairHash) payload.expectedPairHash = item.pairHash;
  if (item.round !== undefined && item.round !== null) payload.expectedRound = item.round;
  if (expectedDecision !== undefined) payload.expectedDecision = expectedDecision;
  if (arena?.noneChosen && status !== "rejected") {
    payload.arena = { noneChosen: false };
  }
  let approvedLabel = "";
  if (status === "approved") {
    const vs = item.variants || [];
    const currentApprovedVariant = item.selectedVariant || vs[0]?.id || null;
    if (item.decision === "approved" && (vs.length < 2 || viewed === currentApprovedVariant)) {
      status = "pending";
      payload.status = "pending";
      advance = false;
    }
  }
  if (status === "approved") {
    if (isInvalidCapture(item)) {
      const invalidMsg = tr("invalidCaptureBeforeApproval");
      toast(invalidMsg);
      announce(invalidMsg, { immediate: true });
      return;
    }
    let approveVariant = viewed;
    if (approveVariant === "before") {
      if (arena?.favorite && !arena.eliminated.has(arena.favorite)) {
        approveVariant = arena.favorite;
      } else {
        toast(tr("selectAVariantToApproveBeforeIs"));
        announce(tr("selectAVariantToApprove"), { immediate: true });
        return;
      }
    }
    const vs = item.variants || [];
    if (arena && approveVariant && arena.eliminated.has(approveVariant)) {
      const liveVariant = (arena.favorite && !arena.eliminated.has(arena.favorite) ? arena.favorite : null)
        || vs.find((v) => !arena.eliminated.has(v.id))?.id
        || null;
      if (liveVariant) {
        const isHidden = Boolean(arenaHideElimByKey.get(scopeKey));
        ui.viewedVariantByItem[scopeKey] = liveVariant;
        syncInspectorFromModel({ resetCamera: false });
        const blockedMsg = isHidden
          ? tr("selectVisibleProposal")
          : tr("restoreEliminatedProposal");
        toast(blockedMsg);
        announce(blockedMsg, { immediate: true });
        return;
      }
    }
    if (approveVariant) {
      payload.variant = approveVariant;
      if (vs.length > 1) {
        const vIdx = vs.findIndex((v) => v.id === approveVariant);
        if (vIdx >= 0) approvedLabel = variantDisplayLabel(item, vs[vIdx], vIdx, Boolean(arena?.blind));
      }
    }
  }
  const advanceInQueue = Boolean(advance && status !== "pending" && isUpdatesQueueActive());
  const nextId = (advance && !advanceInQueue) ? m.items[ui.designIdx + 1]?.id : item.id;
  const undoEntry = {
    kind: "decision",
    projectId: proj.id,
    bundleId: bundle.id,
    itemId: item.id,
    prevStatus: item.decision || "pending",
    prevComment: item.comment || "",
    prevVariant: item.selectedVariant || "A",
    ...(arena ? {
      prevArena: {
        eliminated: [...arena.eliminated],
        favorite: arena.favorite ?? null,
        blind: Boolean(arena.blind),
        noneChosen: Boolean(arena.noneChosen),
      },
      prevNoneChosen: Boolean(arena.noneChosen),
      hadArenaNoneChosen: true,
    } : {}),
    pairHash: item.pairHash || null,
    round: item.round ?? null,
  };

  const prevPin = ui.pinnedInFilter.design;
  if (!advance) {
    // Pin before POST so an arriving SSE snapshot cannot briefly swap the active item out of a filtered queue.
    ui.pinnedInFilter.design = { projId: proj.id, bundleId: bundle.id, itemId: item.id };
  }

  decisionInFlight.add(scopeKey);
  setDecisionBusy(clickedStatus, true);
  let res;
  let finalRes;
  try {
    try {
      res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", payload);
    } catch (err) {
      ui.pinnedInFilter.design = prevPin;
      if (err?.status === 409) {
        if (silentConflict) {
          await refreshState(null, { force: !ui.recording });
          return;
        }
        const conflictMsg = err?.code === "INVALID_CAPTURE"
          ? tr("invalidCaptureBeforeApproval")
          : err?.code === "STALE_ITEM"
            ? tr("staleItemOnDecision")
            : tr("staleItemOnDecision");
        toast(conflictMsg);
        announce(conflictMsg, { immediate: true });
        await refreshState(null, { force: true });
        return;
      }
      throw err;
    }

    if (arena?.noneChosen && status !== "rejected") {
      const nextProj = (res?.state?.projects || []).find((p) => p.id === proj.id);
      const nextBundle = nextProj?.bundles?.find((b) => b.id === bundle.id);
      const nextItem = nextBundle?.items?.find((i) => i.id === item.id);
      if (nextItem?.arena && typeof nextItem.arena === "object") {
        arenaOptimisticByKey.delete(scopeKey);
      } else {
        const prevOpt = arenaOptimisticByKey.get(scopeKey) || {};
        arenaOptimisticByKey.set(scopeKey, { ...prevOpt, noneChosen: false });
      }
    }

    if (advance) {
      ui.pinnedInFilter.design = null;
    }
    pushDesignUndo(undoEntry);
    finalRes = res;
    if (!preservePendingPin && ui.pendingPin && text.trim()) {
      const pinRes = await send(projPath(proj, "/annotations"), "POST", { targetType: "bundle_item", targetId: item.id, bundleId: bundle.id, text, pin: ui.pendingPin });
      if (pinRes?.state) finalRes = pinRes;
    }
    if (!preserveDraft) clearDraft(draftKey);
    if (advance) resetItemState();
    else if (!preservePendingPin) ui.pendingPin = null;

    let msg = STATUS_LABEL[status] || status;
    if (status === "approved" && approvedLabel) {
      msg = evalSignal?.alertsCount > 0
        ? tr("approvedAlert", { approvedLabel, second: evalSignal.alertsCount, third: evalSignal.alertsCount > 1 ? "s" : "" })
        : tr("approvedVariant", { approvedLabel });
    } else if (status === "approved" && evalSignal?.alertsCount > 0) {
      msg = tr("approvedWithAlert", { first: evalSignal.alertsCount, second: evalSignal.alertsCount > 1 ? "s" : "" });
    }
    if (!quiet || (status === "approved" && (evalSignal?.alertsCount > 0 || Boolean(approvedLabel))) || status === "rejected") {
      toast(status === "rejected" ? tr("rejectedZToUndo") : msg);
    }
    announce(msg, { immediate: true });

    await applyResultState(finalRes, {
      beforeRender: () => {
        const { items } = designModel(currentProject());
        const idx = nextId ? items.findIndex((i) => i.id === nextId) : -1;
        if (idx >= 0) ui.designIdx = idx;
        // Deciding the last diff of a regression run opens its new captures; start those from the top.
        else if (advance && isRegression(bundle) && !items.some((i) => i.id === item.id)) ui.designIdx = 0;
      },
    });
  } finally {
    decisionInFlight.delete(scopeKey);
    setDecisionBusy(clickedStatus, false);
  }
  if (advanceInQueue) {
    stepUpdatesQueue(1);
    return;
  }
  if (advance) triggerStripPeek("design");
  if (focusComment) {
    requestAnimationFrame(() => {
      const ta = document.getElementById("designComment");
      if (ta) {
        ta.focus({ preventScroll: true });
        try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch {}
      }
    });
  }
}

export async function requestAdjustAndComment({ quiet = false } = {}) {
  if (ui.mode !== "design") return;
  const proj = currentProject();
  const { bundle, item } = designModel(proj);
  if (!bundle || !item || item.isTechnicalPolish) return;
  if (item.decision === "needs_changes") {
    await decide("pending", { advance: false, preserveDraft: true, quiet });
    return;
  }
  setDrawer(true, true, { instant: quiet });
  await decide("needs_changes", { advance: false, focusComment: true, preserveDraft: true, quiet });
}

export async function decideNone() {
  if (ui.mode !== "design") return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  const { bundle, item } = m || {};
  if (!bundle || !item || item.isTechnicalPolish || (item.variants?.length || 0) < 2) return;
  const scopeKey = itemScopeKey(proj, bundle, item);
  if (decisionInFlight.has(scopeKey)) return;
  clearTimeout(designAutoSaveTimers.get(scopeKey));
  designAutoSaveTimers.delete(scopeKey);
  const draftKey = `design:${scopeKey}`;
  const commentEl = document.getElementById("designComment");
  const domComment = commentEl && commentEl.dataset.itemKey === scopeKey ? commentEl.value : undefined;
  const text = domComment ?? getDraft(draftKey) ?? item.comment ?? "";
  const arena = itemArenaState(bundle, item, proj);

  const payload = {
    itemId: item.id,
    status: "rejected",
    comment: text,
    arena: { noneChosen: true },
  };
  if (item.pairHash) payload.expectedPairHash = item.pairHash;
  if (item.round !== undefined && item.round !== null) payload.expectedRound = item.round;

  const undoEntry = {
    kind: "decision",
    projectId: proj.id,
    bundleId: bundle.id,
    itemId: item.id,
    prevStatus: item.decision || "pending",
    prevComment: item.comment || "",
    prevVariant: item.selectedVariant || "A",
    ...(arena ? {
      prevArena: {
        eliminated: [...arena.eliminated],
        favorite: arena.favorite ?? null,
        blind: Boolean(arena.blind),
        noneChosen: Boolean(arena.noneChosen),
      },
    } : {}),
    prevNoneChosen: Boolean(arena?.noneChosen),
    hadArenaNoneChosen: true,
    pairHash: item.pairHash || null,
    round: item.round ?? null,
  };

  const prevPin = ui.pinnedInFilter.design;
  const prevOpt = arenaOptimisticByKey.has(scopeKey) ? arenaOptimisticByKey.get(scopeKey) : undefined;
  ui.pinnedInFilter.design = { projId: proj.id, bundleId: bundle.id, itemId: item.id };
  arenaOptimisticByKey.set(scopeKey, {
    eliminated: [...(arena?.eliminated || [])],
    favorite: null,
    blind: Boolean(arena?.blind),
    noneChosen: true,
  });

  decisionInFlight.add(scopeKey);
  let res;
  let finalRes;
  try {
    try {
      res = await send(projPath(proj, `/bundles/${encodeURIComponent(bundle.id)}/decision`), "POST", payload);
    } catch (err) {
      ui.pinnedInFilter.design = prevPin;
      if (prevOpt === undefined) arenaOptimisticByKey.delete(scopeKey);
      else arenaOptimisticByKey.set(scopeKey, prevOpt);
      if (err?.status === 409) {
        const conflictMsg = tr("staleItemOnDecision");
        toast(conflictMsg);
        announce(conflictMsg, { immediate: true });
        await refreshState(null, { force: true });
        return;
      }
      throw err;
    }

    const nextProj = (res?.state?.projects || []).find((p) => p.id === proj.id);
    const nextBundle = nextProj?.bundles?.find((b) => b.id === bundle.id);
    const nextItem = nextBundle?.items?.find((i) => i.id === item.id);
    if (nextItem?.arena && typeof nextItem.arena === "object") {
      arenaOptimisticByKey.delete(scopeKey);
    }

    pushDesignUndo(undoEntry);
    finalRes = res;
    if (ui.pendingPin && text.trim()) {
      const pinRes = await send(projPath(proj, "/annotations"), "POST", { targetType: "bundle_item", targetId: item.id, bundleId: bundle.id, text, pin: ui.pendingPin });
      if (pinRes?.state) finalRes = pinRes;
    }
    clearDraft(draftKey);
    ui.pendingPin = null;

    const msg = tr("noProposalSelectedZToUndo");
    toast(msg);
    announce(tr("noProposalSelected"), { immediate: true });

    await applyResultState(finalRes, {
      beforeRender: () => {
        const idx = designModel(currentProject()).items.findIndex((i) => i.id === item.id);
        if (idx >= 0) ui.designIdx = idx;
      },
    });
  } finally {
    decisionInFlight.delete(scopeKey);
  }
}

function findDesignTarget(state, projId, bundleId, itemId) {
  const proj = (state?.projects || []).find((p) => p.id === projId) || null;
  const bundle = (proj?.bundles || []).find((b) => b.id === bundleId) || null;
  const item = (bundle?.items || []).find((i) => i.id === itemId) || null;
  return { proj, bundle, item };
}

export function startDesignVoiceDictation() {
  if (ui.mode !== "design") return;
  if (ui.rec?.active || ui.rec?.starting) {
    toast(tr("voiceRecordingAlreadyInProgress"));
    return;
  }
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }
  const proj = currentProject();
  const { bundle, item } = designModel(proj);
  if (!bundle || !item || item.isTechnicalPolish) return;
  const startProjId = proj.id;
  const startBundleId = bundle.id;
  const startItemId = item.id;
  const scopeKey = itemScopeKey(proj, bundle, item);
  const designDraftKey = `design:${scopeKey}`;
  let adjustPromise = null;
  setDrawer(true, false);
  const drawerBtn = document.getElementById("btnDictateDesignNote");
  const dockBtn = document.getElementById("btnVoiceDesign");
  startVoiceDictation(async (txt) => {
    const clean = String(txt || "").trim();
    if (!clean) return;
    if (adjustPromise) {
      try { await adjustPromise; } catch {}
    }
    const freshState = await req("/api/state").catch(() => null);
    const latestState = freshState || ui.pendingState || ui.state;
    const found = findDesignTarget(latestState, startProjId, startBundleId, startItemId);
    const targetProj = found.proj || currentProject() || proj;
    const targetBundle = found.bundle || bundle;
    const targetItem = found.item || item;
    const ta = document.getElementById("designComment");
    const taMatches = Boolean(ta && ta.dataset.itemKey === scopeKey);
    const localEdited = Boolean(taMatches && ta.dataset.editedSinceFocus === "1");
    const focusBaseline = taMatches ? (ta.dataset.focusBaseline ?? "") : (item.comment ?? "");
    const localVal = taMatches ? ta.value : (getDraft(designDraftKey) ?? "");
    const serverComment = String(targetItem?.comment ?? "");
    let baseVal;
    if (!localEdited) {
      baseVal = serverComment.trim() || localVal.trim();
    } else if (serverComment.trim() && serverComment.trim() !== focusBaseline.trim() && !localVal.includes(serverComment.trim())) {
      baseVal = `${serverComment.trim()} ${localVal.trim()}`.trim();
    } else {
      baseVal = localVal.trim();
    }
    const nextVal = [baseVal, clean].filter(Boolean).join(" ");
    setDraft(designDraftKey, nextVal, serverComment);
    if (taMatches) {
      ta.value = nextVal;
      ta.dataset.focusBaseline = nextVal;
      ta.dataset.editedSinceFocus = "0";
      ta.focus({ preventScroll: true });
      try { ta.setSelectionRange(nextVal.length, nextVal.length); } catch {}
    }
    syncDraftBadges();
    const stEl = document.getElementById("designVoiceStatus");
    if (stEl) {
      stEl.textContent = tr("transcribed");
      stEl.hidden = false;
      clearTimeout(stEl._t);
      stEl._t = setTimeout(() => { if (document.contains(stEl)) stEl.hidden = true; }, 3500);
    }
    const saveStatus = await flushDesignCommentAutoSave(targetProj, targetBundle, targetItem, { explicitText: nextVal, returnStatus: true });
    if (saveStatus !== "error") {
      if (ui.state && !ui.recording) applyState(ui.state, { force: true });
      toast(tr("transcriptSavedInTheNote"));
      announce(tr("transcriptSavedInTheNote"), { immediate: true });
    }
  }, drawerBtn || dockBtn, {
    mirrorBtns: drawerBtn && dockBtn ? [dockBtn] : [],
    shouldStart: () => {
      if (ui.mode !== "design") return false;
      const liveProj = currentProject();
      if (!liveProj || liveProj.id !== startProjId) return false;
      const liveModel = designModel(liveProj);
      return liveModel.bundle?.id === startBundleId && liveModel.item?.id === startItemId;
    },
    onRecordingStarted: () => {
      if (ui.mode !== "design") return;
      const liveProj = currentProject();
      if (!liveProj || liveProj.id !== startProjId) return;
      const liveModel = designModel(liveProj);
      if (liveModel.bundle?.id !== startBundleId || liveModel.item?.id !== startItemId) return;
      const latestItem = findDesignTarget(ui.pendingState || ui.state, startProjId, startBundleId, startItemId).item || liveModel.item;
      if ((latestItem?.decision || "pending") !== "pending") return;
      adjustPromise = decide("needs_changes", {
        advance: false,
        focusComment: false,
        preserveDraft: true,
        quiet: true,
        expectedDecision: "pending",
        omitComment: true,
        preservePendingPin: true,
        silentConflict: true,
      }).catch((err) => toast(err.message));
    },
  });
}
