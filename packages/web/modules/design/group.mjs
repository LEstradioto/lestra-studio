import { resetItemState } from "./stage.mjs";
import { bucketOf } from "../../core/buckets.mjs";
import { applyState, refreshState, renderAll } from "../../core/runtime.mjs";
import { groupMembersOpen, setGroupMembersOpen } from "./controls.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Verified batch group: member exclusions, the group action bar and applying one decision to the group.
import { STATUS_LABEL, announce, currentProject, esc, projPath, send, toast, ui } from "../../core/context.mjs";
import { triggerStripPeek } from "../../ui/filmstrip.mjs";
import { ic } from "../../ui/icons.mjs";
import { flushActiveDesignAutoSave, pushDesignUndo } from "./decisions.mjs";
import { allQueueItems, designModel, filteredItems, isInvalidCapture } from "./model.mjs";

const groupExcludedByKey = new Map();

let lastGroupBundleScope = "";

let groupActionBusy = false;

function groupStateKey(bundle, group) {
  return `${bundle?.id || ""}::${group?.id || ""}`;
}

function getGroupExcludedSet(bundle, group, members = []) {
  const key = groupStateKey(bundle, group);
  let set = groupExcludedByKey.get(key);
  if (!set) {
    set = new Set();
    // Preserve explicit prior rejections / change requests by leaving them unchecked by default (reviewer can still opt them in).
    for (const m of members) {
      if (m && (m.decision === "rejected" || m.decision === "needs_changes")) {
        set.add(m.id);
      }
    }
    groupExcludedByKey.set(key, set);
  }
  return set;
}

export function resetGroupBundleState(scope = "") {
  if (scope && scope === lastGroupBundleScope) return;
  lastGroupBundleScope = scope;
  groupExcludedByKey.clear();
  setGroupMembersOpen(false);
}

export function verifiedGroupForItem(bundle, item) {
  if (!bundle || !item || item.isTechnicalPolish || item.unchanged || isInvalidCapture(item)) return null;
  const groups = Array.isArray(bundle.chromeGroups) ? bundle.chromeGroups : [];
  if (!groups.length) return null;
  const byId = new Map();
  for (const it of bundle.items || []) {
    if (!it || it.isTechnicalPolish || it.unchanged || isInvalidCapture(it)) continue;
    byId.set(it.id, it);
  }
  for (const g of groups) {
    if (!g || g.verified !== true || !Array.isArray(g.itemIds) || !g.itemIds.includes(item.id)) continue;
    const seen = new Set();
    const members = [];
    for (const rawId of g.itemIds) {
      const id = String(rawId);
      if (seen.has(id)) continue;
      seen.add(id);
      const member = byId.get(id);
      if (member) members.push(member);
    }
    if (members.length >= 2 && seen.has(item.id)) {
      return { group: g, members };
    }
  }
  return null;
}

