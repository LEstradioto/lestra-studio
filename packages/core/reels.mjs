import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { assertReviewedContent, restoreCatalogItem } from "./catalog.mjs";
import { roundFields, seenFields, isUnread } from "./bundles.mjs";
import fs from "node:fs";
import path from "node:path";
import {
  PROJECTS_DIR,
  assertSafeSegment,
  newId,
  resolveInside,
  slugify,
  writeJsonAtomic,
} from "./storage.mjs";
import { checkCompliance, loadProject, projectDataDir, readCatalogSnapshot, archiveCatalogItems, withCatalogWrite } from "./projects.mjs";

const APPROVED = new Set(["approved_draft", "ready_for_final", "final"]);
const VALID_REEL_STATUSES = new Set([
  "draft",
  "needs_changes",
  "approved_draft",
  "ready_for_final",
  "final",
  "discarded",
]);

// The optional renderer performs its own upsert during the same CLI push.
const renderNotes = new AsyncLocalStorage();
export function withReelRenderNote(note, render) {
  return renderNotes.run(note, render);
}

function reelsDir(projectId, rootDir) {
  return path.join(projectDataDir(projectId, rootDir), "reels");
}

export function safeRenderRel(ref, rendersDir) {
  if (typeof ref !== "string" || !ref || /[\\:\x00-\x1f]/.test(ref) || ref.includes("..")) return null;
  const parts = ref.split("/");
  if (parts.some(part => !part || part === ".")) return null;
  if (parts.length !== 1 && !(parts.length === 2 && parts[0] === "prev-rounds") &&
      !(parts.length === 3 && parts[0] === "video-diffs" && /^[a-zA-Z0-9][\w.-]{0,80}$/.test(parts[1]))) return null;
  if (rendersDir) {
    let file = rendersDir;
    for (const part of parts) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) return null;
      file = resolveInside(file, part);
    }
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) return null;
  }
  return ref;
}

function renderFile(dir, ref) {
  if (!safeRenderRel(ref, dir)) return null;
  const file = resolveInside(dir, ref);
  return fs.existsSync(file) ? file : null;
}

function cloneVideo(source, dest) {
  const tmp = dest + "." + newId("copy");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function copyRenderVideo(source, rendersDir, ref) {
  if (!safeRenderRel(ref, rendersDir) || !fs.lstatSync(source).isFile()) throw new Error("Unsafe render path");
  cloneVideo(source, resolveInside(rendersDir, ref));
  return ref;
}

function normalizeVideoDiff(diff, dir) {
  if (!diff || typeof diff !== "object" || Array.isArray(diff)) return null;
  const list = value => Array.isArray(value) ? value : [];
  const positive = value => Number.isFinite(value) ? Math.max(0, value) : 0;
  const score = value => Math.min(1, positive(value));
  return {
    durationSec: positive(diff.durationSec), sampleFps: positive(diff.sampleFps),
    maxDiff: score(diff.maxDiff), avgDiff: score(diff.avgDiff),
    samples: list(diff.samples).map(score),
    peaks: list(diff.peaks).filter(p => Number.isFinite(p?.t)).map(p => ({
      t: positive(p.t), score: score(p.score), label: String(p.label || ""),
    })),
    stripFrames: list(diff.stripFrames).filter(f => Number.isFinite(f?.t) && safeRenderRel(f.file, dir))
      .map(f => ({ t: positive(f.t), file: f.file })),
  };
}

const round3 = value => Math.round(value * 1000) / 1000;
const label = (value, max = 120) => String(value ?? "").trim().slice(0, max);

/** Optional synced transcript: `[{ start, end, speaker?, text }]`, sorted by start time. */
export function normalizeTranscript(lines) {
  if (!Array.isArray(lines)) return [];
  return lines.slice(0, 2000)
    .filter(line => line && Number.isFinite(line.start) && label(line.text, 2000))
    .map(line => {
      const start = Math.max(0, line.start);
      const speaker = label(line.speaker, 80);
      return {
        start: round3(start), end: round3(Number.isFinite(line.end) && line.end > start ? line.end : start),
        ...(speaker && { speaker }), text: label(line.text, 2000),
      };
    })
    .sort((a, b) => a.start - b.start);
}

/** Optional revisions under one reel: `[{ version, label, video, durationSec, createdAt, note }]`. */
export function normalizeVersions(list, rendersDir) {
  if (!Array.isArray(list)) return [];
  const byVersion = new Map();
  for (const entry of list.slice(0, 64)) {
    const version = Number(entry?.version);
    if (!Number.isInteger(version) || version < 1 || version > 9999) continue;
    const video = safeRenderRel(entry.video, rendersDir);
    if (!video) continue;
    byVersion.set(version, {
      version, label: label(entry.label), video,
      durationSec: Number.isFinite(entry.durationSec) ? Math.max(0, entry.durationSec) : null,
      createdAt: label(entry.createdAt, 40) || null, note: label(entry.note, 400),
    });
  }
  return [...byVersion.values()].sort((a, b) => a.version - b.version);
}

/** Optional final assets: `{ master4k, social1080p, captionsSrt, thumbnails: [{ label, file }] }`. */
export function normalizeDelivery(delivery, rendersDir) {
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) return null;
  const file = ref => safeRenderRel(ref, rendersDir);
  const thumbnails = (Array.isArray(delivery.thumbnails) ? delivery.thumbnails : []).slice(0, 24)
    .filter(thumb => thumb && file(thumb.file))
    .map((thumb, index) => ({ label: label(thumb.label, 80) || `Frame ${index + 1}`, file: thumb.file }));
  const out = {
    master4k: file(delivery.master4k), social1080p: file(delivery.social1080p),
    captionsSrt: file(delivery.captionsSrt), thumbnails,
  };
  return out.master4k || out.social1080p || out.captionsSrt || thumbnails.length ? out : null;
}

