import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, readJsonSafe } from "./storage.mjs";
import { projectDataDir, withProjectFileLock } from "./projects.mjs";

export const KINDS = new Set(["design", "regression", "arena"]);
const BASELINE_STATES = new Set(["existing", "new", "missing", "capture_error", "removed"]);
export const INVALID_CAPTURES = new Set(["capture_error", "missing"]);

export const VALID_TRIAGE_PRIORITIES = new Set(["critical", "review", "auto_pass"]);
export const VALID_LIFECYCLE_STATES = new Set(["open", "submitted", "resolved"]);
export const ARCHIVE_DIR_NAME = "_archive";
export const OPEN_DECISIONS_FILE = "decisions.json";
export const LIFECYCLE_FILE = "_lifecycle.json";
export const ROUNDS_FILE = "_rounds.json";
export const PREVIOUS_IMAGES = "prev-rounds";
export const CURRENT_IMAGES = "_round-images";
export const ROUND_FILES = [ROUNDS_FILE, PREVIOUS_IMAGES, CURRENT_IMAGES];

// The three review catalogs share the same persisted clock and unread rule.
export function roundFields(prev = {}, changed = false, note = "") {
  const lastSeenAt = prev.lastSeenAt || null;
  // Even a push in the same millisecond as the last decision must be unread.
  const agentUpdatedAt = changed
    ? new Date(Math.max(Date.now(), (Date.parse(lastSeenAt) || 0) + 1)).toISOString()
    : prev.agentUpdatedAt || null;
  return {
    round: (prev.round || 1) + Number(changed), agentUpdatedAt,
    agentNote: changed ? String(note || "").trim() : prev.agentNote || "",
    lastSeenAt,
  };
}

export function isUnread({ agentUpdatedAt, lastSeenAt }) {
  return Boolean(agentUpdatedAt && (!lastSeenAt || agentUpdatedAt > lastSeenAt));
}

export function seenFields(entry, unread) {
  const now = new Date().toISOString();
  if (unread) return { agentUpdatedAt: entry.agentUpdatedAt || now, lastSeenAt: null };
  return { lastSeenAt: entry.agentUpdatedAt > now ? entry.agentUpdatedAt : now };
}

export function localAsset(dir, rel, dirCache = null) {
  if (typeof rel !== "string" || !rel || path.isAbsolute(rel) || /[\\\0]/.test(rel)) return null;
  const parts = rel.split("/");
  if (parts.includes("..") || Buffer.byteLength(rel) > 4096) return null;
  const checkDir = (p) => {
    if (dirCache && dirCache.has(p)) return dirCache.get(p);
    const ok = Boolean(fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory());
    if (dirCache) dirCache.set(p, ok);
    return ok;
  };
  if (!checkDir(dir)) return null;
  let file = dir;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (Buffer.byteLength(part) > 255) return null;
    file = path.join(file, part);
    if (i < parts.length - 1) {
      if (!checkDir(file)) return null;
    } else {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      return stat?.isFile() ? file : null;
    }
  }
  return null;
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function bundleKind(spec) {
  const kind = spec.kind || spec.intent;
  if (!kind && String(spec.source || "").toLowerCase().startsWith("vrt")) return "regression";
  return KINDS.has(kind) ? kind : "design";
}

export function baselineState(item, kind) {
  if (BASELINE_STATES.has(item.baselineState)) return item.baselineState;
  if (kind === "regression" && !item.beforeImage && item.afterImage && !item.variants?.length) return "new";
  return "existing";
}

export function normalizeRun(run) {
  if (!run || typeof run !== "object" || Array.isArray(run)) return null;
  const out = {};
  for (const key of ["runId", "producer", "producerVersion", "profile", "axis", "captureMode", "captureImage", "capturePlatform"]) {
    if (typeof run[key] === "string") out[key] = run[key].trim();
  }
  for (const key of ["expectedCount", "executedCount", "missingCount", "failedCaptureCount", "omitted"]) {
    if (Number.isSafeInteger(run[key]) && run[key] >= 0) out[key] = run[key];
  }
  if (Array.isArray(run.omitted)) out.omitted = run.omitted.filter(id => typeof id === "string");
  return out;
}

function ariaFindings(raw) {
  if (!Array.isArray(raw)) return [];
  const keys = ["severity", "selector", "role", "name", "before", "after", "detail", "bbox"];
  return raw.filter(Boolean).map(f => typeof f === "string" ? { detail: f } :
    Object.fromEntries(keys.filter(k => f[k] !== undefined).map(k => [k, f[k]])));
}

