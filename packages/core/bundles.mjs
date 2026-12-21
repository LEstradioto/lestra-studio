import fs from "node:fs";
import path from "node:path";
import {
  PROJECTS_DIR, assertSafeSegment, ensureDir, readJsonSafe, resolveInside, slugify,
  writeJsonAtomic
} from "./storage.mjs";
import {
  KINDS, VALID_LIFECYCLE_STATES, ARCHIVE_DIR_NAME, OPEN_DECISIONS_FILE, LIFECYCLE_FILE,
  ROUNDS_FILE, PREVIOUS_IMAGES, CURRENT_IMAGES, ROUND_FILES, roundFields, localAsset,
  sha256, bundleKind, SNAPSHOT_SUFFIXES, snapshotPaths, itemHash, readRounds, bundleItems,
  bundleItemId, readBundleLifecycle, bundlesRoot, withBundleLock, mergeAgentAssessment
} from "./bundles-schema.mjs";
import { legacyDecisionsFile, legacyDecisionsPath, readBundleDecisions, writeBundleDecisions } from "./bundles-sidecar.mjs";
import { listBundles, loadBundle } from "./bundles-reader.mjs";

export { roundFields, isUnread, seenFields, localAsset, SNAPSHOT_SUFFIXES, snapshotPaths } from "./bundles-schema.mjs";
export { readBundleDecisions } from "./bundles-reader.mjs";
export { setBundleItemSeen, saveBundleDecision, saveBundleGroupDecision, saveBundleBatchDecision } from "./bundles-decisions.mjs";
export { getWatchedBundleFiles, listBundles, loadBundle, loadBundleItemDetail } from "./bundles-reader.mjs";

const PURGEABLE_MEDIA_DIRS = ["antes", "depois", "diffs", "_thumbs", "previews", PREVIOUS_IMAGES, CURRENT_IMAGES];

function dirSizeBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSizeBytes(full);
    else if (e.isFile()) {
      try { total += fs.statSync(full).size; } catch {}
    }
  }
  return total;
}

function archiveRoot(projectId, rootDir = PROJECTS_DIR) {
  return path.join(bundlesRoot(projectId, rootDir), ARCHIVE_DIR_NAME);
}

function copyBundleFiles(source, stage, skip, omitFiles = new Set(), overlay = null) {
  fs.cpSync(source, stage, {
    recursive: true, mode: fs.constants.COPYFILE_FICLONE,
    filter(file) {
      const rel = path.relative(source, file);
      if (skip.has(rel.toLowerCase())) return false;
      const stat = fs.lstatSync(file);
      if (overlay && rel) {
        const incoming = fs.lstatSync(path.join(overlay, rel), { throwIfNoEntry: false });
        if (incoming && !(stat.isDirectory() && incoming.isDirectory())) return false;
      }
      return stat.isDirectory() || (stat.isFile() && !omitFiles.has(rel));
    },
  });
}

function archiveKey(id) {
  const slug = slugify(id);
  return id === slug ? slug : `${slug}~${sha256(id).slice(0, 24)}`;
}

function imageExtension(file) {
  const ext = path.extname(file);
  return /^\.[a-z0-9]{1,16}$/i.test(ext) ? ext : "";
}

function copyImage(file, stage, rel) {
  const dest = resolveInside(stage, rel);
  ensureDir(path.dirname(dest));
  fs.copyFileSync(file, dest, fs.constants.COPYFILE_FICLONE);
}