function reviewExtras(input, prev, rendersDir) {
  const pick = (key, normalize, empty) => {
    const value = normalize(input[key] !== undefined ? input[key] : prev[key], rendersDir);
    return empty(value) ? {} : { [key]: value };
  };
  const fps = Number(input.fps ?? prev.fps);
  return {
    ...(Number.isFinite(fps) && fps >= 1 && fps <= 240 ? { fps: round3(fps) } : {}),
    ...pick("transcript", normalizeTranscript, list => !list.length),
    ...pick("versions", normalizeVersions, list => !list.length),
    ...pick("delivery", normalizeDelivery, value => !value),
    ...(prev.feedbackReadyAt ? { feedbackReadyAt: prev.feedbackReadyAt, feedbackReadyRound: prev.feedbackReadyRound ?? null } : {}),
  };
}

function fileSize(file) {
  return file ? fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 : 0;
}

// What the UI needs to reveal each optional surface: which files exist and how large they are.
function reviewReadiness(reel, rendersDir) {
  const out = {};
  const versions = normalizeVersions(reel.versions, rendersDir);
  if (versions.length) out.versions = versions.map(v => ({ ...v, ready: Boolean(renderFile(rendersDir, v.video)) }));
  const transcript = normalizeTranscript(reel.transcript);
  if (transcript.length) out.transcript = transcript;
  const delivery = normalizeDelivery(reel.delivery, rendersDir);
  if (delivery) {
    const sizes = {};
    for (const ref of [delivery.master4k, delivery.social1080p, delivery.captionsSrt, ...delivery.thumbnails.map(t => t.file)]) {
      const size = ref ? fileSize(renderFile(rendersDir, ref)) : 0;
      if (size) sizes[ref] = size;
    }
    out.delivery = delivery;
    out.deliverySizes = sizes;
    out.deliveryReady = Object.keys(sizes).length > 0;
  }
  return out;
}

const videoHashCache = new Map();
const VIDEO_HASH_CACHE_MAX = 1024;

