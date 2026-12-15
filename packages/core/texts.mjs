import { createHash } from "node:crypto";
import { assertReviewedContent, restoreCatalogItem } from "./catalog.mjs";
import { roundFields, seenFields, isUnread } from "./bundles.mjs";
import path from "node:path";
import {
  PROJECTS_DIR,
  newId,
  readJsonSafe,
  slugify,
  writeJsonAtomic,
} from "./storage.mjs";
import { checkCompliance, loadProject, projectDataDir, readCatalogSnapshot, archiveCatalogItems, withCatalogWrite } from "./projects.mjs";

const VALID_KINDS = new Set(["copy", "article", "email", "script", "landing", "issue", "pr", "spec", "note"]);
const VALID_TEXT_LIFECYCLE = new Set(["open", "submitted", "resolved"]);
const VALID_TEXT_STYLES = new Set(["editorial", "github", "email", "social", "spec"]);
const VALID_TEXT_DECISIONS = new Set(["pending", "approved", "needs_changes", "rejected"]);

function defaultStyleForKind(kind) {
  if (kind === "issue" || kind === "pr") return "github";
  if (kind === "email") return "email";
  if (kind === "spec") return "spec";
  return "editorial";
}

function normalizeTextStyle(raw, kind) {
  if (raw && VALID_TEXT_STYLES.has(String(raw))) return String(raw);
  return defaultStyleForKind(kind);
}

function normalizeTextDecision(raw) {
  return raw && VALID_TEXT_DECISIONS.has(String(raw)) ? String(raw) : "pending";
}

function textHash(title, body) {
  return createHash("sha256").update(JSON.stringify([title, body])).digest("hex");
}

function textTracking(doc) {
  return { ...roundFields(doc), contentHash: doc.contentHash ?? textHash(doc.title, doc.body), unread: isUnread(doc) };
}

function textsDir(projectId, rootDir) {
  return path.join(projectDataDir(projectId, rootDir), "texts");
}

export function listArchivedTexts(projectId, rootDir = PROJECTS_DIR) {
  const dir = textsDir(projectId, rootDir);
  const legacy = readJsonSafe(path.join(dir, "_archive.json"), { items: [] });
  return [...readCatalogSnapshot(dir, "archive").items, ...legacy.items].map(doc => ({ ...doc, ...textTracking(doc) }));
}

export function unarchiveText(projectId, textId, rootDir = PROJECTS_DIR) {
  return restoreCatalogItem(textsDir(projectId, rootDir), textId, {
    kind: "text", legacy: true,
    eligible: doc => (doc.lifecycleState ?? doc.lifecycle) === "resolved" || doc.decision === "rejected",
    reopen: doc => ({
      lifecycleState: "open",
      ...(Object.hasOwn(doc, "lifecycle") && { lifecycle: "open" }),
      ...(doc.decision === "rejected" || doc.decision === "approved" ? { decision: "pending", decisionHash: null, decisionUpdatedAt: new Date().toISOString() } : {}),
    }),
  });
}

function editCatalog(projectId, rootDir, edit) {
  const dir = textsDir(projectId, rootDir);
  return withCatalogWrite(dir, () => {
    const catalog = readCatalogSnapshot(dir, "catalog");
    const result = edit(catalog);
    writeJsonAtomic(path.join(dir, "catalog.json"), { ...catalog, updatedAt: new Date().toISOString() });
    return result;
  });
}

export function listTexts(projectId, rootDir = PROJECTS_DIR) {
  const proj = loadProject(projectId, rootDir);
  const catalog = readCatalogSnapshot(textsDir(projectId, rootDir), "catalog");
  return (catalog.items || []).map((doc) => ({
    ...doc,
    style: normalizeTextStyle(doc.style, doc.kind),
    decision: normalizeTextDecision(doc.decision),
    decisionUpdatedAt: doc.decisionUpdatedAt || null,
    ...textTracking(doc),
    compliance: proj ? checkCompliance(proj, `${doc.title}\n${doc.subtitle || ""}\n${doc.body || ""}`) : { ok: true, violations: [] },
  }));
}

