import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildStudioUrls, readJsonSafe } from "./storage.mjs";
import { isAgentCallbackConfigured } from "./config.mjs";

function inboxWork(project = {}) {
  const counts = {
    designPending: 0, designAdjust: 0, reelsPending: 0, reelsAdjust: 0,
    textsPending: 0, textsAdjust: 0, totalOpen: 0, archivedTotal: 0,
  };
  let next;
  function count(bucket, target) {
    counts[bucket]++;
    counts.totalOpen++;
    next ??= target;
  }
  const notes = (project.annotations || []).filter(note => note.status === "open");
  const annotated = type => new Set(notes.filter(note => note.targetType === type).map(note => note.targetId));
  const reelNotes = annotated("reel");
  const textNotes = annotated("text_doc");
  const designNotes = notes.filter(note => note.targetType === "bundle_item" || note.targetType === "bundle");
  const counted = new Set();
  const scoped = new Set(designNotes.filter(a => a.bundleId).map(a => JSON.stringify([a.bundleId, a.targetId])));
  const unscoped = new Set(designNotes.filter(a => !a.bundleId && a.targetType === "bundle_item").map(a => a.targetId));
  const matched = new Set();
  for (const bundle of project.bundles || []) {
    const active = !["resolved", "archived"].includes(bundle.lifecycle?.state);
    for (const item of bundle.items) {
      const key = JSON.stringify([bundle.id, item.id]);
      const hasNotes = scoped.has(key) || unscoped.has(item.id);
      if (hasNotes) matched.add(item.id);
      if (!hasNotes && (!active || item.unchanged || !["pending", "needs_changes"].includes(item.decision))) continue;
      count(item.decision === "pending" && !hasNotes ? "designPending" : "designAdjust",
        { mode: "design", review: bundle.id, item: item.id });
      counted.add(key);
    }
    if (active && bundle.technicalPolish.length && !bundle.technicalPolishApproved) {
      count("designPending", { mode: "design", review: bundle.id, item: "__technical_polish__" });
    }
  }
  for (const note of designNotes) {
    if (!note.bundleId && note.targetType === "bundle_item" && matched.has(note.targetId)) continue;
    const review = note.bundleId || note.targetId;
    const item = note.targetType === "bundle_item" ? note.targetId : "";
    const key = JSON.stringify([review, item]);
    if (!counted.has(key)) count("designAdjust", { mode: "design", review, item });
    counted.add(key);
  }
  for (const reel of project.reels || []) {
    if (reelNotes.has(reel.id)) continue;
    if (reel.status === "draft" || reel.status === "needs_changes") {
      count(reel.status === "draft" ? "reelsPending" : "reelsAdjust", { mode: "reels", reel: reel.id });
    }
  }
  for (const reel of reelNotes) count("reelsAdjust", { mode: "reels", reel });
  for (const doc of project.texts || []) {
    if (textNotes.has(doc.id) || ["resolved", "archived"].includes(doc.lifecycleState)) continue;
    if (doc.decision === "approved" || doc.decision === "rejected") continue;
    count(doc.decision === "needs_changes" ? "textsAdjust" : "textsPending", { mode: "texts", text: "text:" + doc.id });
  }
  for (const id of textNotes) count("textsAdjust", { mode: "texts", text: "text:" + id });
  counts.archivedTotal = Object.values(project.archivedCounts || {}).reduce((sum, n) => sum + n, 0);
  return { counts, target: next || { mode: "guide" } };
}

export function projectCard(project, config) {
  const { counts, target } = inboxWork(project);
  const urls = buildStudioUrls({ project: project.id, ...target }, config);
  return {
    id: project.id, name: project.name, tagline: project.tagline, accent: project.brand?.palette?.primary,
    repoPath: project.repoPath, repoExists: project.repoExists, isRepoFirst: project.isRepoFirst,
    status: project.status, pullsReviewUrl: project.pullsReviewUrl, prodHealthUrl: project.prodHealthUrl,
    t3ThreadId: project.t3ThreadId, t3ThreadUrl: project.t3ThreadUrl, metrics: project.metrics,
    unreadCount: project.counts?.unreadTotal ?? 0,
    counts, nextDeepLink: urls.public || urls.local,
  };
}

function derivedReviewUrl(base, repoPath) {
  if (!base || !repoPath) return null;
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.searchParams.set("repo", repoPath);
    return url.href;
  } catch {
    return null;
  }
}