function videoFileDigest(file) {
  const st = fs.statSync(file, { bigint: true });
  const cached = videoHashCache.get(file);
  if (
    cached &&
    cached.size === st.size &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.ino === st.ino
  ) {
    videoHashCache.delete(file);
    videoHashCache.set(file, cached);
    return cached.digest;
  }
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let bytes;
    while ((bytes = fs.readSync(fd, buf)) > 0) hash.update(buf.subarray(0, bytes));
  } finally {
    fs.closeSync(fd);
  }
  const digest = hash.digest("hex");
  if (cached) videoHashCache.delete(file);
  else if (videoHashCache.size >= VIDEO_HASH_CACHE_MAX) {
    videoHashCache.delete(videoHashCache.keys().next().value);
  }
  videoHashCache.set(file, { size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, digest });
  return digest;
}

function reelHash(reel, rendersDir) {
  function videoHash(ref) {
    if (!ref) return null;
    const file = renderFile(rendersDir, ref);
    if (!file) return ["ref", ref];
    return ["file", videoFileDigest(file)];
  }
  return createHash("sha256").update(JSON.stringify([
    reel.title, reel.script || "", videoHash(reel.draftVideo), videoHash(reel.finalVideo),
    reel.hook || "", reel.scenes || [],
  ])).digest("hex");
}

function reelTracking(reel) {
  return { ...roundFields(reel), contentHash: reel.contentHash ?? null, unread: isUnread(reel) };
}

export function listArchivedReels(projectId, rootDir = PROJECTS_DIR) {
  return readCatalogSnapshot(reelsDir(projectId, rootDir), "archive").items.map(r => ({ ...r, ...reelTracking(r) }));
}

export function unarchiveReel(projectId, reelId, rootDir = PROJECTS_DIR) {
  return restoreCatalogItem(reelsDir(projectId, rootDir), reelId, {
    kind: "reel", eligible: reel => reel.status === "discarded",
    reopen: () => ({ status: "draft", discardReason: "" }),
  });
}

export function archiveSettledReels(projectId, { dryRun = false, includeFinal = true, includeDiscarded = true, blocked = new Set() } = {}, rootDir = PROJECTS_DIR) {
  const eligible = reel => !blocked.has(reel.id) && ((includeFinal && reel.status === "final") || (includeDiscarded && reel.status === "discarded"));
  const archivedReels = archiveCatalogItems(reelsDir(projectId, rootDir), eligible, { dryRun });
  return { archivedReels };
}

export function listReels(projectId, rootDir = PROJECTS_DIR) {
  const proj = loadProject(projectId, rootDir);
  const raw = readCatalogSnapshot(reelsDir(projectId, rootDir), "catalog");
  const rendersDir = path.join(projectDataDir(projectId, rootDir), "renders");
  return (Array.isArray(raw.items) ? raw.items : []).map((r) => {
    const previousRoundVideo = safeRenderRel(r.previousRoundVideo, rendersDir);
    const draftPath = renderFile(rendersDir, r.draftVideo);
    let draftSig = "";
    if (draftPath) {
      try {
        const st = fs.statSync(draftPath);
        draftSig = `${st.size}-${Math.round(st.mtimeMs)}`;
      } catch {}
    }
    const fullText = [r.title, r.hook, r.script, ...(r.scenes || []).map((s) => `${s.headline || ""} ${s.caption || ""}`)].join(" ");
    return {
      ...r, ...reelTracking(r),
      contentHash: reelHash(r, rendersDir),
      draftReady: Boolean(draftPath),
      draftSig,
      thumbReady: Boolean(renderFile(rendersDir, r.thumbnail)),
      finalReady: Boolean(renderFile(rendersDir, r.finalVideo)),
      previousRound: r.previousRound ?? null,
      previousRoundVideo,
      previousRoundReady: Boolean(renderFile(rendersDir, previousRoundVideo)),
      videoDiff: normalizeVideoDiff(r.videoDiff, rendersDir),
      ...reviewReadiness(r, rendersDir),
      compliance: checkCompliance(proj, fullText),
    };
  });
}

export function upsertReel(projectId, input, rootDir = PROJECTS_DIR) {
  const dir = reelsDir(projectId, rootDir);
  return withCatalogWrite(dir, () => writeReel(projectId, input, dir, rootDir));
}