function captureStatus(raw) {
  return typeof raw === "string" ? raw.trim().toLowerCase() : null;
}

const FILE_HASH_CACHE = new Map();
const FILE_HASH_CACHE_MAX = 16384;

function cachedFileSha256(file) {
  const st = fs.lstatSync(file, { bigint: true });
  const cached = FILE_HASH_CACHE.get(file);
  if (
    cached &&
    cached.mtimeNs === st.mtimeNs &&
    cached.ctimeNs === st.ctimeNs &&
    cached.ino === st.ino &&
    cached.size === st.size
  ) {
    FILE_HASH_CACHE.delete(file);
    FILE_HASH_CACHE.set(file, cached);
    return cached.hex;
  }
  const hex = sha256(fs.readFileSync(file));
  if (cached) FILE_HASH_CACHE.delete(file);
  else if (FILE_HASH_CACHE.size >= FILE_HASH_CACHE_MAX) {
    FILE_HASH_CACHE.delete(FILE_HASH_CACHE.keys().next().value);
  }
  FILE_HASH_CACHE.set(file, {
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    ino: st.ino,
    size: st.size,
    hex,
  });
  return hex;
}

export const SNAPSHOT_SUFFIXES = [".aria.json", ".dom.json", ".aria.txt"];

export function snapshotPaths(image, suffix, candidate) {
  if (typeof image !== "string" || !/\.png$/i.test(image)) return [];
  const sibling = image.slice(0, -4) + suffix;
  return candidate ? [sibling, "snapshots/" + sibling.replace(/^depois\//, "")] : [sibling];
}

export function itemHash(dir, item, kind, dirCache = null, watchedFiles = null) {
  const asset = rel => {
    const file = localAsset(dir, rel, dirCache);
    if (file) {
      if (watchedFiles) watchedFiles.add(file);
      return ["file", cachedFileSha256(file)];
    }
    return ["ref", rel || ""];
  };
  const sidecars = [];
  if (kind === "regression") {
    for (const [index, image] of [item.beforeImage, item.afterImage].entries()) {
      for (const suffix of SNAPSHOT_SUFFIXES) {
        const paths = snapshotPaths(image, suffix, index === 1);
        const file = paths.map(rel => localAsset(dir, rel, dirCache)).find(Boolean);
        if (file) {
          if (watchedFiles) watchedFiles.add(file);
          sidecars.push([index, suffix, cachedFileSha256(file)]);
        }
      }
    }
  }
  const variants = (Array.isArray(item.variants) ? item.variants : []).map(v => [asset(v?.afterImage), asset(v?.previewHtml || v?.previewUrl)]);
  return sha256(JSON.stringify([
    asset(item.beforeImage), asset(item.afterImage), variants, asset(item.previewHtml || item.previewUrl),
    baselineState(item, kind), ariaFindings(item.eval?.ariaFindings), captureStatus(item.eval?.captureStatus), ...sidecars,
  ]));
}

export function readRounds(dir) {
  const file = localAsset(dir, ROUNDS_FILE);
  const rounds = Object.assign(Object.create(null), file ? JSON.parse(fs.readFileSync(file, "utf8")).items : {});
  // Older hashes omitted the baseline. Compare against the installed assets on upgrade.
  for (const entry of Object.values(rounds)) if (entry.hashVersion !== 2) delete entry.hash;
  return rounds;
}

export function bundleItems(spec) {
  return Array.isArray(spec?.items) ? spec.items : [];
}

export function bundleItemId(item, index) {
  return String(item?.id || `item-${index + 1}`);
}

export function defaultItemVariant(item) {
  return String(item.variants?.[0]?.id || "A");
}

export function variantId(variant, index) {
  return String(variant?.id || String.fromCharCode(65 + index));
}

export function isReference(id) {
  return /^(before|__before__|anchor)$/i.test(id.trim());
}

export function arenaVariantIds(variants) {
  return new Set(Array.isArray(variants) ? variants.map(variantId).filter(id => !isReference(id)) : []);
}

export function arenaState(saved, allowed, defaultBlind) {
  const eliminated = Array.isArray(saved?.eliminated) ? saved.eliminated.filter(id => allowed.has(id)) : [];
  return {
    eliminated: [...new Set(eliminated)],
    favorite: allowed.has(saved?.favorite) ? saved.favorite : null,
    blind: typeof saved?.blind === "boolean" ? saved.blind : defaultBlind,
    noneChosen: Boolean(saved?.noneChosen),
  };
}

export function sanitizePreviewUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.startsWith("/")) return s;
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {}
  return "";
}

