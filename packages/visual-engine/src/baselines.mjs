import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SNAPSHOT_SUFFIXES, snapshotPaths, loadBundle, localAsset, resolveBundleAssetPath } from "../../core/bundles.mjs";
import { PROJECTS_DIR, assertSafeSegment, resolveInside, slugify, writeJsonAtomic } from "../../core/storage.mjs";
import { decodePng } from "./png.mjs";
import { loadVisualConfig } from "./capture.mjs";

const journal = ".visual-engine-rollback";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function safePath(root, rel) {
  if (typeof root !== "string" || !root.trim() || typeof rel !== "string" || path.isAbsolute(rel) ||
      /[\\\0]/.test(rel) || rel.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid baseline path");
  }
  const file = resolveInside(root, rel);
  for (let current = file; ; current = path.dirname(current)) {
    const info = stat(current);
    if (info?.isSymbolicLink()) throw new Error(`Unsafe symlink in baseline path: ${rel}`);
    if (current === path.resolve(root)) break;
  }
  return file;
}

function targetPath(root, rel) {
  if (typeof rel !== "string" || rel.split("/")[0].toLowerCase() === journal ||
      !/\.(?:png|aria\.(?:json|txt)|dom\.json)$/i.test(rel)) throw new Error("Invalid baseline target");
  const file = safePath(root, rel);
  const info = stat(file);
  if (info && !info.isFile()) throw new Error(`Expected a regular baseline file: ${rel}`);
  return file;
}

function skipReason(item) {
  if (["capture_error", "missing"].includes(item.baselineState)) return "invalid_capture";
  if (item.staleDecision) return "stale";
  if (item.decision !== "approved") return "not_approved";
  if (!item.pairHash || item.decisionHash !== item.pairHash) return "stale";
  if (item.unread) return "unread";
  if (!item.afterImage) return "missing_file";
}

// Ensure the reviewed candidate still matches the clone captured during import.
function matchesRound(bundle, item, data) {
  const slug = slugify(item.id);
  const key = item.id === slug ? slug : slug + "~" + sha256(item.id).slice(0, 24);
  const clone = localAsset(bundle.dir, "_round-images/" + key + path.extname(item.afterImage));
  return !clone || data.equals(fs.readFileSync(clone));
}

