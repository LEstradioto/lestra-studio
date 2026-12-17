import { renderAll } from "../../core/runtime.mjs";
import { getLang, t as tr, tCount as trCount } from "../../core/i18n.mjs";
import { esc, parseUrlDeepLink, runtime, toast, ui } from "../../core/context.mjs";
import { collectUnreadUpdates, formatRelativeTime, startUpdatesQueue } from "../../core/updates-queue.mjs";
import { navigateDeepLink } from "../../shell/navigation.mjs";
import { activeWorkCountsForProject } from "../../ui/filmstrip.mjs";
import { brandMarkHtml, ic } from "../../ui/icons.mjs";

/**
 * Portfolio HQ View (⌥0 / ⌃0 / #btnHq / ?mode=hq)
 * Instant counts from live SSE snapshot + enriched async data from GET /api/hq.
 */
function safeExternalUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export function buildHqModel() {
  const projects = ui.state?.projects || [];
  const projById = new Map(projects.map((p) => [p.id, p]));
  const rawHq = ui.state?.hq || runtime.hqData || null;
  const hqList = Array.isArray(rawHq?.companies) ? rawHq.companies : [];
  const seen = new Set();
  const rows = [];

  for (const c of hqList) {
    if (!c?.id) continue;
    seen.add(c.id);
    const proj = projById.get(c.id) || null;
    const live = proj ? activeWorkCountsForProject(proj) : null;
    const design = c.counts
      ? (Number(c.counts.designPending) || 0) + (Number(c.counts.designAdjust) || 0)
      : (live?.design || 0);
    const reels = c.counts
      ? (Number(c.counts.reelsPending) || 0) + (Number(c.counts.reelsAdjust) || 0)
      : (live?.reels || 0);
    const texts = c.counts
      ? (Number(c.counts.textsPending) || 0) + (Number(c.counts.textsAdjust) || 0)
      : (live?.texts || 0);
    const totalPending = c.counts && Number.isFinite(Number(c.counts.totalOpen))
      ? Number(c.counts.totalOpen)
      : (design + reels + texts);
    const urgent = c.counts
      ? (Number(c.counts.designAdjust) || 0) + (Number(c.counts.reelsAdjust) || 0) + (Number(c.counts.textsAdjust) || 0)
      : 0;
    const unreadCount = Number.isFinite(Number(c.unreadCount))
      ? Number(c.unreadCount)
      : Number(proj?.counts?.unreadTotal || 0);
    rows.push({
      id: c.id,
      name: c.name || proj?.name || c.id,
      tagline: c.tagline || proj?.tagline || "",
      accent: c.accent || proj?.brand?.palette?.primary || "#c66b3d",
      projectId: proj?.id || "",
      hasBrandLogo: Boolean(proj?.hasBrandLogo),
      studioLinked: Boolean(proj || c.studioLinked),
      status: c.status || proj?.status || null,
      metrics: c.metrics ?? proj?.metrics ?? null,
      pullsReviewUrl: safeExternalUrl(c.pullsReviewUrl || proj?.pullsReviewUrl),
      t3Connect: c.t3Connect ? {
        configured: Boolean(c.t3Connect.configured),
        threadId: c.t3Connect.threadId || null,
        threadUrl: safeExternalUrl(c.t3Connect.threadUrl),
      } : {
        configured: Boolean(proj?.t3ThreadId || proj?.t3ThreadUrl),
        threadId: proj?.t3ThreadId || null,
        threadUrl: safeExternalUrl(proj?.t3ThreadUrl),
      },
      nextDeepLink: c.nextDeepLink || null,
      unreadCount,
      counts: { design, reels, texts, totalPending, urgent },
    });
  }

  for (const proj of projects) {
    if (seen.has(proj.id)) continue;
    const live = activeWorkCountsForProject(proj);
    const totalPending = live.design + live.reels + live.texts;
    rows.push({
      id: proj.id,
      name: proj.name || proj.id,
      tagline: proj.tagline || "",
      accent: proj.brand?.palette?.primary || "#c66b3d",
      projectId: proj.id,
      hasBrandLogo: Boolean(proj.hasBrandLogo),
      studioLinked: true,
      status: proj.status || null,
      metrics: proj.metrics ?? null,
      pullsReviewUrl: safeExternalUrl(proj.pullsReviewUrl),
      t3Connect: {
        configured: Boolean(proj.t3ThreadId || proj.t3ThreadUrl),
        threadId: proj.t3ThreadId || null,
        threadUrl: safeExternalUrl(proj.t3ThreadUrl),
      },
      nextDeepLink: null,
      unreadCount: Number(proj?.counts?.unreadTotal || 0),
      counts: { design: live.design, reels: live.reels, texts: live.texts, totalPending, urgent: 0 },
    });
  }

  const active = rows
    .filter((r) => r.counts.totalPending > 0)
    .sort((a, b) => b.counts.totalPending - a.counts.totalPending || a.name.localeCompare(b.name, getLang()));
  const zero = rows
    .filter((r) => r.counts.totalPending === 0)
    .sort((a, b) => a.name.localeCompare(b.name, getLang()));
  const ordered = [...active, ...zero];
  const totalPending = active.reduce((sum, r) => sum + r.counts.totalPending, 0);
  const totalUnread = Number.isFinite(Number(rawHq?.totals?.unread))
    ? Number(rawHq.totals.unread)
    : rows.reduce((sum, r) => sum + (r.unreadCount || 0), 0);

  return { active, zero, ordered, totalPending, totalUnread };
}

