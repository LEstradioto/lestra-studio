import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, assertSafeSegment, readJsonSafe, resolveInside } from "./storage.mjs";
import {
  INVALID_CAPTURES, VALID_TRIAGE_PRIORITIES, roundFields, isUnread, bundleKind,
  baselineState, normalizeRun, itemHash, readRounds, bundleItems, bundleItemId,
  arenaVariantIds, arenaState, sanitizePreviewUrl, readBundleLifecycle, bundlesRoot,
  normalizeAgentAssessment, OPEN_DECISIONS_FILE, localAsset, normalizeSchemaVersion, normalizeDimensions, normalizeEval, unchangedRegression,
  normalizeBands, normalizeVideoDiff, normalizeTriagePriority, normalizeVariants,
  normalizeChromeGroups, normalizeEvalSummary, normalizeViewports
} from "./bundles-schema.mjs";
import { readBundleDecisions as readSidecar, staleDecision } from "./bundles-sidecar.mjs";

// The legacy decision merger only returns per-item and technical polish fields.
export function readBatchHistory(dir) {
  const file = localAsset(dir, OPEN_DECISIONS_FILE);
  const history = file && readJsonSafe(file, null)?.batchHistory;
  return Array.isArray(history) ? history.slice(-50) : [];
}

export function readBundleDecisions(dir) {
  const state = readSidecar(dir);
  const history = readBatchHistory(dir);
  if (history.length) state.batchHistory = history;
  return state;
}

export function listBundles(projectId, rootDir = PROJECTS_DIR) {
  const dir = bundlesRoot(projectId, rootDir);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".") || e.name.startsWith("_")) continue;
    const bundlePath = path.join(dir, e.name, "review-bundle.json");
    if (!fs.existsSync(bundlePath)) continue;
    const loaded = loadBundle(projectId, e.name, rootDir);
    if (loaded) out.push(loaded);
  }
  return out.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