function writeReel(projectId, input, dir, rootDir, humanEdit = false) {
  const raw = readCatalogSnapshot(dir, "catalog");
  const items = Array.isArray(raw.items) ? [...raw.items] : [];
  const id = input.id ? assertSafeSegment(input.id, "reelId") : assertSafeSegment(slugify(input.title || newId("reel")), "reelId");
  const idx = items.findIndex((i) => i.id === id);
  const now = new Date().toISOString();
  const prev = idx >= 0 ? items[idx] : {};

  const status = input.status || prev.status || "draft";
  if (!VALID_REEL_STATUSES.has(status)) {
    throw new Error(`Invalid reel status: ${status}`);
  }

  const next = {
    id,
    title: String(input.title ?? prev.title ?? id).trim(),
    hook: String(input.hook ?? prev.hook ?? "").trim(),
    audience: String(input.audience ?? prev.audience ?? "General").trim(),
    tag: String(input.tag ?? prev.tag ?? "Reel").trim(),
    version: Number(input.version ?? prev.version ?? 1),
    status,
    durationSec: Number(input.durationSec ?? prev.durationSec ?? 30),
    script: String(input.script ?? prev.script ?? "").trim(),
    scenes: Array.isArray(input.scenes) ? input.scenes : (prev.scenes || []),
    draftVideo: input.draftVideo !== undefined ? input.draftVideo : (prev.draftVideo || null),
    thumbnail: input.thumbnail !== undefined ? input.thumbnail : (prev.thumbnail || null),
    finalVideo: input.finalVideo !== undefined ? input.finalVideo : (prev.finalVideo || null),
    discardReason: input.discardReason !== undefined ? input.discardReason : (prev.discardReason || ""),
    sourceThreadId: input.sourceThreadId !== undefined ? String(input.sourceThreadId || "").trim() : (prev.sourceThreadId || ""),
    callbackUrl: input.callbackUrl !== undefined ? String(input.callbackUrl || "").trim() : (prev.callbackUrl || ""),
    lastNotifiedAt: input.lastNotifiedAt !== undefined ? input.lastNotifiedAt : (prev.lastNotifiedAt || null),
    createdAt: prev.createdAt || now,
    updatedAt: now,
  };

  const rendersDir = path.join(path.dirname(dir), "renders");
  Object.assign(next, reviewExtras(input, prev, rendersDir));
  if (idx >= 0) prev.contentHash ??= reelHash(prev, rendersDir);
  next.contentHash = reelHash(next, rendersDir);
  if (humanEdit) assertReviewedContent(prev, next.contentHash, prev.status ?? "draft", input);
  const contentChanged = idx >= 0 && next.contentHash !== (prev.approvedHash || prev.contentHash);
  const changed = contentChanged && !humanEdit;
  const revoked = changed && APPROVED.has(prev.status);
  const staleRetry = !humanEdit && prev.staleDecision && APPROVED.has(status);
  if (revoked || staleRetry) next.status = "draft";
  next.staleDecision = revoked ? prev.status : humanEdit && input.status ? null : prev.staleDecision ?? null;
  next.approvedHash = APPROVED.has(next.status) ? next.contentHash : null;
  Object.assign(next, roundFields(prev, changed, input.agentNote ?? renderNotes.getStore()));
  if (humanEdit) Object.assign(next, seenFields(next, false));

  const explicit = input.previousRoundVideo !== undefined ? input.previousRoundVideo : input.beforeVideo;
  const previousRound = prev.round || 1;
  // The renderer can overwrite the same filename before calling upsert.
  const cached = resolveInside(dir, id + ".current-draft");
  const draft = renderFile(rendersDir, next.draftVideo);
  const hasCache = fs.lstatSync(cached, { throwIfNoEntry: false })?.isFile();
  next.previousRoundVideo = safeRenderRel(prev.previousRoundVideo, rendersDir);
  next.previousRound = prev.previousRound ?? null;
  if (explicit !== undefined) {
    next.previousRoundVideo = safeRenderRel(explicit, rendersDir);
    next.previousRound = next.previousRoundVideo ? (input.previousRound ?? Math.max(1, next.round - 1)) : null;
  } else if (changed && safeRenderRel(prev.draftVideo)) {
    const source = hasCache ? cached : renderFile(rendersDir, prev.draftVideo);
    const ext = path.extname(prev.draftVideo) || ".mp4";
    next.previousRoundVideo = source ? copyRenderVideo(source, rendersDir, `prev-rounds/${id}-r${previousRound}${ext}`) : null;
    next.previousRound = source ? previousRound : null;
  }
  const resetDiff = changed || next.draftVideo !== prev.draftVideo || next.previousRoundVideo !== (prev.previousRoundVideo ?? null);
  next.videoDiff = normalizeVideoDiff(input.videoDiff !== undefined ? input.videoDiff : resetDiff ? null : prev.videoDiff, rendersDir);
  if (draft && (!hasCache || idx < 0 || changed || next.draftVideo !== prev.draftVideo)) cloneVideo(draft, cached);
  if (!draft && hasCache) fs.unlinkSync(cached);

  if (idx >= 0) items[idx] = next;
  else items.push(next);

  writeJsonAtomic(path.join(dir, "catalog.json"), { ...raw, updatedAt: now, items });
  return listReels(projectId, rootDir).find((r) => r.id === id);
}