function breakdownParts(counts) {
  const parts = [];
  if (counts.design > 0) parts.push(`Design ${counts.design}`);
  if (counts.reels > 0) parts.push(tr("videoCount", { value: counts.reels }));
  if (counts.texts > 0) parts.push(tr("copyCount", { value: counts.texts }));
  return parts;
}

export function openHqCompany(company, { forceMode = "" } = {}) {
  if (!company) return;
  ui.hqMenuCompanyId = "";
  const projects = ui.state?.projects || [];
  const hasStudioProject = projects.some((p) => p.id === company.id);
  if (!hasStudioProject) {
    if (company.pullsReviewUrl) {
      window.open(company.pullsReviewUrl, "_blank", "noopener,noreferrer");
    } else if (company.t3Connect?.threadUrl) {
      window.open(company.t3Connect.threadUrl, "_blank", "noopener,noreferrer");
    } else {
      toast(tr("isNotLinkedToStudioYet", { value: company.name }));
    }
    return;
  }

  if (forceMode) {
    navigateDeepLink({ hasAny: true, project: company.id, mode: forceMode });
    return;
  }

  if (company.nextDeepLink) {
    const dl = parseUrlDeepLink(company.nextDeepLink);
    if (dl.hasAny && dl.mode && dl.mode !== "hq") {
      if (!dl.project) dl.project = company.id;
      navigateDeepLink(dl);
      return;
    }
  }

  const nextMode = company.counts.design > 0
    ? "design"
    : company.counts.reels > 0
      ? "reels"
      : company.counts.texts > 0
        ? "texts"
        : "guide";
  navigateDeepLink({ hasAny: true, project: company.id, mode: nextMode });
}

export function moveHqSelection(delta) {
  const { ordered } = buildHqModel();
  if (!ordered.length) return;
  ui.hqActiveIdx = (ui.hqActiveIdx + delta + ordered.length) % ordered.length;
  const rows = document.querySelectorAll("#hqView [data-hq-idx]");
  rows.forEach((row) => {
    const on = Number(row.dataset.hqIdx) === ui.hqActiveIdx;
    row.classList.toggle("active", on);
    row.setAttribute("aria-selected", String(on));
    if (on) row.scrollIntoView({ block: "nearest" });
  });
}

export function openHqSelected() {
  const { ordered } = buildHqModel();
  if (!ordered.length) return;
  const idx = Math.max(0, Math.min(ordered.length - 1, ui.hqActiveIdx));
  openHqCompany(ordered[idx]);
}

export function openHqAtIndex(idx) {
  const { ordered } = buildHqModel();
  const target = ordered[idx];
  if (!target) return;
  ui.hqActiveIdx = idx;
  openHqCompany(target);
}