function importRounds(active, stage, prevSpec, spec, note, inPlace) {
  const previous = readRounds(active);
  const oldItems = new Map(bundleItems(prevSpec).map((item, i) => [bundleItemId(item, i), item || {}]));
  // Keep one clone for producers that edit the active bundle in place.
  const cache = path.join(active, CURRENT_IMAGES);
  const cached = new Map();
  const hasCache = fs.lstatSync(cache, { throwIfNoEntry: false })?.isDirectory();
  const useOldSpec = !inPlace || !hasCache || !localAsset(active, ROUNDS_FILE);
  if (hasCache) {
    for (const name of fs.readdirSync(cache)) cached.set(path.parse(name).name, name);
  }
  ensureDir(path.join(stage, CURRENT_IMAGES));
  const rounds = Object.create(null);
  for (const [index, raw] of bundleItems(spec).entries()) {
    const item = raw || {};
    const id = bundleItemId(item, index);
    const old = oldItems.get(id);
    const prev = previous[id];
    const hash = itemHash(stage, item, bundleKind(spec));
    const oldHash = prev?.hash ?? (useOldSpec && old && itemHash(active, old, bundleKind(prevSpec)));
    const changed = Boolean(prevSpec && (oldHash ? hash !== oldHash : Boolean(prev)));
    const entry = {
      ...roundFields(prev, changed, item.agentNote || note), hash, hashVersion: 2,
      previousRound: null, previousRoundImage: null,
    };
    const key = archiveKey(id);
    const current = localAsset(stage, item.afterImage);
    if (changed) {
      const name = cached.get(key);
      const prior = (name && localAsset(active, CURRENT_IMAGES + "/" + name)) || (useOldSpec && localAsset(active, old?.afterImage));
      if (prior) {
        entry.previousRound = prev?.round || 1;
        entry.previousRoundImage = `${PREVIOUS_IMAGES}/${key}-r${entry.previousRound}${imageExtension(prior)}`;
        copyImage(prior, stage, entry.previousRoundImage);
      }
    } else if (!changed && prev?.previousRoundImage?.startsWith(PREVIOUS_IMAGES + "/")) {
      const file = localAsset(active, prev.previousRoundImage);
      entry.previousRound = prev.previousRound;
      entry.previousRoundImage = prev.previousRoundImage;
      if (file) copyImage(file, stage, entry.previousRoundImage);
    }
    if (current) copyImage(current, stage, `${CURRENT_IMAGES}/${key}${imageExtension(current)}`);
    rounds[id] = entry;
  }
  writeJsonAtomic(path.join(stage, ROUNDS_FILE), { items: rounds });
}

function stageBundleFiles(source, stage, active, spec, existing, prevSpec) {
  const reserved = new Set(ROUND_FILES);
  if (!existing || source === active) return copyBundleFiles(source, stage, reserved);

  // Preserve local extras, but never resurrect a missing incoming asset from the old bundle.
  const omitFiles = new Set();
  for (const item of bundleItems(spec)) {
    for (const suffix of SNAPSHOT_SUFFIXES) {
      for (const rel of [...snapshotPaths(item?.beforeImage, suffix, false), ...snapshotPaths(item?.afterImage, suffix, true)]) {
        omitFiles.add(path.normalize(rel));
      }
    }
    for (const media of [item, ...(Array.isArray(item?.variants) ? item.variants : [])]) {
      for (const ref of [media?.beforeImage, media?.afterImage, media?.previewHtml, media?.previewUrl]) {
        if (typeof ref === "string") omitFiles.add(path.normalize(ref));
      }
    }
  }
  const reviewStateFiles = [OPEN_DECISIONS_FILE, LIFECYCLE_FILE, legacyDecisionsFile()].filter(Boolean);
  const protectedFiles = new Set([...reserved, ...reviewStateFiles]);
  copyBundleFiles(active, stage, protectedFiles, omitFiles, source);
  copyBundleFiles(source, stage, prevSpec ? protectedFiles : reserved);
  for (const name of reviewStateFiles) {
    const file = localAsset(active, name);
    if (file) fs.copyFileSync(file, path.join(stage, name));
  }
}

// An interrupted two-rename swap is recovered under the same bundle lock on retry.
function beginImport(active, id) {
  const work = path.join(path.dirname(active), `.${id}.import`);
  const backup = path.join(work, "previous");
  if (fs.existsSync(work)) {
    const owner = localAsset(work, "bundle-id");
    if (!owner || fs.readFileSync(owner, "utf8") !== id) throw new Error("Bundle staging directory already in use");
    if (!fs.existsSync(active) && fs.existsSync(backup)) fs.renameSync(backup, active);
    fs.rmSync(work, { recursive: true });
  }
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, "bundle-id"), id);
  return work;
}