function groupDisplayLabel(group) {
  const raw = String(group?.label || "").trim();
  if (!raw || /^chrome[-_\s]?group/i.test(raw) || raw === group?.id) return tr("identicalChange");
  const vp = String(group?.viewport || "").trim();
  if (vp) {
    const stripped = raw.replace(new RegExp(`\\s*[·\\p{Dash_Punctuation}]\\s*${vp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "iu"), "").trim();
    if (stripped) return stripped;
  }
  return raw;
}

function groupActionBarRenderKey(bundle, item, group, members, excluded) {
  const memSig = members.map((it) => `${it.id}:${excluded.has(it.id) ? 0 : 1}:${it.decision || "pending"}`).join(",");
  return `${bundle?.id || ""}|${item?.id || ""}|${group?.id || ""}|${groupMembersOpen ? 1 : 0}|${groupActionBusy ? 1 : 0}|${memSig}`;
}

export function groupActionBarHtml(m, proj) {
  const { bundle, item } = m;
  const vg = verifiedGroupForItem(bundle, item);
  if (!vg) return "";
  const { group, members } = vg;
  const excluded = getGroupExcludedSet(bundle, group, members);
  const selected = members.filter((it) => !excluded.has(it.id));
  const label = groupDisplayLabel(group);
  const vp = String(group.viewport || "").trim();
  const disabled = selected.length === 0 || groupActionBusy;
  const renderKey = groupActionBarRenderKey(bundle, item, group, members, excluded);
  const popRows = members.map((member) => {
    const isSelected = !excluded.has(member.id);
    const isCur = member.id === item.id;
    const bkt = bucketOf("design", member, { proj, bundle });
    const stLbl = STATUS_LABEL[member.decision || "pending"] || member.decision || tr("pending");
    const titleText = member.title || member.id;
    const showIdSub = Boolean(member.title && member.title !== member.id);
    return `<div class="group-pop-row ${isCur ? "is-cur" : ""} ${isSelected ? "" : "is-excluded"}">
      <label class="group-pop-check" title="${isSelected ? tr("excludeFromThisBatch") : tr("includeInThisBatch")}">
        <input type="checkbox" data-grp-toggle="${esc(member.id)}" ${isSelected ? "checked" : ""} aria-label="${esc(tr("include", { titleText }))}">
      </label>
      <button type="button" class="group-pop-jump" data-grp-jump="${esc(member.id)}" title="${esc(`${member.id} · ${titleText} (${stLbl})`)}">
        <span class="dot ${esc(bkt)}" aria-hidden="true"></span>
        <span class="gp-title">${esc(titleText)}</span>
        ${showIdSub ? `<span class="gp-id">${esc(member.id)}</span>` : ""}
      </button>
    </div>`;
  }).join("");

  return `<div class="group-bar" id="groupActionBar" data-render-key="${esc(renderKey)}" role="region" aria-label="${tr("verifiedGroupAction")}">
    <div class="group-pop ${groupMembersOpen ? "open" : ""}" id="groupMembersPop" role="dialog" aria-label="${tr("groupScreens")}">
      <div class="group-pop-head">
        <span class="lbl">${tr("identicalScreens", { first: selected.length, second: members.length })}</span>
        <span class="muted" style="font:500 10.5px var(--mono)">${tr("clickANameToJump")}</span>
      </div>
      <div class="group-pop-list">${popRows}</div>
    </div>
    <span class="grp-ident" title="${esc(group.label || tr("identicalChange"))}">
      <span class="grp-dot" aria-hidden="true"></span>
      <span class="grp-label">${esc(label)}</span>
      ${vp ? `<span class="grp-vp">${esc(vp)}</span>` : ""}
    </span>
    <span class="grp-sep" aria-hidden="true"></span>
    <button type="button" id="btnGroupMembers" class="grp-picker-btn ${groupMembersOpen ? "on" : ""}" aria-expanded="${groupMembersOpen}" aria-haspopup="dialog" aria-controls="groupMembersPop" title="${tr("chooseOrInspectGroupScreens")}">${tr("groupScreensSelected", { first: selected.length, second: members.length })}</button>
    <button type="button" id="btnGroupApprove" class="grp-act ok" ${disabled ? "disabled" : ""} title="${tr("approveTheSameChangeOnAllSelected", { value: selected.length })}">${ic("check")}<span>${tr("acceptOn", { value: selected.length })}</span></button>
    <button type="button" id="btnGroupAdjust" class="grp-act warn" ${disabled ? "disabled" : ""} title="${tr("requestChangesOnAllSelectedScreens", { value: selected.length })}">${ic("pencil")}<span>${tr("adjustSelected", { value: selected.length })}</span></button>
  </div>`;
}

export function syncGroupActionBar() {
  const proj = currentProject();
  if (!proj || ui.mode !== "design") return;
  const m = designModel(proj);
  const existing = document.getElementById("groupActionBar");
  const vg = m.item ? verifiedGroupForItem(m.bundle, m.item) : null;
  if (!vg) {
    setGroupMembersOpen(false);
    if (existing) existing.remove();
    return;
  }
  const excluded = getGroupExcludedSet(m.bundle, vg.group, vg.members);
  const renderKey = groupActionBarRenderKey(m.bundle, m.item, vg.group, vg.members, excluded);
  if (existing && existing.dataset.renderKey === renderKey) return;
  const nextHtml = groupActionBarHtml(m, proj);
  if (!nextHtml) {
    setGroupMembersOpen(false);
    if (existing) existing.remove();
    return;
  }
  if (existing) {
    const tmp = document.createElement("div");
    tmp.innerHTML = nextHtml;
    if (tmp.firstElementChild) {
      existing.replaceWith(tmp.firstElementChild);
      bindGroupActionBar();
    }
  } else {
    const dock = document.getElementById("designDock");
    if (dock?.parentElement) {
      const tmp = document.createElement("div");
      tmp.innerHTML = nextHtml;
      if (tmp.firstElementChild) {
        dock.parentElement.insertBefore(tmp.firstElementChild, dock);
        bindGroupActionBar();
      }
    }
  }
}

function jumpToGroupMember(targetId) {
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !targetId) return;
  setGroupMembersOpen(false);
  if (m.item?.id === targetId) return;
  flushActiveDesignAutoSave();
  ui.pinnedInFilter.design = null;
  resetItemState();
  let list = filteredItems(m.bundle, proj);
  let idx = list.findIndex((it) => it.id === targetId);
  if (idx < 0) {
    const all = allQueueItems(m.bundle);
    if (all.some((it) => it.id === targetId)) {
      ui.bucketFilter.design = "all";
      ui.filter = { surface: "all", status: "all", q: "" };
      list = filteredItems(m.bundle, proj);
      idx = list.findIndex((it) => it.id === targetId);
    }
  }
  if (idx >= 0) {
    ui.designIdx = idx;
    renderAll();
    triggerStripPeek("design");
  }
}

function groupConflictMessage(err) {
  const code = String(err?.code || "").toUpperCase();
  if (code === "CONCURRENT_CHANGE") return tr("aScreenChangedOnAnotherDeviceRefreshing");
  if (code === "STALE_ITEM") return tr("theAgentUpdatedAScreenReviewIt");
  if (code === "UNVERIFIED_GROUP") return tr("unverifiedGroupReviewScreensIndividually");
  if (code === "INVALID_CAPTURE") return tr("groupInvalidCapture");
  return err?.message || tr("groupDecisionConflictRefreshingQueue");
}

export async function applyGroupDecision(status) {
  if (groupActionBusy || ui.mode !== "design") return;
  const proj = currentProject();
  const m = proj ? designModel(proj) : null;
  if (!m?.bundle || !m?.item) return;
  const vg = verifiedGroupForItem(m.bundle, m.item);
  if (!vg) return;
  const { group, members } = vg;
  const excluded = getGroupExcludedSet(m.bundle, group, members);
  const selected = members.filter((it) => !excluded.has(it.id));
  if (!selected.length) return;

  const selectedIds = new Set(selected.map((it) => it.id));
  // Send every non-selected group member (including hidden unchanged/invalid captures) in excludeIds so server membership matches.
  const excludeIds = [...new Set((group.itemIds || []).map(String))].filter((id) => !selectedIds.has(id));
  const expectedHashes = {};
  const expectedRounds = {};
  for (const it of selected) {
    if (it.pairHash) expectedHashes[it.id] = it.pairHash;
    if (it.round !== undefined && it.round !== null) expectedRounds[it.id] = it.round;
  }

  await flushActiveDesignAutoSave();
  setGroupMembersOpen(false);
  groupActionBusy = true;
  syncGroupActionBar();

  let res;
  try {
    res = await send(projPath(proj, `/bundles/${encodeURIComponent(m.bundle.id)}/group-decision`), "POST", {
      groupId: group.id,
      status,
      excludeIds,
      expectedHashes,
      expectedRounds,
    });
  } catch (err) {
    groupActionBusy = false;
    if (err?.status === 409) {
      const msg = groupConflictMessage(err);
      toast(msg);
      announce(msg, { immediate: true });
      await refreshState();
      syncGroupActionBar();
      return;
    }
    syncGroupActionBar();
    throw err;
  } finally {
    groupActionBusy = false;
  }

  const appliedIds = Array.isArray(res?.appliedIds) && res.appliedIds.length
    ? res.appliedIds.map(String)
    : selected.map((it) => it.id);

  pushDesignUndo({
    kind: "group_decision",
    projectId: proj.id,
    bundleId: m.bundle.id,
    groupId: res?.groupId || group.id,
    appliedIds,
    appliedAt: res?.appliedAt || null,
    previousDecisions: Array.isArray(res?.previousDecisions) ? res.previousDecisions : [],
    expectedHashes,
    expectedRounds,
  });

  const appliedSet = new Set(appliedIds);
  const prevItemId = m.item.id;
  ui.pinnedInFilter.design = null;

  const advanceTarget = () => {
    const nextProj = currentProject();
    const nextM = nextProj ? designModel(nextProj) : null;
    const nextItems = nextM?.items || [];
    if (!nextItems.length) {
      ui.designIdx = 0;
      return;
    }
    const isActionable = (it) => {
      const bkt = bucketOf("design", it, { proj: nextProj, bundle: nextM.bundle });
      return bkt === "todo" || bkt === "warn";
    };
    let nextIdx = nextItems.findIndex((it) => !appliedSet.has(it.id) && isActionable(it));
    if (nextIdx < 0) nextIdx = nextItems.findIndex((it) => !appliedSet.has(it.id));
    if (nextIdx >= 0) {
      if (nextItems[nextIdx]?.id !== prevItemId) resetItemState();
      ui.designIdx = nextIdx;
    } else {
      const stayIdx = nextItems.findIndex((it) => it.id === prevItemId);
      ui.designIdx = stayIdx >= 0 ? stayIdx : Math.max(0, Math.min(nextItems.length - 1, ui.designIdx));
    }
  };

  if (res?.state) applyState(res.state, { force: true, beforeRender: advanceTarget });
  else await refreshState(advanceTarget);

  const n = appliedIds.length;
  const unit = n === 1 ? tr("screen") : tr("screens");
  const msg = status === "approved"
    ? tr("acceptedOnZToUndo", { first: n, unit })
    : tr("changesRequestedOnZToUndo", { first: n, unit });
  toast(msg);
  announce(msg, { immediate: true });
  triggerStripPeek("design");
}

export function bindGroupActionBar() {
  const bar = document.getElementById("groupActionBar");
  if (!bar) return;
  document.getElementById("groupMembersPop")?.addEventListener("click", (e) => e.stopPropagation());
  document.getElementById("btnGroupMembers")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setGroupMembersOpen(!groupMembersOpen);
  });
  document.getElementById("btnGroupApprove")?.addEventListener("click", (e) => {
    e.stopPropagation();
    applyGroupDecision("approved").catch((err) => toast(err.message));
  });
  document.getElementById("btnGroupAdjust")?.addEventListener("click", (e) => {
    e.stopPropagation();
    applyGroupDecision("needs_changes").catch((err) => toast(err.message));
  });
  bar.querySelectorAll("[data-grp-toggle]").forEach((cb) => {
    cb.addEventListener("click", (e) => e.stopPropagation());
    cb.addEventListener("change", (e) => {
      e.stopPropagation();
      const proj = currentProject();
      const m = proj ? designModel(proj) : null;
      const vg = m ? verifiedGroupForItem(m.bundle, m.item) : null;
      if (!vg) return;
      const excluded = getGroupExcludedSet(m.bundle, vg.group, vg.members);
      const id = cb.dataset.grpToggle;
      if (cb.checked) excluded.delete(id);
      else excluded.add(id);
      syncGroupActionBar();
    });
  });
  bar.querySelectorAll("[data-grp-jump]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      jumpToGroupMember(btn.dataset.grpJump);
    });
  });
}