function renderRowHtml(c, globalIdx, isZero) {
  const parts = breakdownParts(c.counts);
  const selected = globalIdx === ui.hqActiveIdx;
  const menuOpen = ui.hqMenuCompanyId === c.id;
  const keyBadge = globalIdx < 9 ? `<kbd class="hq-kbd">${globalIdx + 1}</kbd>` : "";
  const statusPill = c.status && typeof c.status === "string"
    ? `<span class="hq-status">${esc(c.status)}</span>`
    : "";
  const unreadPill = c.unreadCount > 0
    ? `<span class="hq-unread-pill" title="${trCount("updatedByAgent", { count: c.unreadCount })}"><span class="dot unread" aria-hidden="true"></span>${trCount("updatedCount", { count: c.unreadCount })}</span>`
    : "";

  return `<div class="hq-row ${selected ? "active" : ""} ${isZero ? "zero" : ""}" data-hq-idx="${globalIdx}" data-hq-id="${esc(c.id)}" role="option" aria-selected="${selected}">
    <button type="button" class="hq-row-main" data-hq-open="${esc(c.id)}" aria-label="${tr("openProject", { first: esc(c.name), second: c.counts.totalPending ? " " + tr("pendingHint", { value: c.counts.totalPending }) : " (" + tr("allCaughtUp") + ")" })}">
      <span class="hq-mark" aria-hidden="true">${brandMarkHtml(c.projectId, c.hasBrandLogo, `<span class="hq-dot" style="background:${esc(c.accent)}"></span>`)}</span>
      <span class="hq-info">
        <span class="hq-name-line">
          <span class="hq-name">${esc(c.name)}</span>
          ${statusPill}
          ${unreadPill}
          ${!c.studioLinked ? `<span class="hq-ext-tag">${tr("external")}</span>` : ""}
        </span>
        <span class="hq-sub">${parts.length ? esc(parts.join(" · ")) : (c.tagline ? esc(c.tagline) : tr("allCaughtUp"))}</span>
      </span>
      <span class="hq-count-mob ${isZero ? "zero" : ""}">${isZero ? "0" : c.counts.totalPending}</span>
    </button>
    <div class="hq-actions">
      ${c.pullsReviewUrl ? `<a class="hq-link" href="${esc(c.pullsReviewUrl)}" target="_blank" rel="noopener noreferrer" title="${tr("openPullsReview")}">Pulls.review ${ic("external")}</a>` : ""}
      ${c.t3Connect?.threadUrl ? `<a class="hq-link" href="${esc(c.t3Connect.threadUrl)}" target="_blank" rel="noopener noreferrer" title="${tr("openThreadInT3")}">T3 ${ic("external")}</a>` : ""}
      <button type="button" class="hq-go ${isZero ? "muted-go" : ""}" data-hq-open="${esc(c.id)}">
        <span>${isZero ? tr("openAction") : tr("reviewNext")}</span>
        <span aria-hidden="true">→</span>
        ${keyBadge}
      </button>
      <div class="hq-mob-more-wrap">
        <button type="button" class="icon-btn hq-mob-more ${menuOpen ? "on" : ""}" data-hq-more="${esc(c.id)}" aria-haspopup="menu" aria-expanded="${menuOpen}" aria-label="${tr("moreOptionsFor", { value: esc(c.name) })}">${ic("dots")}</button>
        ${menuOpen ? `<div class="hq-row-pop open" role="menu" aria-label="${tr("linksFor", { value: esc(c.name) })}">
          ${c.studioLinked ? `<button type="button" class="hq-pop-item" role="menuitem" data-hq-guide="${esc(c.id)}">${ic("book")} <span>${tr("projectGuide")}</span></button>` : ""}
          ${c.pullsReviewUrl ? `<a class="hq-pop-item" role="menuitem" href="${esc(c.pullsReviewUrl)}" target="_blank" rel="noopener noreferrer">${ic("external")} <span>Pulls.review</span></a>` : ""}
          ${c.t3Connect?.threadUrl ? `<a class="hq-pop-item" role="menuitem" href="${esc(c.t3Connect.threadUrl)}" target="_blank" rel="noopener noreferrer">${ic("zap")} <span>${tr("t3Thread")}</span></a>` : ""}
          ${!c.studioLinked && !c.pullsReviewUrl && !c.t3Connect?.threadUrl ? `<div class="muted" style="padding:8px 10px;font-size:12px">${tr("noExternalLinksConfigured")}</div>` : ""}
        </div>` : ""}
      </div>
    </div>
  </div>`;
}

function renderUpdateRowHtml(u) {
  const modeLabel = modeLabelOf(u.mode);
  const roundLabel = u.round > 1 ? `r${u.round}` : tr("newRoundBadge");
  const relTime = formatRelativeTime(u.updatedAt);
  const metaParts = [u.projectName, modeLabel];
  if (u.subtitle && u.subtitle !== u.title) metaParts.push(u.subtitle);
  return `<button type="button" class="hq-upd-row" data-hq-update-key="${esc(u.key)}">
    <span class="dot unread" aria-hidden="true"></span>
    <span class="hq-upd-body">
      <span class="hq-upd-top">
        <span class="hq-upd-proj"><span class="sw" style="background:${esc(u.accent)}"></span>${esc(u.projectName)}</span>
        <span class="hq-upd-mode">${esc(modeLabel)}</span>
        <span class="hq-upd-round mono">${esc(roundLabel)}</span>
        ${relTime ? `<span class="hq-upd-time mono">${esc(relTime)}</span>` : ""}
      </span>
      <span class="hq-upd-title">${esc(u.title)}</span>
      ${u.agentNote ? `<span class="hq-upd-note">${esc(u.agentNote)}</span>` : (u.subtitle && u.subtitle !== u.title ? `<span class="hq-upd-note">${esc(metaParts.slice(2).join(" · "))}</span>` : "")}
    </span>
    <span class="hq-upd-arrow" aria-hidden="true">→</span>
  </button>`;
}