function atomicCopy(source, target, expectedHash, previousHash) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
  try {
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
    if (expectedHash && sha256(fs.readFileSync(tmp)) !== expectedHash) throw new Error("Candidate changed during promotion");
    if (previousHash !== undefined) verifyDestination(target, previousHash);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function fileHash(file) {
  return file && stat(file) ? sha256(fs.readFileSync(file)) : null;
}

function verifyDestination(target, expected) {
  if (fileHash(target) !== expected) throw new Error(`Baseline changed since review: ${path.basename(target)}`);
}

function applyBatch(changes, finish) {
  const applied = [];
  try {
    for (const change of changes) {
      if (change.source) atomicCopy(change.source, change.target, change.hash, change.previousHash);
      else fs.unlinkSync(change.target);
      applied.push(change);
    }
    finish?.();
  } catch (error) {
    for (const { target, undo } of applied.reverse()) {
      if (undo) atomicCopy(undo, target);
      else fs.rmSync(target, { force: true });
    }
    throw error;
  }
}

export function promoteApprovedBaselines({ projectId, bundleId, baselinesDir, dryRun = false, rootDir = PROJECTS_DIR }) {
  const bundle = loadBundle(projectId, bundleId, rootDir);
  if (!bundle) throw new Error(`Bundle not found: ${bundleId}`);
  if (bundle.kind !== "regression") throw new Error("Only regression bundles can promote baselines");
  if (bundle.run?.axis === "cross_browser") throw new Error("Cannot promote cross_browser comparisons");

  const promoted = [], skipped = [], files = new Map();
  const asset = rel => resolveBundleAssetPath(projectId, bundleId, rel, rootDir);
  for (const item of bundle.items) {
    const { id, pairHash, afterImage } = item;
    let reason = item.afterImage && !asset(afterImage) ? "missing_file" : skipReason(item);
    const source = !reason && asset(afterImage);
    if (!reason && !source) reason = "missing_file";
    const data = !reason && fs.readFileSync(source);
    if (!reason && (!/\.png$/i.test(afterImage) || !decodePng(data))) reason = "invalid_capture";
    if (!reason && !matchesRound(bundle, item, data)) reason = "stale";
    if (reason) {
      skipped.push({ id, reason });
      continue;
    }
    const targetRel = afterImage.replace(/^depois\//, "");
    const add = (rel, file, before) => {
      const target = targetPath(baselinesDir, rel);
      if (files.has(target)) throw new Error(`Duplicate baseline target: ${rel}`);
      const previousHash = fileHash(before);
      verifyDestination(target, previousHash);
      if (!file) return;
      const hadPrevious = previousHash !== null;
      const entry = {
        id, targetRel: rel, hadPrevious, backupRel: hadPrevious ? "previous/" + rel : null,
        promotedSha256: fileHash(file), pairHash,
      };
      files.set(target, { source: file, target, entry, previousHash });
    };
    const before = item.beforeImage && asset(item.beforeImage);
    if (item.baselineState !== "new" && !before) throw new Error(`Missing reviewed baseline: ${id}`);
    add(targetRel, source, before);
    for (const suffix of SNAPSHOT_SUFFIXES) {
      const rel = targetRel.slice(0, -4) + suffix;
      const candidate = snapshotPaths(afterImage, suffix, true).map(asset).find(Boolean);
      const baseline = snapshotPaths(item.beforeImage, suffix, false).map(asset).find(Boolean);
      add(rel, candidate, baseline);
    }
    promoted.push({ id, targetRel, pairHash });
  }

  let rollbackId = null;
  if (!dryRun && files.size) {
    // Bind the staged file digests to a fresh review read before writing the journal.
    const reviewed = loadBundle(projectId, bundleId, rootDir);
    const approved = new Map(reviewed?.items.filter(item => !skipReason(item)).map(item => [item.id, item.pairHash]));
    if (reviewed?.kind !== "regression" || reviewed.run?.axis === "cross_browser" ||
        promoted.some(item => approved.get(item.id) !== item.pairHash)) {
      throw new Error("Approval changed during promotion");
    }
    rollbackId = randomUUID();
    const dir = safePath(baselinesDir, journal + "/" + rollbackId);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir);
    const entries = [], changes = [];
    for (const { source, target, entry, previousHash } of files.values()) {
      const undo = entry.hadPrevious ? safePath(dir, entry.backupRel) : null;
      if (undo) atomicCopy(target, undo, previousHash);
      entries.push(entry);
      changes.push({ source, target, hash: entry.promotedSha256, previousHash, undo });
    }
    writeJsonAtomic(path.join(dir, "manifest.json"), {
      rollbackId, projectId, bundleId, createdAt: new Date().toISOString(), entries,
    });
    applyBatch(changes);
  }
  return { ok: true, dryRun, projectId, bundleId, rollbackId, promoted, skipped };
}

export function revertBaselines({ baselinesDir, rollbackId, dryRun = false }) {
  rollbackId = assertSafeSegment(rollbackId, "rollbackId");
  const file = safePath(baselinesDir, `${journal}/${rollbackId}/manifest.json`);
  const dir = path.dirname(file);
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  if (manifest.rollbackId !== rollbackId || !Array.isArray(manifest.entries)) throw new Error("Invalid rollback manifest");
  if (manifest.revertedAt) throw new Error("Baseline rollback already reverted");
  const restored = [], removed = [], changes = new Map();
  for (const { targetRel, hadPrevious, backupRel, promotedSha256 } of manifest.entries) {
    const target = targetPath(baselinesDir, targetRel);
    if (typeof hadPrevious !== "boolean" || changes.has(target)) throw new Error("Invalid rollback entry");
    const source = hadPrevious ? safePath(dir, backupRel) : null;
    if (source && !stat(source)?.isFile()) throw new Error(`Missing backup: ${backupRel}`);
    if (!stat(target) || sha256(fs.readFileSync(target)) !== promotedSha256) {
      throw new Error(`Baseline changed since promotion: ${targetRel}`);
    }
    (hadPrevious ? restored : removed).push(targetRel);
    changes.set(target, { source, target });
  }
  if (!dryRun) {
    const temp = fs.mkdtempSync(path.join(dir, "revert-"));
    try {
      let i = 0;
      for (const change of changes.values()) {
        change.undo = path.join(temp, String(i++));
        fs.copyFileSync(change.target, change.undo);
      }
      applyBatch(changes.values(), () => writeJsonAtomic(file, { ...manifest, revertedAt: new Date().toISOString() }));
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  return { ok: true, dryRun, rollbackId, restored, removed };
}

function normalizedStem(value) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isValidPngFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(8);
    return fs.readSync(fd, header, 0, 8, 0) === 8 && header.equals(PNG_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function importLegacyBaselines({
  fromDir, configPath, baselinesDir, cwd = process.cwd(), dryRun = false, overwrite = false,
}) {
  const sourceDir = path.resolve(cwd, fromDir), destDir = path.resolve(cwd, baselinesDir);
  const { entries } = loadVisualConfig(configPath, cwd, { baseUrl: "http://localhost" });
  const names = new Set(fs.readdirSync(sourceDir, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name));
  const index = new Map();
  for (const name of names) {
    if (!/\.png$/i.test(name)) continue;
    const key = normalizedStem(name.slice(0, -4));
    // Avoid guessing when multiple files collapse to the same slug.
    index.set(key, index.has(key) ? null : name);
  }

  // Resolve candidates first so two scenarios never silently alias the same legacy PNG.
  const planned = [];
  const sourceClaims = new Map();
  for (const entry of entries) {
    const { id, scenarioId, path: route, browser, viewport } = entry;
    const suffix = "_" + browser + "_" + viewport.name;
    const legacy = route && "Route_" + route.replaceAll("/", "-") + suffix;
    const exact = [id, legacy].filter(Boolean).map(stem => stem + ".png").find(name => names.has(name));
    const candidates = [id, legacy, scenarioId + suffix, route && route + suffix].filter(Boolean);
    const name = exact || candidates.map(stem => index.get(normalizedStem(stem))).find(Boolean) || null;
    if (name) {
      if (!sourceClaims.has(name)) sourceClaims.set(name, []);
      sourceClaims.get(name).push(id);
    }
    planned.push({ id, name });
  }

  const matched = [], unmatched = [], ambiguous = [];
  let skippedCount = 0;
  for (const { id, name } of planned) {
    if (!name) {
      unmatched.push(id);
      continue;
    }
    if (sourceClaims.get(name).length > 1) {
      ambiguous.push({ id, source: name, conflictsWith: sourceClaims.get(name).filter(other => other !== id) });
      unmatched.push(id);
      continue;
    }
    const sourcePng = safePath(sourceDir, name);
    if (!stat(sourcePng)?.isFile() || !isValidPngFile(sourcePng)) {
      unmatched.push(id);
      continue;
    }
    const target = targetPath(destDir, id + ".png");
    const skipped = !overwrite && Boolean(stat(target));
    matched.push({ id, source: name, target: id + ".png", skipped });
    if (skipped) {
      skippedCount++;
      continue;
    }
    for (const ext of [".aria.json", ".dom.json", ".aria.txt", ".png"]) {
      const file = ext === ".png" ? name : name.slice(0, -4) + ext;
      const destination = targetPath(destDir, id + ext);
      if (!names.has(file)) {
        // When overwriting a baseline PNG, remove stale sidecars if the replacement has none.
        if (overwrite && !dryRun && ext !== ".png" && stat(destination)?.isFile()) {
          fs.rmSync(destination, { force: true });
        }
        continue;
      }
      const source = safePath(sourceDir, file);
      if (!stat(source)?.isFile() || (!overwrite && stat(destination))) continue;
      if (!dryRun) atomicCopy(source, destination, undefined, overwrite ? undefined : null);
    }
  }
  return {
    ok: true, dryRun, totalScenarios: entries.length, matchedCount: matched.length,
    skippedCount, unmatchedCount: unmatched.length, matched, unmatched, ambiguous,
  };
}
