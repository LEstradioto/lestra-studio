import fs from "node:fs";
import path from "node:path";
import { assertSafeSegment, readJsonSafe, writeJsonAtomic } from "./storage.mjs";
import { OPEN_DECISIONS_FILE, LIFECYCLE_FILE, ROUNDS_FILE, normalizeSchemaVersion } from "./bundles-schema.mjs";

export const VALID_DECISIONS = new Set(["approved", "rejected", "pending", "needs_changes"]);

const RESERVED_JSON_FILES = new Set([OPEN_DECISIONS_FILE, LIFECYCLE_FILE, ROUNDS_FILE, "review-bundle.json", "_archived.json"]);

export function legacyDecisionsFile() {
  const name = process.env.STUDIO_LEGACY_DECISIONS_FILE;
  if (!name) return null;
  if (!/^[A-Za-z0-9._-]+\.json$/.test(name) || RESERVED_JSON_FILES.has(name.toLowerCase())) {
    throw new Error("Invalid STUDIO_LEGACY_DECISIONS_FILE: expected a separate JSON filename");
  }
  return assertSafeSegment(name, "STUDIO_LEGACY_DECISIONS_FILE");
}

export function legacyDecisionsPath(dir) {
  const name = legacyDecisionsFile();
  return name && path.join(dir, name);
}

function sanitizeStatus(raw) {
  const s = String(raw || "pending");
  return VALID_DECISIONS.has(s) ? s : "pending";
}

function normalizeDecisionEntry(raw) {
  if (typeof raw === "string") {
    return { status: sanitizeStatus(raw), comment: "", updatedAt: null };
  }
  if (raw && typeof raw === "object") {
    return {
      status: sanitizeStatus(raw.status || raw.decision),
      ...(typeof raw.decisionHash === "string" && { decisionHash: raw.decisionHash }),
      ...(Number.isInteger(raw.decisionRound) && { decisionRound: raw.decisionRound }),
      ...(raw.arena && typeof raw.arena === "object" && !Array.isArray(raw.arena) && { arena: raw.arena }),
      ...(raw.variant != null && { variant: String(raw.variant) }),
      comment: typeof raw.comment === "string" ? raw.comment : typeof raw.note === "string" ? raw.note : "",
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
    };
  }
  return { status: "pending", comment: "", updatedAt: null };
}

function normalizeDecisionMap(raw, includeBatch = false) {
  if (!raw || typeof raw !== "object") {
    return { updatedAt: null, decisions: Object.create(null), technicalPolishApproved: false, technicalPolishUpdatedAt: null };
  }
  if (raw.decisions && typeof raw.decisions === "object") {
    const decisions = Object.create(null);
    let maxItemTs = -1;
    for (const [k, v] of Object.entries(raw.decisions)) {
      const entry = normalizeDecisionEntry(v);
      decisions[k] = entry;
      const t = isoTimeMs(entry.updatedAt);
      if (t > maxItemTs) maxItemTs = t;
    }
    const hasExplicitPolishTs = Object.prototype.hasOwnProperty.call(raw, "technicalPolishUpdatedAt");
    const fileUpdatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : null;
    const fileTs = isoTimeMs(fileUpdatedAt);
    // For legacy files lacking technicalPolishUpdatedAt: if file updatedAt is strictly newer than
    // every item's updatedAt (or polish is true), treat file updatedAt as the polish change time;
    // if file updatedAt equals an item edit timestamp while polish is false, it was an item-only edit.
    const inferredPolishTs =
      fileUpdatedAt && (Boolean(raw.technicalPolishApproved) || fileTs > maxItemTs)
        ? fileUpdatedAt
        : null;
    return {
      ...(includeBatch && Array.isArray(raw.batchHistory) && { batchHistory: raw.batchHistory.slice(-50) }),
      updatedAt: fileUpdatedAt,
      decisions,
      technicalPolishApproved: Boolean(raw.technicalPolishApproved),
      technicalPolishUpdatedAt: hasExplicitPolishTs
        ? typeof raw.technicalPolishUpdatedAt === "string"
          ? raw.technicalPolishUpdatedAt
          : null
        : inferredPolishTs,
    };
  }
  // Backward-compatible flat map (id -> decision string or object)
  const out = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    out[k] = normalizeDecisionEntry(v);
  }
  return { updatedAt: null, decisions: out, technicalPolishApproved: false, technicalPolishUpdatedAt: null };
}

export function isoTimeMs(iso) {
  if (!iso || typeof iso !== "string") return -1;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : -1;
}