export function loadBundle(projectId, bundleId, rootDir = PROJECTS_DIR) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const bDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  const specPath = path.join(bDir, "review-bundle.json");
  const spec = readJsonSafe(specPath, null);
  if (!spec) return null;

  const decState = readSidecar(bDir);
  const rounds = readRounds(bDir);
  const kind = bundleKind(spec);
  const rawItems = bundleItems(spec);
  const items = new Array(rawItems.length);
  const surfaceSet = new Set();

  let approved = 0;
  let rejected = 0;
  let needsChanges = 0;
  let pending = 0;
  let unchanged = 0;

  for (let idx = 0; idx < rawItems.length; idx++) {
    const item = rawItems[idx] || {};
    const itemId = bundleItemId(item, idx);
    const tracking = rounds[itemId] || {};
    const saved = decState.decisions[itemId] || {};
    const surface = item.surface || item.category || "Geral";
    const variants = normalizeVariants(item.variants);
    const defaultVariant = variants?.length ? variants[0].id : "A";

    const pairHash = (kind !== "regression" && tracking.hash) || itemHash(bDir, item, kind);
    const stale = staleDecision(saved, tracking, pairHash, defaultVariant);
    const decision = stale ? "pending" : saved.status || "pending";
    surfaceSet.add(surface);

    const normalized = {
      ...item,
      id: itemId,
      ...roundFields(tracking),
      unread: isUnread(tracking),
      previousRound: tracking.previousRound ?? null,
      previousRoundImage: tracking.previousRoundImage ?? null,
      index: idx,
      surface,
      priority: item.priority || "media",
      decision,
      pairHash,
      baselineState: baselineState(item, kind),
      staleDecision: stale,
      decisionHash: saved.decisionHash ?? null,
      decisionRound: saved.decisionRound ?? null,
      selectedVariant: saved.variant || defaultVariant,
      arena: variants?.length > 1 || kind === "arena"
        ? arenaState(saved.arena, arenaVariantIds(variants), kind === "arena")
        : null,
      comment: saved.comment || "",
      updatedAt: saved.updatedAt || null,
    };

    if (variants) normalized.variants = variants;

    if (item.previewHtml) normalized.previewHtml = String(item.previewHtml).trim();
    if (item.previewUrl) {
      const safe = sanitizePreviewUrl(item.previewUrl);
      if (safe) normalized.previewUrl = safe;
      else delete normalized.previewUrl;
    }
    if (item.previewViewport) normalized.previewViewport = item.previewViewport;

    const dims = normalizeDimensions(item.dimensions);
    if (dims) normalized.dimensions = dims;
    else if ("dimensions" in normalized) delete normalized.dimensions;

    const ev = normalizeEval(item.eval);
    if (ev) normalized.eval = ev;
    else if ("eval" in normalized) delete normalized.eval;

    const bands = normalizeBands(item.bands);
    if (bands) normalized.bands = bands;
    else if ("bands" in normalized) delete normalized.bands;

    const videoDiff = normalizeVideoDiff(item.videoDiff);
    if (videoDiff) normalized.videoDiff = videoDiff;
    else if ("videoDiff" in normalized) delete normalized.videoDiff;

    const chromeGroupId = item.chromeGroupId ?? item.chromeGroup?.signature;
    if (chromeGroupId !== undefined && chromeGroupId !== null && String(chromeGroupId).trim() !== "") {
      normalized.chromeGroupId = String(chromeGroupId);
    }

    const triagePriority = normalizeTriagePriority(item.triagePriority, item.eval);
    if (triagePriority) normalized.triagePriority = triagePriority;
    else if ("triagePriority" in normalized && !VALID_TRIAGE_PRIORITIES.has(normalized.triagePriority)) {
      delete normalized.triagePriority;
    }

    normalized.unchanged = kind === "regression" && unchangedRegression(normalized);
    if (decision === "approved") approved++;
    else if (decision === "rejected") rejected++;
    else if (decision === "needs_changes") needsChanges++;
    else if (normalized.unchanged) unchanged++;
    else pending++;
    items[idx] = normalized;
  }

  const lifecycle = readBundleLifecycle(bDir, spec);
  const bundle = {
    schemaVersion: normalizeSchemaVersion(spec.schemaVersion),
    id: bId,
    title: spec.title || bId,
    subtitle: spec.subtitle || "",
    source: spec.source || "design-overhaul",
    kind,
    runId: typeof spec.runId === "string" ? spec.runId : null,
    run: normalizeRun(spec.run),
    createdAt: spec.createdAt || null,
    benchmarkRefs: Array.isArray(spec.benchmarkRefs) ? spec.benchmarkRefs : [],
    auditScores: spec.auditScores || null,
    technicalPolish: Array.isArray(spec.technicalPolish) ? spec.technicalPolish : [],
    technicalPolishApproved: decState.technicalPolishApproved,
    decisionUpdatedAt: decState.updatedAt,
    lifecycle,
    sourceThreadId: lifecycle.sourceThreadId,
    callbackUrl: lifecycle.callbackUrl,
    chromeGroups: normalizeChromeGroups(spec.chromeGroups),
    surfaces: [...surfaceSet],
    counts: {
      total: items.length,
      unread: items.filter(item => item.unread).length,
      approved,
      rejected,
      needsChanges,
      pending,
      unchanged,
      stale: items.filter(item => item.staleDecision).length,
      captureError: items.filter(item => INVALID_CAPTURES.has(item.baselineState)).length,
    },
    items,
    dir: bDir,
  };

  const assessment = normalizeAgentAssessment(spec.agentAssessment);
  if (assessment) bundle.agentAssessment = assessment;

  const evalSummary = normalizeEvalSummary(spec.evalSummary);
  if (evalSummary) bundle.evalSummary = evalSummary;

  const viewports = normalizeViewports(spec.viewports);
  if (viewports) bundle.viewports = viewports;
  if (spec.viewport && typeof spec.viewport === "object") bundle.viewport = { ...spec.viewport };

  return bundle;
}
