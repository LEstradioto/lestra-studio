import { applyState, refreshState } from "../core/runtime.mjs";
import { getLang, t as tr } from "../core/i18n.mjs";
import { STATUS_LABEL, currentProject, esc, fmtSec, projPath, req, send, toast, ui } from "../core/context.mjs";
import { navigateDeepLink } from "../shell/navigation.mjs";
import { ic } from "./icons.mjs";

let historyReturnFocus = null;
let historyTab = "archived"; // "archived" | "activity"
let historyData = null;
let historyLoading = false;
let historyError = "";
let historyProjectId = "";
let historyLoadSeq = 0;
let historyRestoredBanner = null; // { label, dl }
const restoringKeys = new Set();

function formatRelativeTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 45) return tr("now");
  if (diffSec < 3600) return tr("minAgo", { value: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return tr("hAgo", { value: Math.floor(diffSec / 3600) });
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return tr("dAgo", { days });
  try {
    return d.toLocaleDateString(getLang(), { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    return String(iso).slice(0, 16);
  }
}

function formatFullTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso);
  try {
    return d.toLocaleString(getLang(), { dateStyle: "short", timeStyle: "short" });
  } catch {
    return String(iso);
  }
}

function lifecycleLabel(raw) {
  const s = typeof raw === "string" ? raw : String(raw?.state || "");
  if (!s) return "";
  const map = {
    archived: tr("archivedState"),
    discarded: tr("discarded"),
    resolved: tr("resolvedState"),
    settled: tr("settled"),
    open: tr("openState"),
    approved: tr("approved"),
    done: tr("completed"),
  };
  return map[s] || STATUS_LABEL[s] || s;
}

// Activity labels are persisted in the server's language. Translate the event,
// preserving the original document title even if it has since changed.
const ACTIVITY_KEYS = {
  recording_created: "activityRecordingCreated",
  recording_resolved: "recordingResolved",
  recording_deleted: "recordingDeleted",
  bundle_archived: "activityBundleArchived",
  bundle_unarchived: "activityBundleRestored",
  group_decision: "activityGroupDecision",
  decision: "activityDesignDecision",
  annotation_added: "activityAnnotationAdded",
  annotation_resolved: "activityAnnotationResolved",
  annotation_deleted: "activityAnnotationDeleted",
  rule_promoted: "activityRulePromoted",
  settle: "activitySettled",
  history_restored: "activityRestored",
  reframe_applied: "activityReframe",
  reframe_undone: "reframeUndone",
};

function activityLabel(entry) {
  if (entry.kind === "reel_status" && entry.meta?.status) {
    return tr("activityVideo", { status: lifecycleLabel(entry.meta.status) });
  }
  if (entry.kind === "text_decision" && entry.meta?.decision) {
    const title = entry.label?.replace(/^[^:]+:\s*/, "") || entry.targetId;
    return tr("activityText", { status: lifecycleLabel(entry.meta.decision), title });
  }
  if (Object.hasOwn(ACTIVITY_KEYS, entry.kind)) return tr(ACTIVITY_KEYS[entry.kind]);
  return entry.label || entry.kind || tr("action");
}

function activityKindMeta(entry) {
  const k = String(entry?.kind || "").toLowerCase();
  const mode = String(entry?.mode || "").toLowerCase();
  const tt = String(entry?.targetType || "").toLowerCase();
  if (k.includes("bundle") || mode === "design" || tt === "bundle_item" || tt === "bundle") {
    return { icon: "layers", label: "Design", tone: "design" };
  }
  if (k.includes("reel") || k.includes("video") || mode === "reels" || tt === "reel") {
    return { icon: "film", label: tr("video"), tone: "reels" };
  }
  if (k.includes("text") || mode === "texts" || tt === "text_doc") {
    return { icon: "file", label: tr("textLabel"), tone: "texts" };
  }
  if (k.includes("rec")) {
    return { icon: "film2", label: tr("recording"), tone: "rec" };
  }
  if (k.includes("ann") || k.includes("note") || k.includes("frame")) {
    return { icon: "pencil", label: tr("note"), tone: "note" };
  }
  if (k.includes("settle") || k.includes("archive") || k.includes("restore")) {
    return { icon: "history", label: tr("archive"), tone: "archive" };
  }
  return { icon: "history", label: tr("event"), tone: "default" };
}

function buildDeepLinkForTarget(projId, { kind = "", mode = "", targetType = "", targetId = "", bundleId = "", itemId = "" } = {}) {
  const normKind = String(kind || "").toLowerCase();
  const normType = String(targetType || "").toLowerCase();
  const normMode = mode || (
    normKind === "bundle" || normType === "bundle_item" || normType === "bundle" ? "design"
      : normKind === "reel" || normType === "reel" ? "reels"
        : normKind === "text" || normType === "text_doc" ? "texts"
          : ""
  );
  const dl = {
    hasAny: false,
    project: projId,
    mode: normMode,
    review: "",
    item: "",
    reel: "",
    text: "",
    filter: "",
    drawer: null,
  };
  if (bundleId) dl.review = bundleId;
  else if (normKind === "bundle" || normType === "bundle") dl.review = targetId;

  if (itemId) dl.item = itemId;
  else if (normType === "bundle_item") dl.item = targetId;

  if (normKind === "reel" || normType === "reel" || (normMode === "reels" && targetId && !dl.review)) {
    dl.reel = targetId;
  }
  if (normKind === "text" || normType === "text_doc" || (normMode === "texts" && targetId && !dl.reel && !dl.review)) {
    dl.text = targetId;
  }
  if (normKind === "annotation" || normKind === "recording") {
    dl.drawer = true;
  }
  dl.hasAny = Boolean(dl.mode || dl.review || dl.item || dl.reel || dl.text);
  return dl;
}

function archivedTotalCount(data) {
  const a = data?.archived;
  if (!a) return 0;
  return (a.bundles?.length || 0) + (a.reels?.length || 0) + (a.texts?.length || 0) + (a.recordings?.length || 0);
}

function ensureHistoryModalEl() {
  let modal = document.getElementById("historyModal");
  if (modal) return modal;
  modal = document.createElement("div");
  modal.id = "historyModal";
  modal.className = "modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "historyModalTitle");
  modal.innerHTML = `
    <div class="hist-card">
      <div class="hist-head">
        <div class="hist-title-wrap">
          <h3 id="historyModalTitle" data-i18n="historyTitle">${tr("historyTitle")}</h3>
          <span id="historyProjBadge" class="chip"></span>
        </div>
        <div class="hist-head-acts">
          <button type="button" id="btnRefreshHistory" class="icon-btn" data-i18n-title="refreshHistory" title="${tr("refreshHistory")}" data-i18n-aria-label="refreshHistory" aria-label="${tr("refreshHistory")}">${ic("refresh")}</button>
          <button type="button" id="btnCloseHistory" class="icon-btn" data-i18n-title="closeEsc" title="${tr("closeEsc")}" data-i18n-aria-label="closeHistory" aria-label="${tr("closeHistory")}">${ic("x")}</button>
        </div>
      </div>
      <div class="cmd-tabs hist-tabs" role="tablist" data-i18n-aria-label="historyTabs" aria-label="${tr("historyTabs")}">
        <button type="button" id="histTabArchived" class="cmd-tab on" role="tab" aria-selected="true" data-hist-tab="archived" data-i18n="archivedAndDiscarded">${tr("archivedAndDiscarded")} <span id="histCountArchived" class="hist-tab-cnt" hidden></span></button>
        <button type="button" id="histTabActivity" class="cmd-tab" role="tab" aria-selected="false" data-hist-tab="activity" data-i18n="recentActions">${tr("recentActions")} <span id="histCountActivity" class="hist-tab-cnt" hidden></span></button>
      </div>
      <div id="historyBody" class="hist-body"></div>
    </div>
  `;
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeHistoryModal();
  });
  modal.querySelector("#btnCloseHistory")?.addEventListener("click", () => closeHistoryModal());
  modal.querySelector("#btnRefreshHistory")?.addEventListener("click", () => {
    fetchHistory({ silent: false });
  });
  modal.querySelectorAll("[data-hist-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      historyTab = btn.dataset.histTab === "activity" ? "activity" : "archived";
      renderHistoryModal();
    });
  });
  document.addEventListener("studio-language-change", () => {
    if (ui.historyOpen) renderHistoryModal();
  });
  document.body.appendChild(modal);
  return modal;
}