export function readBundleDecisions(bDir) {
  const openPath = path.join(bDir, OPEN_DECISIONS_FILE);
  const legacyPath = legacyDecisionsPath(bDir);
  const hasOpen = fs.existsSync(openPath);
  const hasLegacy = legacyPath && fs.existsSync(legacyPath);

  if (!hasOpen && !hasLegacy) {
    return normalizeDecisionMap(null);
  }
  if (hasOpen && !hasLegacy) {
    return normalizeDecisionMap(readJsonSafe(openPath, null), true);
  }
  if (!hasOpen && hasLegacy) {
    return normalizeDecisionMap(readJsonSafe(legacyPath, null));
  }

  // Merge both files, picking the fresher updatedAt per item (tie-break to open decisions.json)
  const openState = normalizeDecisionMap(readJsonSafe(openPath, null), true);
  const legacyState = normalizeDecisionMap(readJsonSafe(legacyPath, null));
  const merged = legacyState.decisions;

  for (const [itemId, openEntry] of Object.entries(openState.decisions)) {
    const legacyEntry = merged[itemId];
    if (!legacyEntry || isoTimeMs(openEntry?.updatedAt) >= isoTimeMs(legacyEntry?.updatedAt)) {
      merged[itemId] = openEntry;
    }
  }

  const openTs = isoTimeMs(openState.updatedAt);
  const legacyTs = isoTimeMs(legacyState.updatedAt);
  const preferOpen = openTs >= legacyTs;

  const openPolishTs = isoTimeMs(openState.technicalPolishUpdatedAt);
  const legacyPolishTs = isoTimeMs(legacyState.technicalPolishUpdatedAt);
  let technicalPolishApproved;
  let technicalPolishUpdatedAt;
  if (openPolishTs >= 0 || legacyPolishTs >= 0) {
    if (openPolishTs >= legacyPolishTs) {
      technicalPolishApproved = openState.technicalPolishApproved;
      technicalPolishUpdatedAt = openState.technicalPolishUpdatedAt;
    } else {
      technicalPolishApproved = legacyState.technicalPolishApproved;
      technicalPolishUpdatedAt = legacyState.technicalPolishUpdatedAt;
    }
  } else {
    technicalPolishApproved = preferOpen ? openState.technicalPolishApproved : legacyState.technicalPolishApproved;
    technicalPolishUpdatedAt = null;
  }

  return {
    updatedAt: preferOpen ? openState.updatedAt || legacyState.updatedAt : legacyState.updatedAt || openState.updatedAt,
    ...(openState.batchHistory && { batchHistory: openState.batchHistory }),
    decisions: merged,
    technicalPolishApproved,
    technicalPolishUpdatedAt,
  };
}

function shouldMirrorLegacyDecisions(legacyPath, spec = null, { mirrorLegacyDecisions } = {}) {
  if (fs.existsSync(legacyPath)) return true;
  if (mirrorLegacyDecisions === true || spec?.mirrorLegacyDecisions === true) return true;
  if (mirrorLegacyDecisions === false || spec?.mirrorLegacyDecisions === false) return false;
  const schemaVersion = normalizeSchemaVersion(spec?.schemaVersion);
  if (schemaVersion < 2) return true;
  if (String(spec?.source || "").toLowerCase() === "design-overhaul") return true;
  return false;
}

function mergeFreshLegacyInto(state, legacyPath, { excludeItemIds, excludePolish = false } = {}) {
  if (!fs.existsSync(legacyPath)) return false;
  const legacyState = normalizeDecisionMap(readJsonSafe(legacyPath, null));
  let changed = false;
  for (const [k, legEntry] of Object.entries(legacyState.decisions)) {
    if (excludeItemIds?.has(k)) continue;
    const cur = state.decisions[k];
    if (!cur || isoTimeMs(legEntry?.updatedAt) > isoTimeMs(cur?.updatedAt)) {
      state.decisions[k] = legEntry;
      changed = true;
    }
  }
  if (!excludePolish && isoTimeMs(legacyState.technicalPolishUpdatedAt) > isoTimeMs(state.technicalPolishUpdatedAt)) {
    state.technicalPolishApproved = legacyState.technicalPolishApproved;
    state.technicalPolishUpdatedAt = legacyState.technicalPolishUpdatedAt;
    changed = true;
  }
  return changed;
}

function statSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

export function writeBundleDecisions(bDir, decState, spec = null, opts = {}) {
  const openPath = path.join(bDir, OPEN_DECISIONS_FILE);
  const legacyPath = legacyDecisionsPath(bDir);

  if (!legacyPath || !shouldMirrorLegacyDecisions(legacyPath, spec, opts)) {
    writeJsonAtomic(openPath, decState);
    return openPath;
  }

  // Optimistic CAS loop (up to 3 passes) so an external legacy write landing during openPath write is merged cleanly
  for (let attempt = 0; attempt < 3; attempt++) {
    const beforeLegacySig = statSig(legacyPath);
    if (beforeLegacySig) {
      mergeFreshLegacyInto(decState, legacyPath, opts);
    }
    writeJsonAtomic(openPath, decState);
    const midLegacySig = statSig(legacyPath);
    if (midLegacySig && midLegacySig !== beforeLegacySig) {
      mergeFreshLegacyInto(decState, legacyPath, opts);
      continue;
    }
    writeJsonAtomic(legacyPath, decState);
    return openPath;
  }
  writeJsonAtomic(openPath, decState);
  writeJsonAtomic(legacyPath, decState);
  return openPath;
}

export function staleDecision(saved, tracking, pairHash, defaultVariant) {
  if (saved.status !== "approved" && saved.status !== "rejected") return null;
  const stale = saved.decisionHash != null
    ? saved.decisionHash !== pairHash
    : tracking.round > 1 && tracking.agentUpdatedAt && (!saved.updatedAt || tracking.agentUpdatedAt > saved.updatedAt);
  if (!stale) return null;
  return {
    status: saved.status, variant: saved.variant || defaultVariant, comment: saved.comment || "",
    updatedAt: saved.updatedAt || null, round: saved.decisionRound ?? tracking.previousRound ?? 1,
    decisionHash: saved.decisionHash ?? null,
  };
}