const GROUP_ROWS_MAX = 3; // up to this many updates from one review stay as plain rows
const GROUP_PEEK = 8;
const INBOX_ENTRIES_MAX = 12;
const expandedGroups = new Set();
let showAllEntries = false;

const modeLabelOf = (mode) => (mode === "design" ? tr("modeDesign") : mode === "reels" ? tr("modeVideo") : tr("modeCopy"));

/** One inbox entry per update, except that a review with many updates becomes a single group. */
export function groupUpdates(updates) {
  const groups = new Map();
  for (const u of updates) {
    const key = [u.projectId, u.mode, u.bundleId || u.mode].join("::");
    if (!groups.has(key)) groups.set(key, { key, items: [] });
    groups.get(key).items.push(u);
  }
  const entries = [];
  for (const group of groups.values()) {
    if (group.items.length > GROUP_ROWS_MAX) entries.push(group);
    else entries.push(...group.items.map((u) => ({ key: u.key, items: [u] })));
  }
  const order = new Map(updates.map((u, i) => [u.key, i]));
  return entries.sort((a, b) => order.get(a.items[0].key) - order.get(b.items[0].key));
}

function renderUpdateGroupHtml({ key, items }) {
  const [first] = items;
  const open = expandedGroups.has(key);
  const relTime = formatRelativeTime(first.updatedAt);
  const count = trCount("updatedCount", { count: items.length });
  return `<div class="hq-upd-group" data-hq-group="${esc(key)}" role="listitem">
    <div class="hq-upd-group-main">
      <button type="button" class="hq-upd-row" data-hq-update-key="${esc(first.key)}">
        <span class="dot unread" aria-hidden="true"></span>
        <span class="hq-upd-body">
          <span class="hq-upd-top">
            <span class="hq-upd-proj"><span class="sw" style="background:${esc(first.accent)}"></span>${esc(first.projectName)}</span>
            <span class="hq-upd-mode">${esc(modeLabelOf(first.mode))}</span>
            <span class="hq-upd-round mono">${esc(count)}</span>
            ${relTime ? `<span class="hq-upd-time mono">${esc(relTime)}</span>` : ""}
          </span>
          <span class="hq-upd-title">${esc(first.bundleTitle || modeLabelOf(first.mode))}</span>
          <span class="hq-upd-preview">
            ${items.slice(0, 2).map((u) => `<span class="hq-upd-chip">${esc(u.title)}</span>`).join("")}
            <span class="hq-upd-chip more">${tr("hqGroupMore", { value: items.length - 2 })}</span>
          </span>
        </span>
        <span class="hq-upd-arrow" aria-hidden="true">→</span>
      </button>
      <button type="button" class="hq-upd-toggle" data-hq-group-toggle="${esc(key)}" aria-expanded="${open}">${open ? tr("collapse") : tr("showTop", { value: Math.min(GROUP_PEEK, items.length) })}</button>
    </div>
    ${open ? `<div class="hq-upd-peek">${items.slice(0, GROUP_PEEK).map(renderUpdateRowHtml).join("")}</div>` : ""}
  </div>`;
}

function renderInboxEntriesHtml(updates) {
  const entries = groupUpdates(updates);
  const shown = showAllEntries ? entries : entries.slice(0, INBOX_ENTRIES_MAX);
  const toggle = entries.length > INBOX_ENTRIES_MAX
    ? `<button type="button" class="hq-upd-all" id="btnHqAllGroups" aria-expanded="${showAllEntries}">${showAllEntries ? tr("showFewer") : tr("showAllGroups", { value: entries.length })}</button>`
    : "";
  return shown.map((e) => (e.items.length > 1 ? renderUpdateGroupHtml(e) : renderUpdateRowHtml(e.items[0]))).join("") + toggle;
}