export function upsertText(projectId, input, rootDir = PROJECTS_DIR, { humanEdit = false } = {}) {
  const proj = loadProject(projectId, rootDir);
  if (!proj) throw new Error(`Project not found: ${projectId}`);
  const title = String(input.title || "").trim();
  const body = String(input.body || "").trim();
  if (!title) throw new Error("Text title is required");
  if (!body) throw new Error("Text body is required");

  return editCatalog(projectId, rootDir, catalog => {
    const id = input.id ? slugify(input.id) : slugify(title) || newId("txt");
    const kind = VALID_KINDS.has(input.kind) ? input.kind : "copy";
    const now = new Date().toISOString();
    const existingIdx = catalog.items.findIndex((x) => x.id === id);

    const prev = existingIdx >= 0 ? catalog.items[existingIdx] : {};
    const rawLifecycle = input.lifecycleState !== undefined ? String(input.lifecycleState) : (prev.lifecycleState || "open");
    const lifecycleState = VALID_TEXT_LIFECYCLE.has(rawLifecycle) ? rawLifecycle : "open";
    const style = normalizeTextStyle(input.style !== undefined ? input.style : prev.style, kind);
    let decision = normalizeTextDecision(input.decision !== undefined ? input.decision : prev.decision);
    const decisionUpdatedAt = input.decision !== undefined && input.decision !== prev.decision
      ? now
      : (prev.decisionUpdatedAt || null);

    const contentHash = textHash(title, body);
    const changed = existingIdx >= 0 && !humanEdit && contentHash !== (prev.contentHash || textHash(prev.title, prev.body));
    const revoked = changed && ["approved", "rejected"].includes(prev.decision);
    const staleRetry = !humanEdit && prev.staleDecision && ["approved", "rejected"].includes(decision);
    if (revoked || staleRetry) decision = "pending";
    const tracked = roundFields(prev, changed, input.agentNote);
    const entry = {
      ...tracked,
      ...(humanEdit ? seenFields(tracked, false) : {}),
      contentHash,
      id,
      title,
      subtitle: String(input.subtitle ?? prev.subtitle ?? "").trim(),
      kind,
      style,
      decision,
      decisionUpdatedAt: revoked ? now : decisionUpdatedAt,
      decisionHash: decision === "pending" ? null : contentHash,
      staleDecision: revoked ? prev.decision : prev.staleDecision ?? null,
      sourceRef: String(input.sourceRef ?? prev.sourceRef ?? "").trim(),
      sourceThreadId: String(input.sourceThreadId ?? prev.sourceThreadId ?? "").trim(),
      callbackUrl: String(input.callbackUrl ?? prev.callbackUrl ?? "").trim(),
      contextDigest: String(input.contextDigest ?? prev.contextDigest ?? "").trim(),
      lifecycleState: changed || staleRetry ? "open" : lifecycleState,
      lastNotifiedAt: input.lastNotifiedAt !== undefined ? input.lastNotifiedAt : (prev.lastNotifiedAt || null),
      body,
      createdAt: existingIdx >= 0 ? prev.createdAt : now,
      updatedAt: now,
    };

    if (existingIdx >= 0) catalog.items[existingIdx] = entry;
    else catalog.items.unshift(entry);

    return {
      ...entry, unread: isUnread(entry),
      compliance: checkCompliance(proj, `${entry.title}\n${entry.subtitle}\n${entry.body}`),
    };
  });
}

export function setTextSeen(projectId, textId, unread, rootDir = PROJECTS_DIR) {
  return editCatalog(projectId, rootDir, catalog => {
    const doc = catalog.items.find(t => t.id === textId);
    if (!doc) throw Object.assign(new Error("Text not found"), { statusCode: 404 });
    doc.contentHash ??= textHash(doc.title, doc.body);
    Object.assign(doc, roundFields(doc), seenFields(doc, unread));
  });
}