export function updateReelStatus(projectId, reelId, patch, rootDir = PROJECTS_DIR) {
  const dir = reelsDir(projectId, rootDir);
  return withCatalogWrite(dir, () => {
    const found = readCatalogSnapshot(dir, "catalog").items.some(i => i.id === reelId);
    if (!found) throw new Error(`Reel not found: ${reelId}`);
    return writeReel(projectId, { ...patch, id: reelId }, dir, rootDir, true);
  });
}

// Global turns stamp only reviewed rounds. A metadata write must not generate new feedback.
export function stampFeedbackRounds(projectId, rounds, committedAt, rootDir = PROJECTS_DIR) {
  if (!rounds.size) return;
  const dir = reelsDir(projectId, rootDir);
  withCatalogWrite(dir, () => {
    const catalog = readCatalogSnapshot(dir, "catalog");
    for (const reel of catalog.items) {
      const round = rounds.get(reel.id);
      if (round && round === (reel.round || 1)) {
        Object.assign(reel, { feedbackReadyAt: committedAt, feedbackReadyRound: round });
      }
    }
    writeJsonAtomic(path.join(dir, "catalog.json"), catalog);
  });
}

/** Close the reviewer's round: stamp when feedback became ready, and flag an undecided draft for changes. */
export function markReelFeedbackReady(projectId, reelId, rootDir = PROJECTS_DIR) {
  const dir = reelsDir(projectId, rootDir);
  return withCatalogWrite(dir, () => {
    const catalog = readCatalogSnapshot(dir, "catalog");
    const reel = catalog.items.find(r => r.id === reelId);
    if (!reel) throw Object.assign(new Error(`Reel not found: ${reelId}`), { statusCode: 404 });
    const now = new Date().toISOString();
    reel.feedbackReadyAt = now;
    reel.feedbackReadyRound = reel.round || 1;
    if ((reel.status || "draft") === "draft") reel.status = "needs_changes";
    reel.updatedAt = now;
    writeJsonAtomic(path.join(dir, "catalog.json"), { ...catalog, updatedAt: now });
    return listReels(projectId, rootDir).find(r => r.id === reelId);
  });
}

export function setReelSeen(projectId, reelId, unread, rootDir = PROJECTS_DIR) {
  const dir = reelsDir(projectId, rootDir);
  return withCatalogWrite(dir, () => {
    const catalog = readCatalogSnapshot(dir, "catalog");
    const reel = catalog.items.find(r => r.id === reelId);
    if (!reel) throw Object.assign(new Error("Reel not found"), { statusCode: 404 });
    reel.contentHash ??= reelHash(reel, path.join(path.dirname(dir), "renders"));
    Object.assign(reel, roundFields(reel), seenFields(reel, unread));
    writeJsonAtomic(path.join(dir, "catalog.json"), catalog);
  });
}

export function resolveRenderFile(projectId, fileName, rootDir = PROJECTS_DIR) {
  return renderFile(path.join(projectDataDir(projectId, rootDir), "renders"), fileName);
}
