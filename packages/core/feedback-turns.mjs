import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, buildStudioUrls, readJsonSafe, withProjectFileLock, writeJsonAtomic } from "./storage.mjs";
import { agentCallbackTransport, isAgentCallbackConfigured } from "./config.mjs";
import { projectDir, listProjects } from "./projects.mjs";
import { listAnnotations, resolveAnnotationFrameFile } from "./annotations.mjs";
import { listBundles } from "./bundles.mjs";
import { listReels, stampFeedbackRounds } from "./reels.mjs";
import { listTexts } from "./texts.mjs";
import { listRecordings } from "./recordings.mjs";
import { buildPortfolio, projectCard } from "./portfolio.mjs";
import { feedbackRevision } from "./feedback.mjs";
import { recordProjectActivity } from "./history.mjs";

const fileFor = (id, root) => path.join(projectDir(id, root), ".feedback-turns.json");

export function readFeedbackTurns(id, root = PROJECTS_DIR) {
  const file = fileFor(id, root);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const history = stat?.isFile() && readJsonSafe(file, null);
  if (!Array.isArray(history?.turns) || !Number.isSafeInteger(history.lastCommittedRevision) ||
      !history.turns.every(turn => Array.isArray(turn?.routes) && turn.routes.every(route => route?.counts))) {
    return { lastCommittedRevision: 0, lastCommittedAt: null, lastTurnId: null, turns: [] };
  }
  return history;
}

export function loadFeedbackQueue(id, root) {
  return {
    bundles: listBundles(id, root), reels: listReels(id, root), texts: listTexts(id, root),
    annotations: listAnnotations(id, {}, root), recordings: listRecordings(id, {}, root),
  };
}

const emptyCounts = () => ({ design: 0, reels: 0, texts: 0, notes: 0, recordings: 0, total: 0 });
const labels = { design: "design", reels: "video", texts: "text", notes: "note", recordings: "recording" };
function summarize(counts) {
  return Object.entries(labels).filter(([key]) => counts[key]).map(([key, label]) =>
    counts[key] + " " + label + (counts[key] > 1 && key !== "design" ? "s" : "")).join(" · ") || "Feedback updated";
}

function formatRouteMessage(name, route, note) {
  return ["[Lestra Studio] " + name + " · " + route.summary, route.sourceThreadId, note,
    route.urls?.local, route.urls?.public, route.feedbackCommand].filter(Boolean).join("\n");
}

function routeWithMessage(name, route, note) {
  return { ...route, messageText: formatRouteMessage(name, route, note) };
}

function link(id, item, config) {
  const { targetType, targetId, bundleId, reelVersion, timeSec } = item;
  const target = targetType === "reel" ? { mode: "reels", reel: targetId, drawer: true }
    : targetType === "text_doc" ? { mode: "texts", text: "text:" + targetId }
    : targetType === "bundle_item" ? { mode: "design", review: bundleId, item: targetId }
    : targetType === "bundle" ? { mode: "design", review: bundleId || targetId }
    : { mode: "guide" };
  const urls = buildStudioUrls({ project: id, ...target }, config);
  if (target.reel) {
    for (const key of Object.keys(urls)) {
      if (Number.isFinite(timeSec)) urls[key] += "&t=" + timeSec;
      if (Number.isInteger(reelVersion)) urls[key] += "&rev=" + reelVersion;
    }
  }
  return urls;
}