export function deleteText(projectId, textId, rootDir = PROJECTS_DIR) {
  return editCatalog(projectId, rootDir, catalog => {
    const before = catalog.items.length;
    catalog.items = catalog.items.filter((x) => x.id !== textId);
    if (catalog.items.length === before) throw new Error(`Text not found: ${textId}`);
    return { deleted: textId };
  });
}

export function updateTextDecision(projectId, textId, patch = {}, rootDir = PROJECTS_DIR) {
  return editCatalog(projectId, rootDir, catalog => {
    const idx = (catalog.items || []).findIndex((x) => x.id === textId);
    if (idx < 0) throw Object.assign(new Error(`Text not found: ${textId}`), { statusCode: 404 });
    const prev = catalog.items[idx];
    const now = new Date().toISOString();
    const hash = textHash(prev.title, prev.body);
    assertReviewedContent(prev, hash, normalizeTextDecision(prev.decision), patch);
    const next = { ...prev };
    if (patch.decision !== undefined) {
      const dec = String(patch.decision);
      if (!VALID_TEXT_DECISIONS.has(dec)) {
        throw Object.assign(new Error(`Invalid text decision: ${dec}`), { statusCode: 400 });
      }
      next.decision = dec;
      next.contentHash = hash;
      next.decisionHash = dec === "pending" ? null : next.contentHash;
      next.staleDecision = null;
      next.decisionUpdatedAt = now;
      Object.assign(next, roundFields(next), seenFields(next, false));
    }
    if (patch.style !== undefined) {
      const st = String(patch.style);
      if (!VALID_TEXT_STYLES.has(st)) {
        throw Object.assign(new Error(`Invalid text style: ${st}`), { statusCode: 400 });
      }
      next.style = st;
    }
    if (patch.kind !== undefined && VALID_KINDS.has(String(patch.kind))) {
      next.kind = String(patch.kind);
    }
    next.updatedAt = now;
    catalog.items[idx] = next;
    return {
      ...next,
      style: normalizeTextStyle(next.style, next.kind),
      decision: normalizeTextDecision(next.decision),
      ...textTracking(next),
    };
  });
}

export function setTextLifecycle(projectId, textId, patch = {}, rootDir = PROJECTS_DIR) {
  return editCatalog(projectId, rootDir, catalog => {
    const idx = (catalog.items || []).findIndex((x) => x.id === textId);
    if (idx < 0) throw new Error(`Text not found: ${textId}`);
    const prev = catalog.items[idx];
    const nextState = patch.state !== undefined ? String(patch.state) : (prev.lifecycleState || "open");
    if (!VALID_TEXT_LIFECYCLE.has(nextState)) throw new Error(`Invalid lifecycle state: ${nextState}`);
    catalog.items[idx] = {
      ...prev,
      lifecycleState: nextState,
      ...(patch.sourceThreadId !== undefined ? { sourceThreadId: String(patch.sourceThreadId || "").trim() } : {}),
      ...(patch.callbackUrl !== undefined ? { callbackUrl: String(patch.callbackUrl || "").trim() } : {}),
      ...(patch.lastNotifiedAt !== undefined ? { lastNotifiedAt: patch.lastNotifiedAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    return { ...catalog.items[idx], ...textTracking(catalog.items[idx]) };
  });
}

export function cleanupResolvedTexts(projectId, { dryRun = false, blocked = new Set() } = {}, rootDir = PROJECTS_DIR) {
  const archivedTexts = archiveCatalogItems(textsDir(projectId, rootDir), text => !blocked.has(text.id) && text.lifecycleState === "resolved", {
    dryRun, newestFirst: true,
  });
  return { archivedTexts };
}