async function fetchHistory({ silent = false } = {}) {
  const proj = currentProject();
  if (!proj) return;
  const seq = ++historyLoadSeq;
  historyProjectId = proj.id;
  if (!silent) {
    historyLoading = true;
    historyError = "";
    renderHistoryModal();
  }
  try {
    const data = await req(projPath(proj, "/history"));
    if (seq !== historyLoadSeq) return;
    historyData = {
      archived: {
        bundles: Array.isArray(data?.archived?.bundles) ? data.archived.bundles : [],
        reels: Array.isArray(data?.archived?.reels) ? data.archived.reels : [],
        texts: Array.isArray(data?.archived?.texts) ? data.archived.texts : [],
        recordings: Array.isArray(data?.archived?.recordings) ? data.archived.recordings : [],
      },
      activity: Array.isArray(data?.activity) ? data.activity : [],
    };
    historyError = "";
  } catch (err) {
    if (seq !== historyLoadSeq) return;
    historyError = err?.message || tr("historyLoadFailed");
    toast(historyError);
  } finally {
    if (seq === historyLoadSeq) {
      historyLoading = false;
      if (ui.historyOpen) renderHistoryModal();
    }
  }
}

async function handleRestoreItem({ kind, id, label = "" }) {
  const proj = currentProject();
  if (!proj || !kind || !id) return;
  const key = `${kind}:${id}`;
  if (restoringKeys.has(key)) return;
  restoringKeys.add(key);
  renderHistoryModal();
  try {
    const res = await send(projPath(proj, "/history/restore"), "POST", { kind, id });
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
    const restored = res?.restored || { kind, id };
    const dl = buildDeepLinkForTarget(proj.id, {
      kind: restored.kind || kind,
      mode: restored.mode || "",
      targetId: restored.targetId || restored.id || id,
      bundleId: restored.bundleId || "",
      itemId: restored.itemId || "",
    });
    const displayLbl = label || restored.id || id;
    historyRestoredBanner = { label: displayLbl, dl: dl.hasAny ? dl : null };
    toast(tr("restoredItem", { displayLbl }));
    await fetchHistory({ silent: true });
  } catch (err) {
    toast(err?.message || tr("couldNotRestoreItem"));
  } finally {
    restoringKeys.delete(key);
    if (ui.historyOpen) renderHistoryModal();
  }
}