export function importBundle(
  projectId,
  sourceDir,
  { bundleId, kind, sourceThreadId, callbackUrl, contextDigest, lifecycleState, agentAssessment, note = "" } = {},
  rootDir = PROJECTS_DIR
) {
  const source = fs.realpathSync(sourceDir);
  const specPath = localAsset(source, "review-bundle.json");
  if (!specPath) throw new Error(`review-bundle.json not found in ${source}`);
  const manifest = fs.readFileSync(specPath, "utf8");
  const spec = JSON.parse(manifest);
  const id = assertSafeSegment(bundleId || slugify(spec.id || spec.title || path.basename(source)), "bundleId");
  const root = bundlesRoot(projectId, rootDir);
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Invalid bundles directory");
  const active = path.join(fs.realpathSync(ensureDir(root)), id);
  return withBundleLock(active, () => {
    if (active.startsWith(source + path.sep)) throw new Error("Bundle source contains its destination");
    const work = beginImport(active, id);
    const stage = path.join(work, "next");
    const backup = path.join(work, "previous");
    try {
      const existing = fs.lstatSync(active, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) throw new Error("Invalid bundle destination");
      const oldSpecFile = localAsset(active, "review-bundle.json");
      const prevSpec = oldSpecFile && JSON.parse(fs.readFileSync(oldSpecFile, "utf8"));
      stageBundleFiles(source, stage, active, spec, existing, prevSpec);
      if (fs.readFileSync(path.join(stage, "review-bundle.json"), "utf8") !== manifest) {
        throw new Error("Bundle manifest changed during import");
      }
      if (kind !== undefined) {
        if (!KINDS.has(kind)) throw new Error("Invalid bundle kind (expected design | regression | arena)");
        spec.kind = kind;
      }
      if (agentAssessment) spec.agentAssessment = mergeAgentAssessment(spec.agentAssessment, agentAssessment);
      if (kind !== undefined || agentAssessment) {
        writeJsonAtomic(path.join(stage, "review-bundle.json"), spec);
      }
      initializeBundleState(stage, spec, { sourceThreadId, callbackUrl, contextDigest, lifecycleState });
      importRounds(active, stage, prevSpec, spec, note, source === active);
      if (existing) fs.renameSync(active, backup);
      try {
        fs.renameSync(stage, active);
      } catch (err) {
        if (existing) fs.renameSync(backup, active);
        throw err;
      }
      fs.rmSync(backup, { recursive: true, force: true });
    } finally {
      if (!fs.existsSync(backup)) fs.rmSync(work, { recursive: true, force: true });
    }
    return loadBundle(projectId, id, rootDir);
  });
}

function initializeBundleState(dstDir, spec, { sourceThreadId, callbackUrl, contextDigest, lifecycleState }) {
  if (sourceThreadId || callbackUrl || contextDigest || lifecycleState) {
    const prevLc = readBundleLifecycle(dstDir, spec);
    const nextState = lifecycleState && VALID_LIFECYCLE_STATES.has(String(lifecycleState)) ? String(lifecycleState) : prevLc.state;
    writeJsonAtomic(path.join(dstDir, LIFECYCLE_FILE), {
      ...prevLc,
      state: nextState,
      ...(sourceThreadId ? { sourceThreadId: String(sourceThreadId).trim() } : {}),
      ...(callbackUrl ? { callbackUrl: String(callbackUrl).trim() } : {}),
      ...(contextDigest ? { contextDigest: String(contextDigest).trim() } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  const openPath = path.join(dstDir, OPEN_DECISIONS_FILE);
  const legacyPath = legacyDecisionsPath(dstDir);

  if (!fs.existsSync(openPath) && !(legacyPath && fs.existsSync(legacyPath))) {
    writeBundleDecisions(
      dstDir,
      {
        updatedAt: new Date().toISOString(),
        decisions: {},
        technicalPolishApproved: false,
        technicalPolishUpdatedAt: null,
      },
      spec
    );
  }
}

export function listArchivedBundles(projectId, rootDir = PROJECTS_DIR) {
  const dir = archiveRoot(projectId, rootDir);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const bDir = path.join(dir, e.name);
    const spec = readJsonSafe(path.join(bDir, "review-bundle.json"), null);
    if (!spec) continue;
    const meta = readJsonSafe(path.join(bDir, "_archived.json"), {});
    const decState = readBundleDecisions(bDir);
    const items = Array.isArray(spec.items) ? spec.items : [];
    const approved = items.filter((it, idx) => (decState.decisions[String(it.id || `item-${idx + 1}`)]?.status || "pending") === "approved").length;
    out.push({
      id: e.name,
      title: spec.title || e.name,
      total: items.length,
      approved,
      archivedAt: meta.archivedAt || null,
      reason: meta.reason || "",
      dir: bDir,
    });
  }
  return out.sort((a, b) => String(b.archivedAt || "").localeCompare(String(a.archivedAt || "")));
}

export function archiveBundle(projectId, bundleId, { reason = "", eligible, uniqueOnConflict = false } = {}, rootDir = PROJECTS_DIR) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const srcDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  return withBundleLock(srcDir, () => {
    if (eligible) {
      const current = loadBundle(projectId, bId, rootDir);
      if (!current || !eligible(current)) return null;
    }
    if (!fs.existsSync(path.join(srcDir, "review-bundle.json"))) {
      throw new Error(`Bundle not found: ${bId}`);
    }
    const archBase = ensureDir(archiveRoot(projectId, rootDir));
    let archiveId = bId;
    let dstDir = resolveInside(archBase, archiveId);
    if (fs.existsSync(dstDir)) {
      if (!uniqueOnConflict) {
        throw new Error(`Archived bundle already exists: ${bId}`);
      }
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
      let n = 0;
      do {
        const suffix = n === 0 ? stamp : `${stamp}-${n + 1}`;
        archiveId = `${bId.slice(0, 60)}-${suffix}`;
        dstDir = resolveInside(archBase, archiveId);
        n += 1;
      } while (fs.existsSync(dstDir) && n < 50);
    }
    const meta = {
      id: bId,
      archiveId,
      projectId,
      archivedAt: new Date().toISOString(),
      reason: String(reason || "").trim(),
    };
    writeJsonAtomic(path.join(srcDir, "_archived.json"), meta);
    fs.renameSync(srcDir, dstDir);
    return { ...meta, dir: dstDir };
  });
}

export function unarchiveBundle(projectId, bundleId, rootDir = PROJECTS_DIR) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const srcDir = resolveInside(archiveRoot(projectId, rootDir), bId);
  const dstDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  return withBundleLock(dstDir, () => {
    if (!fs.existsSync(path.join(srcDir, "review-bundle.json"))) {
      throw new Error(`Archived bundle not found: ${bId}`);
    }
    if (fs.existsSync(dstDir)) {
      throw new Error(`Active bundle already exists: ${bId}`);
    }
    fs.renameSync(srcDir, dstDir);
    const metaPath = path.join(dstDir, "_archived.json");
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    return loadBundle(projectId, bId, rootDir);
  });
}

export function setBundleLifecycle(projectId, bundleId, patch = {}, rootDir = PROJECTS_DIR) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const bDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  return withBundleLock(bDir, () => {
    const spec = readJsonSafe(path.join(bDir, "review-bundle.json"), null);
    if (!spec) throw new Error(`Bundle not found: ${bId}`);
    const prev = readBundleLifecycle(bDir, spec);
    const nextState = patch.state !== undefined ? String(patch.state) : prev.state;
    if (!VALID_LIFECYCLE_STATES.has(nextState)) {
      throw new Error(`Invalid lifecycle state: ${nextState} (expected open | submitted | resolved)`);
    }
    const now = new Date().toISOString();
    const next = {
      ...prev,
      state: nextState,
      ...(patch.sourceThreadId !== undefined ? { sourceThreadId: String(patch.sourceThreadId || "").trim() } : {}),
      ...(patch.callbackUrl !== undefined ? { callbackUrl: String(patch.callbackUrl || "").trim() } : {}),
      ...(patch.contextDigest !== undefined ? { contextDigest: String(patch.contextDigest || "").trim() } : {}),
      ...(patch.lastNotifiedAt !== undefined ? { lastNotifiedAt: patch.lastNotifiedAt } : {}),
      submittedAt: nextState === "submitted" ? (prev.submittedAt || now) : prev.submittedAt,
      resolvedAt: nextState === "resolved" ? (prev.resolvedAt || now) : (nextState === "open" ? null : prev.resolvedAt),
      updatedAt: now,
    };
    writeJsonAtomic(path.join(bDir, LIFECYCLE_FILE), next);
    return loadBundle(projectId, bId, rootDir);
  });
}