export function readBundleLifecycle(bDir, spec = {}) {
  const raw = readJsonSafe(path.join(bDir, LIFECYCLE_FILE), {});
  const rawState = String(raw.state || spec.lifecycleState || "open");
  const state = rawState === "archived" || VALID_LIFECYCLE_STATES.has(rawState) ? rawState : "open";
  return {
    state,
    sourceThreadId: String(raw.sourceThreadId ?? spec.sourceThreadId ?? "").trim(),
    callbackUrl: String(raw.callbackUrl ?? spec.callbackUrl ?? "").trim(),
    contextDigest: String(raw.contextDigest ?? spec.contextDigest ?? "").trim(),
    submittedAt: typeof raw.submittedAt === "string" ? raw.submittedAt : null,
    resolvedAt: typeof raw.resolvedAt === "string" ? raw.resolvedAt : null,
    lastNotifiedAt: typeof raw.lastNotifiedAt === "string" ? raw.lastNotifiedAt : null,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}

export function bundlesRoot(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDataDir(projectId, rootDir), "bundles");
}

// The lock stays at the same path when the bundle moves in or out of the archive.
export function withBundleLock(activeDir, write) {
  return withProjectFileLock(path.join(path.dirname(activeDir), `.${path.basename(activeDir)}.lock`), write);
}