function trimNonEmpty(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function resolveThreadPair(entry, source) {
  const portfolioThreadId = trimNonEmpty(entry?.t3ThreadId);
  const projectThreadId = trimNonEmpty(source?.t3ThreadId);
  const portfolioThreadUrl = trimNonEmpty(entry?.t3ThreadUrl);
  const projectThreadUrl = trimNonEmpty(source?.t3ThreadUrl);
  return {
    threadId: portfolioThreadId || projectThreadId || null,
    threadUrl: portfolioThreadUrl || projectThreadUrl || null,
    portfolioOverride: Boolean(portfolioThreadId),
  };
}

function mergeCompany(id, card, entry, config) {
  const repoPath = card?.repoPath || (typeof entry.repoPath === "string" && entry.repoPath) || null;
  let repoExists = card?.repoExists || false;
  if (repoPath && !card?.repoPath) {
    try { repoExists = fs.statSync(repoPath).isDirectory(); } catch {}
  }
  const { threadId: t3ThreadId, threadUrl: t3ThreadUrl } = resolveThreadPair(entry, card);
  return {
    id, name: entry.name || card?.name || id, tagline: entry.tagline || card?.tagline || "",
    accent: entry.primaryColor || card?.accent || "#c66b3d", repoPath, repoExists,
    isRepoFirst: Boolean(card?.isRepoFirst), studioLinked: Boolean(card),
    status: entry.status || card?.status || null, metrics: entry.metrics ?? card?.metrics ?? null,
    prodHealthUrl: entry.prodHealthUrl || card?.prodHealthUrl || null,
    pullsReviewUrl: entry.pullsReviewUrl || card?.pullsReviewUrl || derivedReviewUrl(config.pullsReviewBaseUrl, repoPath),
    t3ThreadId, t3ThreadUrl,
    t3Connect: { configured: Boolean(isAgentCallbackConfigured(config) || t3ThreadId), threadId: t3ThreadId, threadUrl: t3ThreadUrl },
    unreadCount: card?.unreadCount ?? 0,
    counts: card?.counts || inboxWork().counts, nextDeepLink: card?.nextDeepLink || null,
  };
}

function loadPortfolioRegistry(config = {}) {
  const registryPath = config.portfolioPath || path.join(os.homedir(), ".config", "lestra-studio", "portfolio.json");
  const entries = readJsonSafe(registryPath, null)?.companies;
  return new Map((Array.isArray(entries) ? entries : [])
    .filter(e => typeof e?.id === "string" && e.id.trim()).map(e => [e.id, e]));
}

export function resolveProjectThread(project, config = {}) {
  const id = typeof project === "string" ? project : project?.id;
  const entry = id ? loadPortfolioRegistry(config).get(id) : null;
  return resolveThreadPair(entry, typeof project === "object" ? project : null);
}

export function buildPortfolio(cards, config) {
  const registry = loadPortfolioRegistry(config);
  const studio = new Map(cards.map(card => [card.id, card]));
  const companies = Array.from(new Set([...studio.keys(), ...registry.keys()]), id =>
    mergeCompany(id, studio.get(id), registry.get(id) || {}, config));
  const urls = buildStudioUrls({}, config);
  let tailnetActive = false;
  try {
    const host = new URL(urls.public || urls.local).hostname;
    tailnetActive = /\.ts\.net$/i.test(host) || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host)
      || host.startsWith("[fd7a:115c:a1e0:");
  } catch {}
  const totalPending = companies.reduce((sum, company) => sum + company.counts.totalOpen, 0);
  return {
    ok: true, companies, totalPending,
    totals: { unread: companies.reduce((sum, company) => sum + company.unreadCount, 0) },
    connectivity: {
      localUrl: urls.local, publicUrl: urls.public || null, tailnetActive,
      t3ConnectConfigured: isAgentCallbackConfigured(config) || companies.some(c => c.t3Connect.configured),
      pullsReviewConfigured: Boolean(config.pullsReviewBaseUrl) || companies.some(c => c.pullsReviewUrl),
    },
  };
}

export function inboxSummary({ companies, totalPending }) {
  const byCompany = Object.fromEntries(companies.map(({ id, name, counts, nextDeepLink }) => [id, {
    pending: counts.totalOpen, urgent: counts.designAdjust + counts.reelsAdjust + counts.textsAdjust,
    label: name, deepLink: nextDeepLink,
  }]));
  return { ok: true, studio: "creative", healthy: true, totalPending, byCompany };
}