export function cleanupProjectBundles(projectId, { dryRun = false, keepMedia = false } = {}, rootDir = PROJECTS_DIR) {
  const active = listBundles(projectId, rootDir);
  const archived = [];
  const skipped = [];
  let freedBytes = 0;

  for (const b of active) {
    const state = b.lifecycle?.state || "open";
    if (state !== "resolved") {
      skipped.push({ id: b.id, state });
      continue;
    }
    let mediaBytes = 0;
    const purgedDirs = [];
    if (!keepMedia) {
      for (const sub of PURGEABLE_MEDIA_DIRS) {
        const subPath = path.join(b.dir, sub);
        if (fs.existsSync(subPath)) {
          mediaBytes += dirSizeBytes(subPath);
          purgedDirs.push(sub);
        }
      }
    }
    if (!dryRun) {
      const arch = archiveBundle(projectId, b.id, { reason: "cleanup: resolved" }, rootDir);
      if (!keepMedia) {
        for (const sub of purgedDirs) {
          const targetSub = path.join(arch.dir, sub);
          if (fs.existsSync(targetSub)) fs.rmSync(targetSub, { recursive: true, force: true });
        }
      }
    }
    freedBytes += mediaBytes;
    archived.push({ id: b.id, title: b.title, purgedDirs, freedBytes: mediaBytes });
  }

  return { dryRun: Boolean(dryRun), keepMedia: Boolean(keepMedia), archivedBundles: archived, skippedBundles: skipped, freedBytes };
}

export function resolveBundleAssetPath(projectId, bundleId, relPath, rootDir = PROJECTS_DIR) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const bDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  if (fs.lstatSync(path.dirname(bDir), { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  if (String(relPath).split("/").some(part => part.toLowerCase() === CURRENT_IMAGES)) return null;
  return localAsset(bDir, relPath);
}