export function normalizeSchemaVersion(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

function normalizeSingleDim(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const w = Number(raw.w ?? raw.width);
  const h = Number(raw.h ?? raw.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return undefined;
  const out = { w, h };
  if (raw.dpr !== undefined && Number.isFinite(Number(raw.dpr))) {
    out.dpr = Number(raw.dpr);
  }
  return out;
}

export function normalizeDimensions(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const before = normalizeSingleDim(raw.before);
  const after = normalizeSingleDim(raw.after);
  if (!before && !after) return undefined;
  const out = {};
  if (before) out.before = before;
  if (after) out.after = after;
  return out;
}

export function normalizeAgentAssessment(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const out = {};
  if (typeof raw.summary === "string") out.summary = raw.summary.trim();
  if (["agent", "engine"].includes(raw.source)) out.source = raw.source;
  if (Array.isArray(raw.recommendations)) {
    out.recommendations = [];
    for (const rec of raw.recommendations) {
      if (!["approve", "review", "caution"].includes(rec?.verdict) ||
          !["id", "kind", "label", "rationale"].every(k => typeof rec[k] === "string" && rec[k].trim())) continue;
      const { id, kind, label, verdict, rationale, itemIds, source } = rec;
      if (itemIds !== undefined && (!Array.isArray(itemIds) ||
          !itemIds.every(id => typeof id === "string" && id.trim()))) continue;
      out.recommendations.push({
        id, kind, label, verdict, rationale,
        ...(itemIds && { itemIds: [...new Set(itemIds)] }),
        ...(["agent", "engine"].includes(source) && { source }),
      });
    }
  }
  if (out.summary || out.recommendations?.length) return out;
}

export function mergeAgentAssessment(base, override) {
  const current = normalizeAgentAssessment(base);
  if (!override) return current;
  const agent = normalizeAgentAssessment(override);
  if (!agent || (override.recommendations !== undefined &&
      (!Array.isArray(override.recommendations) || agent.recommendations?.length !== override.recommendations.length))) {
    throw new Error("Invalid agent assessment");
  }
  const byId = new Map(current?.recommendations?.map(r => [r.id, r]));
  for (const r of agent.recommendations || []) byId.set(r.id, { ...r, source: "agent" });
  return { ...current, ...agent, source: "agent", recommendations: [...byId.values()] };
}

export function normalizeEval(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const diffRaw = raw.diffPct ?? raw.scores?.pixelDiffPct;
  const diffPct = (typeof diffRaw === "number" || (typeof diffRaw === "string" && diffRaw.trim())) &&
    Number.isFinite(Number(diffRaw)) ? Number(diffRaw) : null;
  const status = raw.status ?? raw.scores?.verdict ?? null;
  const summary = typeof raw.summary === "string" ? raw.summary : typeof raw.vlmSummary?.critique === "string" ? raw.vlmSummary.critique : "";
  let rubrics = [];
  if (Array.isArray(raw.rubrics)) {
    rubrics = raw.rubrics.filter((entry) => entry && typeof entry === "object");
  } else if (raw.rubrics && typeof raw.rubrics === "object") {
    rubrics = Object.entries(raw.rubrics).map(([name, val]) =>
      val && typeof val === "object" ? { name, ...val } : { name, score: val }
    );
  }
  const boxes = Array.isArray(raw.boxes) ? raw.boxes : [];
  const provider = raw.provider ?? raw.vlmSummary?.provider ?? null;

  return {
    ...raw,
    diffPct,
    ariaFindings: ariaFindings(raw.ariaFindings),
    ...(raw.captureStatus !== undefined && { captureStatus: captureStatus(raw.captureStatus) }),
    status,
    summary,
    rubrics,
    boxes,
    provider,
  };
}

export function unchangedRegression(item) {
  const ev = item.eval;
  if (item.baselineState !== "existing" || !item.beforeImage || !item.afterImage || ev?.diffPct !== 0 ||
      item.decision !== "pending" || item.comment || item.unread || item.staleDecision) return false;
  const fails = value => /^(fail|failed|error|warn|warning|review)$/i.test(value);
  return !fails(ev.status) && !fails(ev.scores?.verdict) &&
    !ev.ariaFindings.some(f => !/^(low|info|pass)$/i.test(f.severity)) &&
    !(Array.isArray(ev.domFindings) && ev.domFindings.some(f => /^(high|medium|critical|warning)$/i.test(f?.severity))) &&
    !ev.rubrics.some(r => fails(r.status) || fails(r.verdict) || r.pass === false || r.passed === false ||
      (r.pass == null && r.score != null && (r.score < 0.7 || fails(r.score))));
}

export function normalizeBands(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  return {
    ...raw,
    version: Number.isFinite(Number(raw.version)) ? Number(raw.version) : 1,
    bands: Array.isArray(raw.bands) ? raw.bands : [],
    markers: Array.isArray(raw.markers) ? raw.markers : [],
  };
}

export function normalizeVideoDiff(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  return {
    ...raw,
    keyframes: Array.isArray(raw.keyframes) ? raw.keyframes : [],
  };
}

export function normalizeTriagePriority(raw, evalObj = null) {
  if (typeof raw === "string" && VALID_TRIAGE_PRIORITIES.has(raw)) {
    return raw;
  }
  const bucket = raw?.bucket || evalObj?.triagePriority?.bucket;
  if (bucket === "p0_regression") return "critical";
  if (bucket === "p1_visual_delta" || bucket === "p2_chrome_group") return "review";
  if (bucket === "p3_smart_pass") return "auto_pass";
  return undefined;
}

export function normalizeVariants(rawVariants) {
  if (!Array.isArray(rawVariants)) return undefined;
  return rawVariants.map((v, idx) => {
    const id = variantId(v, idx);
    const normalized = {
      ...v,
      id,
      label: v?.label !== undefined ? String(v.label) : id,
    };
    if (v?.afterImage !== undefined) normalized.afterImage = v.afterImage;
    if (v?.previewHtml) normalized.previewHtml = String(v.previewHtml).trim();
    if (v?.previewUrl) {
      const safe = sanitizePreviewUrl(v.previewUrl);
      if (safe) normalized.previewUrl = safe;
    }
    if (v?.previewViewport) normalized.previewViewport = v.previewViewport;
    const dims = normalizeSingleDim(v?.dimensions) || normalizeDimensions(v?.dimensions);
    if (dims) normalized.dimensions = dims;
    else if ("dimensions" in normalized && normalized.dimensions === undefined) delete normalized.dimensions;
    const ev = normalizeEval(v?.eval);
    if (ev) normalized.eval = ev;
    const bands = normalizeBands(v?.bands);
    if (bands) normalized.bands = bands;
    return normalized;
  });
}

export function normalizeChromeGroups(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((g) => g && typeof g === "object")
    .map((g, idx) => ({
      ...g,
      id: String(g.id || g.signature || `chrome-${idx + 1}`),
      label: String(g.label || g.id || g.signature || `Chrome Group ${idx + 1}`),
      ...(g.verified !== undefined && { verified: g.verified === true }),
      ...(g.excludedIds !== undefined && { excludedIds: Array.isArray(g.excludedIds) ? g.excludedIds.map(String) : [] }),
      itemIds: Array.isArray(g.itemIds) ? g.itemIds.map(String) : [],
    }));
}

export function normalizeEvalSummary(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  return { ...raw };
}

export function normalizeViewports(raw) {
  if (Array.isArray(raw)) return raw.map((v) => (v && typeof v === "object" ? { ...v } : v));
  if (raw && typeof raw === "object") return { ...raw };
  return undefined;
}