export function renderHq() {
  const { active, zero, ordered, totalPending } = buildHqModel();
  const updates = collectUnreadUpdates(ui.state);
  const totalUnread = updates.length;
  if (ui.hqActiveIdx >= ordered.length) ui.hqActiveIdx = Math.max(0, ordered.length - 1);

  return `<section class="scroll" id="hqView" aria-label="${tr("portfolioHq")}">
    <div class="hq-wrap">
      <header class="hq-head">
        <div class="hq-title-group">
          <h1>${tr("portfolio")}</h1>
          ${totalPending > 0
            ? `<span class="hq-total">${trCount("portfolioPending", { count: totalPending })}</span>`
            : `<span class="hq-total zero">${ic("check")} Inbox Zero</span>`}
          ${totalUnread > 0
            ? `<button type="button" id="btnHqStartUpdates" class="hq-unread-pill hq-total-unread is-action" title="${trCount("reviewUpdatesCount", { count: totalUnread })}"><span class="dot unread" aria-hidden="true"></span>${trCount("updatedCount", { count: totalUnread })}</button>`
            : ""}
        </div>
        <div class="hq-head-hint" aria-hidden="true">
          <kbd>↑</kbd><kbd>↓</kbd> ${tr("navigate")} <kbd>Enter</kbd> ${tr("or")} <kbd>1-9</kbd> ${tr("openLower")}
        </div>
      </header>

      ${updates.length ? `<section class="hq-updates" id="hqUpdatesInbox" aria-label="${tr("updatesInbox")}">
        <div class="hq-upd-head">
          <div class="hq-upd-head-l">
            <span class="dot unread" aria-hidden="true"></span>
            <h2>${tr("updatesInbox")}</h2>
            <span class="hq-upd-cnt mono">${updates.length}</span>
          </div>
          <button type="button" id="btnStartUpdatesQueue" class="hq-upd-start">
            <span>${tr("reviewUpdatesQueue")}</span>
            <span aria-hidden="true">→</span>
          </button>
        </div>
        <div class="hq-upd-list" role="list">
          ${renderInboxEntriesHtml(updates)}
        </div>
      </section>` : ""}

      ${!ordered.length
        ? `<div class="hq-empty">
            <h3>${tr("noProjectsInThisPortfolio")}</h3>
            <p class="muted">${tr("addAProjectInStudioOrConfigure")} <span class="mono">~/.config/lestra-studio/portfolio.json</span>.</p>
          </div>`
        : `<div class="hq-list" role="listbox" aria-label="${tr("portfolioProjects")}">
            ${active.map((c, idx) => renderRowHtml(c, idx, false)).join("")}
            ${zero.length ? `
              <div class="hq-group-sep" role="presentation">
                <span>${tr("clear", { value: zero.length })}</span>
              </div>
              ${zero.map((c, idx) => renderRowHtml(c, active.length + idx, true)).join("")}
            ` : ""}
          </div>`}
    </div>
  </section>`;
}

export function bindHq() {
  const view = document.getElementById("hqView");
  if (!view) return;
  const { ordered } = buildHqModel();
  const byId = new Map(ordered.map((c) => [c.id, c]));

  view.querySelector("#btnHqStartUpdates")?.addEventListener("click", (e) => {
    e.stopPropagation();
    startUpdatesQueue();
  });
  view.querySelector("#btnStartUpdatesQueue")?.addEventListener("click", (e) => {
    e.stopPropagation();
    startUpdatesQueue();
  });
  view.querySelectorAll("[data-hq-group-toggle]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const key = btn.dataset.hqGroupToggle;
      if (!expandedGroups.delete(key)) expandedGroups.add(key);
      renderAll();
    };
  });
  view.querySelector("#btnHqAllGroups")?.addEventListener("click", (e) => {
    e.stopPropagation();
    showAllEntries = !showAllEntries;
    renderAll();
  });
  view.querySelectorAll("[data-hq-update-key]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      startUpdatesQueue(btn.dataset.hqUpdateKey);
    };
  });

  view.querySelectorAll("[data-hq-open]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const c = byId.get(btn.dataset.hqOpen);
      if (c) openHqCompany(c);
    };
  });

  view.querySelectorAll("[data-hq-guide]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const c = byId.get(btn.dataset.hqGuide);
      if (c) openHqCompany(c, { forceMode: "guide" });
    };
  });

  view.querySelectorAll("[data-hq-more]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const id = btn.dataset.hqMore;
      ui.hqMenuCompanyId = ui.hqMenuCompanyId === id ? "" : id;
      renderAll();
    };
  });

  const syncActiveRow = (targetRow) => {
    ui.hqActiveIdx = Number(targetRow.dataset.hqIdx);
    view.querySelectorAll("[data-hq-idx]").forEach((r) => {
      const on = r === targetRow;
      r.classList.toggle("active", on);
      r.setAttribute("aria-selected", String(on));
    });
  };
  view.querySelectorAll("[data-hq-idx]").forEach((row) => {
    row.onmouseenter = () => syncActiveRow(row);
    row.addEventListener("focusin", () => syncActiveRow(row));
  });
}