function trimThread(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function collect(p, recordings, add) {
  const reels = new Map(p.reels.map(r => [r.id, r]));
  const texts = new Map(p.texts.map(t => [t.id, t]));
  const bundles = new Map(p.bundles.map(b => [b.id, b]));
  for (const b of p.bundles) {
    const batches = new Map();
    for (const entry of b.batchDecisions || []) {
      const { at, status, batchKind, itemIds } = entry || {};
      if (Array.isArray(itemIds)) for (const id of itemIds) batches.set(id, { at, status, batchKind });
    }
    for (const i of b.items) {
      const batch = batches.get(i.id);
      if (i.decision === "pending" && !i.comment && !batch &&
          !i.arena?.favorite && !i.arena?.noneChosen && !i.arena?.eliminated?.length) continue;
      add("design", trimThread(i.sourceThreadId) || trimThread(b.sourceThreadId), {
        targetType: "bundle_item", bundleId: b.id, id: i.id, targetId: i.id, title: i.title || b.title,
        decision: i.decision, comment: i.comment, round: i.round, pairHash: i.pairHash, decisionHash: i.decisionHash,
        staleDecision: i.staleDecision, unread: i.unread, variant: i.selectedVariant, arena: i.arena, batch,
      });
    }
    if (b.technicalPolishApproved) add("design", b.sourceThreadId, {
      targetType: "bundle", id: b.id, targetId: b.id, title: b.title, technicalPolishApproved: true,
    });
  }
  for (const r of p.reels) {
    if (!["needs_changes", "approved_draft", "ready_for_final", "discarded"].includes(r.status)) continue;
    add("reels", r.sourceThreadId, { targetType: "reel", id: r.id, targetId: r.id, title: r.title,
      status: r.status, round: r.round, version: r.version, discardReason: r.discardReason });
  }
  for (const t of p.texts) {
    if (!["approved", "needs_changes", "rejected"].includes(t.decision)) continue;
    add("texts", t.sourceThreadId, { targetType: "text_doc", id: t.id, targetId: t.id,
      title: t.title, decision: t.decision, round: t.round });
  }
  for (const a of p.annotations) {
    if (a.status !== "open") continue;
    let source, round, bundleId = a.bundleId;
    if (a.targetType === "reel") {
      const reel = reels.get(a.targetId);
      source = reel?.sourceThreadId;
      round = reel?.round;
    } else if (a.targetType === "text_doc") source = texts.get(a.targetId)?.sourceThreadId;
    else if (a.targetType === "bundle") source = bundles.get(bundleId || a.targetId)?.sourceThreadId;
    else if (a.targetType === "bundle_item") {
      const candidates = bundleId ? [] : p.bundles.filter(b => b.items.some(i => i.id === a.targetId));
      const bundle = bundleId ? bundles.get(bundleId) : candidates.length === 1 ? candidates[0] : null;
      bundleId = bundle?.id || bundleId;
      source = trimThread(bundle?.items.find(i => i.id === a.targetId)?.sourceThreadId) || trimThread(bundle?.sourceThreadId);
    } else if (a.targetType !== "project") continue;
    add("notes", source, { id: a.id, targetType: a.targetType, targetId: a.targetId, bundleId, round, source: a.source,
      text: a.text, pin: a.pin, quote: a.quote, timeSec: a.timeSec, timecodeFps: a.timecodeFps, author: a.author,
      parentId: a.parentId, reelVersion: a.reelVersion, frameFile: a.frameFile, frameStrokes: a.frameStrokes });
  }
  for (const r of recordings) {
    if (r.status !== "open" || r.acknowledgedByProjects?.includes(p.id) ||
        (r.projectId !== p.id && !r.projectsTouched?.includes(p.id))) continue;
    add("recordings", null, { id: r.id, title: r.title, ownerProjectId: r.projectId,
      targetType: r.targetType, targetId: r.targetId, bundleId: r.bundleId });
  }
}

// Both the HTTP snapshot and the full preview use this projection. Snapshots skip links and item payloads.
export function projectFeedback(p, company, allRecordings, history, { projectsDir, config, compact = false, note = "" }) {
  const { lastCommittedRevision, lastCommittedAt, lastTurnId } = history;
  const currentRevision = p.feedbackRevision;
  const counts = emptyCounts();
  const groups = new Map();
  const name = company.name;
  function group(thread) {
    const sourceThreadId = (typeof thread === "string" && thread.trim()) || company.t3ThreadId || null;
    if (!groups.has(sourceThreadId)) groups.set(sourceThreadId, {
      routeKey: p.id + "::" + (sourceThreadId || "default"), projectId: p.id, projectName: name,
      sourceThreadId, counts: emptyCounts(), items: [],
    });
    return groups.get(sourceThreadId);
  }
  if (currentRevision > lastCommittedRevision) {
    collect(p, allRecordings, (kind, thread, item) => {
      const route = group(thread);
      counts[kind]++;
      counts.total++;
      route.counts[kind]++;
      route.counts.total++;
      if (compact) return;
      if (item.frameFile) item.frameImagePath = resolveAnnotationFrameFile(p.id, item.frameFile, projectsDir);
      route.items.push({ kind, ...item, urls: link(p.id, item, config) });
    });
    // A resolution or deletion still needs to reach the previous recipient.
    if (lastCommittedRevision) {
      for (const route of history.turns.find(turn => turn.turnId === lastTurnId)?.routes || []) {
        if (route.counts.total) group(route.sourceThreadId);
      }
    }
  }
  const summary = { projectId: p.id, name, accent: company.accent, pendingItems: counts.total,
    routeCount: groups.size, currentRevision, lastCommittedRevision };
  if (compact) return summary;
  const feedbackCommand = "node bin/studio.mjs feedback --project " + p.id + " --ready --json";
  const routes = [...groups.values()].map(route => {
    const urls = route.items[0]?.urls || link(p.id, {}, config);
    const summary = summarize(route.counts);
    return routeWithMessage(name, { ...route, summary, urls, feedbackCommand }, note);
  });
  return { ...summary, counts, summary: summarize(counts), routes, lastCommittedAt, lastTurnId,
    messageText: routes.map(r => r.messageText).join("\n\n") };
}

export function buildGlobalFeedbackPreview(projectsDir = PROJECTS_DIR, config = {}, { projectIds, note, readOnly = true } = {}) {
  const projects = listProjects(projectsDir);
  if (projectIds !== undefined && (!Array.isArray(projectIds) ||
      projectIds.some(id => typeof id !== "string" || !projects.some(p => p.id === id)))) {
    throw Object.assign(new Error("Invalid projectIds"), { statusCode: 400 });
  }
  const queues = projects.map(p => ({ ...p, ...loadFeedbackQueue(p.id, projectsDir) }));
  const allRecordings = queues.flatMap(p => p.recordings);
  const { companies } = buildPortfolio(queues.map(p => projectCard(p, config)), config);
  const selected = queues.filter(p => !projectIds || projectIds.includes(p.id)).map(p => {
    p.feedbackRevision = feedbackRevision(p.id, projectsDir, p, allRecordings, { readOnly });
    return projectFeedback(p, companies.find(c => c.id === p.id), allRecordings, readFeedbackTurns(p.id, projectsDir),
      { projectsDir, config, note });
  });
  const pendingProjects = selected.filter(p => p.routeCount);
  return {
    pendingProjects, webhookConfigured: isAgentCallbackConfigured(config),
    callbackTransport: agentCallbackTransport(config),
    pendingRoutes: pendingProjects.reduce((n, p) => n + p.routeCount, 0),
    pendingItems: pendingProjects.reduce((n, p) => n + p.pendingItems, 0),
    lastCommittedAt: selected.map(p => p.lastCommittedAt).filter(Boolean).sort().at(-1) || null,
    messageText: pendingProjects.map(p => p.messageText).join("\n\n"),
  };
}

function compactTurn({ turnId, batchId, projectId, committedAt, feedbackRevision, transport, note, counts, summary, routes }) {
  return {
    turnId, batchId, projectId, committedAt, feedbackRevision, transport, note, counts, summary,
    routes: routes.map(({ routeKey, sourceThreadId, counts, deliveredAt, status }) =>
      ({ routeKey, sourceThreadId, counts, deliveredAt, status })),
  };
}

export function commitProjectTurn(turn, root, sendRoute) {
  const { projectId, feedbackRevision, routes } = turn;
  const file = fileFor(projectId, root);
  return withProjectFileLock(file + ".lock", async () => {
    const history = readFeedbackTurns(projectId, root);
    if (history.lastCommittedRevision >= feedbackRevision) return false;
    const last = history.turns.at(-1);
    const retry = last?.feedbackRevision === feedbackRevision;
    if (retry) {
      const incomingNote = turn.note;
      for (const key of ["turnId", "batchId", "committedAt", "note"]) turn[key] = last[key];
      if (turn.note !== incomingNote) {
        const name = turn.projectName || projectId;
        turn.routes = turn.routes.map(route => routeWithMessage(name, route, turn.note));
        turn.messageText = turn.routes.map(r => r.messageText).join("\n\n");
      }
    }
    const { turnId, committedAt } = turn;
    const record = compactTurn(turn);
    for (const route of record.routes) {
      const previous = retry && last.routes.find(r => r.routeKey === route.routeKey);
      route.deliveredAt = previous?.deliveredAt || null;
      route.status = route.deliveredAt ? "delivered" : "pending";
    }
    history.turns = history.turns.filter(t => t.turnId !== turnId).slice(-49).map(compactTurn);
    history.turns.push(record);
    const persist = () => writeJsonAtomic(file, history, { mode: 0o600 });
    // A webhook may run feedback --ready before it returns its HTTP response.
    persist();
    const results = await Promise.allSettled(record.routes.map(async (route, index) => {
      if (route.deliveredAt) return;
      try {
        await sendRoute(turn.routes[index]);
        route.status = "delivered";
        route.deliveredAt = new Date().toISOString();
      } catch (error) {
        route.status = "failed";
        throw error;
      } finally {
        persist();
      }
    }));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    const rounds = new Map();
    for (const { items } of turn.routes) for (const item of items) {
      if (item.targetType === "reel" && item.round) rounds.set(item.targetId, item.round);
    }
    stampFeedbackRounds(projectId, rounds, committedAt, root);
    Object.assign(history, { lastCommittedRevision: feedbackRevision, lastCommittedAt: committedAt, lastTurnId: turnId });
    persist();
    recordProjectActivity(projectId, { kind: "feedback_ready", targetType: "project", targetId: projectId,
      label: "Feedback Ready", meta: { turnId, feedbackRevision, batchId: turn.batchId } }, root);
    return true;
  }, { failFast: true });
}