function renderArchivedTabHtml(proj) {
  const a = historyData?.archived || { bundles: [], reels: [], texts: [], recordings: [] };
  const total = archivedTotalCount(historyData);
  if (total === 0) {
    return `<div class="hist-empty">
      <div class="hist-empty-ic" aria-hidden="true">${ic("history")}</div>
      <div class="hist-empty-title">${tr("noArchivedOrDiscardedItems")}</div>
      <div class="hist-empty-sub">${tr("historyEmptyHint")}</div>
    </div>`;
  }

  const sections = [];

  if (a.bundles.length) {
    sections.push(`<section class="hist-group">
      <div class="hist-group-head">
        <span class="lbl">${tr("designBundles", { icon: ic("layers") })}</span>
        <span class="hist-cnt mono">${a.bundles.length}</span>
      </div>
      <div class="hist-list">
        ${a.bundles.map((b) => {
          const title = b.title || b.id;
          const busy = restoringKeys.has(`bundle:${b.id}`);
          const meta = [
            b.kind === "regression" ? tr("regression") : esc(b.kind),
            Number.isFinite(Number(b.itemCount)) ? `${Number(b.itemCount)} ${Number(b.itemCount) === 1 ? "item" : tr("items")}` : "",
            b.reason ? esc(lifecycleLabel(b.reason)) : "",
            b.archivedAt ? `<span title="${esc(formatFullTime(b.archivedAt))}">${esc(formatRelativeTime(b.archivedAt))}</span>` : "",
          ].filter(Boolean).join(" · ");
          return `<div class="hist-row">
            <div class="hist-row-main">
              <div class="hist-row-title">${esc(title)}</div>
              ${meta ? `<div class="hist-row-meta">${meta}</div>` : ""}
            </div>
            <div class="hist-row-acts">
              <button type="button" class="btn hist-btn" data-hist-restore-kind="bundle" data-hist-restore-id="${esc(b.id)}" data-hist-restore-label="${esc(title)}" ${busy ? "disabled" : ""}>${ic("undo")} <span>${busy ? tr("restoring") : tr("restore")}</span></button>
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>`);
  }

  if (a.reels.length) {
    sections.push(`<section class="hist-group">
      <div class="hist-group-head">
        <span class="lbl">${tr("videosHeading", { icon: ic("film") })}</span>
        <span class="hist-cnt mono">${a.reels.length}</span>
      </div>
      <div class="hist-list">
        ${a.reels.map((r) => {
          const title = r.title || r.id;
          const busy = restoringKeys.has(`reel:${r.id}`);
          const stLbl = r.status ? (STATUS_LABEL[r.status] || r.status) : "";
          const meta = [
            stLbl ? `<span class="hist-pill">${esc(stLbl)}</span>` : "",
            r.tag ? `<span class="mono">${esc(r.tag)}</span>` : "",
            r.archivedReason && r.archivedReason !== r.status ? esc(lifecycleLabel(r.archivedReason)) : "",
            r.archivedAt ? `<span title="${esc(formatFullTime(r.archivedAt))}">${esc(formatRelativeTime(r.archivedAt))}</span>` : "",
          ].filter(Boolean).join(" · ");
          return `<div class="hist-row">
            <div class="hist-row-main">
              <div class="hist-row-title">${esc(title)}</div>
              ${meta ? `<div class="hist-row-meta">${meta}</div>` : ""}
            </div>
            <div class="hist-row-acts">
              <button type="button" class="btn hist-btn" data-hist-restore-kind="reel" data-hist-restore-id="${esc(r.id)}" data-hist-restore-label="${esc(title)}" ${busy ? "disabled" : ""}>${ic("undo")} <span>${busy ? tr("restoring") : tr("restore")}</span></button>
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>`);
  }

  if (a.texts.length) {
    sections.push(`<section class="hist-group">
      <div class="hist-group-head">
        <span class="lbl">${tr("copyHeading", { icon: ic("file") })}</span>
        <span class="hist-cnt mono">${a.texts.length}</span>
      </div>
      <div class="hist-list">
        ${a.texts.map((t) => {
          const title = t.title || t.id;
          const busy = restoringKeys.has(`text:${t.id}`);
          const lc = lifecycleLabel(t.lifecycle);
          const meta = [
            lc ? `<span class="hist-pill">${esc(lc)}</span>` : "",
            t.archivedAt ? `<span title="${esc(formatFullTime(t.archivedAt))}">${esc(formatRelativeTime(t.archivedAt))}</span>` : "",
          ].filter(Boolean).join(" · ");
          return `<div class="hist-row">
            <div class="hist-row-main">
              <div class="hist-row-title">${esc(title)}</div>
              ${meta ? `<div class="hist-row-meta">${meta}</div>` : ""}
            </div>
            <div class="hist-row-acts">
              <button type="button" class="btn hist-btn" data-hist-restore-kind="text" data-hist-restore-id="${esc(t.id)}" data-hist-restore-label="${esc(title)}" ${busy ? "disabled" : ""}>${ic("undo")} <span>${busy ? tr("restoring") : tr("restore")}</span></button>
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>`);
  }

  if (a.recordings.length) {
    sections.push(`<section class="hist-group">
      <div class="hist-group-head">
        <span class="lbl">${tr("recordingsHeading", { icon: ic("film2") })}</span>
        <span class="hist-cnt mono">${a.recordings.length}</span>
      </div>
      <div class="hist-list">
        ${a.recordings.map((rec) => {
          const title = rec.title || rec.id;
          const busy = restoringKeys.has(`recording:${rec.id}`);
          const dur = Number(rec.durationMs || 0) > 0 ? fmtSec(Number(rec.durationMs) / 1000) : "";
          const stLbl = lifecycleLabel(rec.status);
          const meta = [
            stLbl ? `<span class="hist-pill">${esc(stLbl)}</span>` : "",
            dur ? `<span class="mono">${esc(dur)}</span>` : "",
            rec.createdAt ? `<span title="${esc(formatFullTime(rec.createdAt))}">${esc(formatRelativeTime(rec.createdAt))}</span>` : "",
          ].filter(Boolean).join(" · ");
          const canRestore = rec.canRestore !== false;
          return `<div class="hist-row">
            <div class="hist-row-main">
              <div class="hist-row-title">${esc(title)}</div>
              ${meta ? `<div class="hist-row-meta">${meta}</div>` : ""}
            </div>
            <div class="hist-row-acts">
              ${canRestore
                ? `<button type="button" class="btn hist-btn" data-hist-restore-kind="recording" data-hist-restore-id="${esc(rec.id)}" data-hist-restore-label="${esc(title)}" ${busy ? "disabled" : ""}>${ic("undo")} <span>${busy ? tr("restoring") : tr("restore")}</span></button>`
                : `<span class="muted" style="font-size:11px">${tr("archivedRecording")}</span>`}
            </div>
          </div>`;
        }).join("")}
      </div>
    </section>`);
  }

  return sections.join("");
}

function renderActivityTabHtml(proj) {
  const list = historyData?.activity || [];
  if (!list.length) {
    return `<div class="hist-empty">
      <div class="hist-empty-ic" aria-hidden="true">${ic("history")}</div>
      <div class="hist-empty-title">${tr("noRecentActions")}</div>
      <div class="hist-empty-sub">${tr("decisionsNotesRecordingsAndRestorationsForThis")}</div>
    </div>`;
  }

  return `<div class="hist-list hist-activity-list">
    ${list.map((entry, idx) => {
      const meta = activityKindMeta(entry);
      const restoreKind = entry.restoreKind || entry.kind || "";
      const restoreId = entry.restoreId || entry.targetId || entry.id || "";
      const canRestore = Boolean(entry.canRestore && restoreKind && restoreId);
      const busy = canRestore && restoringKeys.has(`${restoreKind}:${restoreId}`);
      const dl = buildDeepLinkForTarget(proj.id, {
        kind: entry.kind,
        mode: entry.mode,
        targetType: entry.targetType,
        targetId: entry.targetId,
        bundleId: entry.bundleId,
        itemId: entry.itemId,
      });
      return `<div class="hist-row hist-act-row">
        <span class="hist-kind-pill tone-${esc(meta.tone)}" title="${esc(meta.label)}">${ic(meta.icon)}<span>${esc(meta.label)}</span></span>
        <div class="hist-row-main">
          <div class="hist-row-title">${esc(activityLabel(entry))}</div>
          ${entry.ts ? `<div class="hist-row-meta"><span title="${esc(formatFullTime(entry.ts))}">${esc(formatRelativeTime(entry.ts))}</span></div>` : ""}
        </div>
        <div class="hist-row-acts">
          ${dl.hasAny ? `<button type="button" class="btn hist-btn" data-hist-jump="${idx}">${tr("goToItem")}</button>` : ""}
          ${canRestore ? `<button type="button" class="btn hist-btn" data-hist-restore-kind="${esc(restoreKind)}" data-hist-restore-id="${esc(restoreId)}" data-hist-restore-label="${esc(activityLabel(entry) || restoreId)}" ${busy ? "disabled" : ""}>${ic("undo")} <span>${busy ? tr("restoring") : tr("restore")}</span></button>` : ""}
        </div>
      </div>`;
    }).join("")}
  </div>`;
}

function renderHistoryModal() {
  const modal = document.getElementById("historyModal");
  if (!modal) return;
  const proj = currentProject();
  const badge = modal.querySelector("#historyProjBadge");
  if (badge) {
    badge.textContent = proj?.name || proj?.id || "";
    badge.hidden = !proj;
  }

  const archCount = archivedTotalCount(historyData);
  const actCount = historyData?.activity?.length || 0;
  const cntArchEl = modal.querySelector("#histCountArchived");
  const cntActEl = modal.querySelector("#histCountActivity");
  if (cntArchEl) {
    cntArchEl.textContent = String(archCount);
    cntArchEl.hidden = !historyData;
  }
  if (cntActEl) {
    cntActEl.textContent = String(actCount);
    cntActEl.hidden = !historyData;
  }

  modal.querySelectorAll("[data-hist-tab]").forEach((btn) => {
    const on = btn.dataset.histTab === historyTab;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-selected", String(on));
  });

  const body = modal.querySelector("#historyBody");
  if (!body) return;

  const bannerHtml = historyRestoredBanner
    ? `<div class="hist-restored-banner" role="status">
        <span>${tr("restoredBanner", { icon: ic("check") })} <strong>${esc(historyRestoredBanner.label)}</strong></span>
        <span style="flex:1"></span>
        ${historyRestoredBanner.dl ? `<button type="button" class="btn primary hist-btn" id="btnHistOpenRestored">${tr("openAction")}</button>` : ""}
        <button type="button" class="icon-btn" id="btnHistDismissBanner" style="width:24px;height:24px" aria-label="${tr("dismissNotice")}">${ic("x")}</button>
      </div>`
    : "";

  if (!proj) {
    body.innerHTML = `<div class="hist-empty"><div class="hist-empty-title">${tr("noProjectSelected")}</div></div>`;
    return;
  }
  if (historyLoading && !historyData) {
    body.innerHTML = `<div class="hist-empty"><div class="hist-empty-sub">${tr("loadingHistoryFor", { value: esc(proj.name || proj.id) })}</div></div>`;
    return;
  }
  if (historyError && !historyData) {
    body.innerHTML = `<div class="hist-empty">
      <div class="hist-empty-title">${tr("couldNotLoadHistory")}</div>
      <div class="hist-empty-sub">${esc(historyError)}</div>
      <button type="button" class="btn" id="btnHistRetry">${tr("tryAgain", { icon: ic("refresh") })}</button>
    </div>`;
    body.querySelector("#btnHistRetry")?.addEventListener("click", () => fetchHistory({ silent: false }));
    return;
  }

  body.innerHTML = bannerHtml + (historyTab === "activity" ? renderActivityTabHtml(proj) : renderArchivedTabHtml(proj));

  body.querySelector("#btnHistOpenRestored")?.addEventListener("click", () => {
    const dl = historyRestoredBanner?.dl;
    closeHistoryModal();
    if (dl) navigateDeepLink(dl);
  });
  body.querySelector("#btnHistDismissBanner")?.addEventListener("click", () => {
    historyRestoredBanner = null;
    renderHistoryModal();
  });

  body.querySelectorAll("[data-hist-restore-kind]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handleRestoreItem({
        kind: btn.dataset.histRestoreKind,
        id: btn.dataset.histRestoreId,
        label: btn.dataset.histRestoreLabel || "",
      });
    });
  });

  body.querySelectorAll("[data-hist-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.histJump);
      const entry = historyData?.activity?.[idx];
      if (!entry) return;
      const dl = buildDeepLinkForTarget(proj.id, {
        kind: entry.kind,
        mode: entry.mode,
        targetType: entry.targetType,
        targetId: entry.targetId,
        bundleId: entry.bundleId,
        itemId: entry.itemId,
      });
      closeHistoryModal();
      if (dl.hasAny) navigateDeepLink(dl);
    });
  });
}

export function openHistoryModal({ tab = "archived" } = {}) {
  const proj = currentProject();
  if (!proj) {
    toast(tr("noActiveProject"));
    return;
  }
  const modal = ensureHistoryModalEl();
  historyReturnFocus = document.activeElement;
  historyTab = tab === "activity" ? "activity" : "archived";
  if (historyProjectId !== proj.id) {
    historyData = null;
    historyRestoredBanner = null;
  }
  ui.historyOpen = true;
  modal.classList.add("open");
  renderHistoryModal();
  fetchHistory({ silent: false });
  requestAnimationFrame(() => {
    const activeTabBtn = modal.querySelector(`[data-hist-tab="${historyTab}"]`);
    (activeTabBtn || modal.querySelector("#btnCloseHistory"))?.focus?.({ preventScroll: true });
  });
}

export function closeHistoryModal() {
  const modal = document.getElementById("historyModal");
  ui.historyOpen = false;
  if (modal) modal.classList.remove("open");
  const target = historyReturnFocus;
  historyReturnFocus = null;
  if (target && document.contains(target)) {
    target.focus?.({ preventScroll: true });
  }
}
