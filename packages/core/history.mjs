import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, newId, readJsonLines, readJsonSafe, writeJsonLinesAtomic } from "./storage.mjs";
import { projectDataDir, withProjectFileLock } from "./projects.mjs";
import { latestById } from "./catalog.mjs";
import { listArchivedBundles, unarchiveBundle } from "./bundles.mjs";
import { listArchivedReels, listReels, unarchiveReel } from "./reels.mjs";
import { listArchivedTexts, listTexts, unarchiveText } from "./texts.mjs";
import { getRecordingMeta, listArchivedRecordings, listRecordings, unarchiveRecording } from "./recordings.mjs";
import { resolveAnnotation } from "./annotations.mjs";

function activityPath(projectId, rootDir) {
  const file = path.join(projectDataDir(projectId, rootDir), "activity.jsonl");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat && !stat.isFile() ? null : file;
}

function modeFor(type) {
  if (type === "reel") return "reels";
  if (type === "text_doc" || type === "text") return "texts";
  if (type === "guide") return "guide";
  return "design";
}

export function recordProjectActivity(projectId, entry, rootDir = PROJECTS_DIR) {
  try {
    const file = activityPath(projectId, rootDir);
    if (!file) return null;
    return withProjectFileLock(file + ".lock", () => {
      const rows = readJsonLines(file);
      const row = {
        id: newId("act"), ts: new Date().toISOString(), kind: entry.kind, label: entry.label || entry.kind,
        mode: entry.mode || modeFor(entry.targetType), targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null, bundleId: entry.bundleId ?? null, itemId: entry.itemId ?? null,
        canRestore: Boolean(entry.canRestore), restoreKind: entry.restoreKind ?? null,
        restoreId: entry.restoreId ?? null, meta: entry.meta ?? null,
      };
      writeJsonLinesAtomic(file, [...rows.slice(-199), row]);
      return row;
    });
  } catch {
    // Activity is secondary to the mutation that already succeeded.
    return null;
  }
}

export function listProjectActivity(projectId, { limit = 80 } = {}, rootDir = PROJECTS_DIR) {
  return readJsonLines(activityPath(projectId, rootDir)).reverse().slice(0, Math.max(0, limit));
}

function archivedWithPending(archived, active, eligible) {
  const rows = latestById(archived);
  for (const item of active) {
    if (eligible(item)) rows.set(item.id, item);
    else if (rows.has(item.id)) rows.get(item.id).canRestore = false;
  }
  return [...rows.values()];
}

export function getProjectHistory(projectId, rootDir = PROJECTS_DIR) {
  const bundles = listArchivedBundles(projectId, rootDir).map(({ dir, ...bundle }) => {
    const spec = readJsonSafe(path.join(dir, "review-bundle.json"), {});
    const kind = spec.kind || spec.intent || (/^vrt/i.test(spec.source) ? "regression" : "design");
    return { ...bundle, kind, itemCount: bundle.total };
  });
  const reels = archivedWithPending(listArchivedReels(projectId, rootDir), listReels(projectId, rootDir),
    reel => reel.status === "discarded");
  for (const reel of reels) {
    if (reel.status === "discarded") reel.archivedReason = "discarded";
  }
  const texts = archivedWithPending(listArchivedTexts(projectId, rootDir), listTexts(projectId, rootDir),
    doc => (doc.lifecycleState ?? doc.lifecycle) === "resolved" || doc.decision === "rejected");
  for (const doc of texts) {
    if (doc.decision === "rejected") doc.archivedReason = "rejected";
  }
  const recordings = archivedWithPending(listArchivedRecordings(projectId, rootDir), listRecordings(projectId, {}, rootDir),
    rec => rec.status === "resolved").map(r => {
    let canRestore = false;
    try { canRestore = Boolean(getRecordingMeta(projectId, r.id, rootDir)); } catch {}
    return { ...r, canRestore };
  });
  return { archived: { bundles, reels, texts, recordings }, activity: listProjectActivity(projectId, { limit: 80 }, rootDir) };
}

export function restoreHistoryItem(projectId, input, rootDir = PROJECTS_DIR) {
  const kind = input?.kind;
  const id = typeof input?.id === "string" ? input.id.trim() : "";
  if (!id || !["bundle", "reel", "text", "recording", "annotation"].includes(kind)) {
    throw Object.assign(new Error("Expected a valid history kind and non-empty id"), { statusCode: 400 });
  }
  let item;
  switch (kind) {
    case "bundle":
      try { item = unarchiveBundle(projectId, id, rootDir); }
      catch (error) {
        if (error.message.startsWith("Archived bundle not found")) error.statusCode = 404;
        if (error.message.startsWith("Active bundle already exists")) error.statusCode = 409;
        throw error;
      }
      break;
    case "reel": item = unarchiveReel(projectId, id, rootDir); break;
    case "text": item = unarchiveText(projectId, id, rootDir); break;
    case "recording":
      // A stale link to a missing recording must not remove the only archival reference.
      getRecordingMeta(projectId, id, rootDir);
      item = unarchiveRecording(projectId, id, rootDir);
      break;
    case "annotation": item = resolveAnnotation(projectId, id, { status: "open" }, rootDir); break;
  }
  const targetType = item.targetType || (kind === "text" ? "text_doc" : kind);
  const targetId = item.targetId || id;
  const mode = item.mode || modeFor(targetType);
  recordProjectActivity(projectId, {
    kind: "history_restored", label: "Item restaurado", targetType, targetId, mode,
    bundleId: kind === "bundle" ? id : item.bundleId, itemId: targetType === "bundle_item" ? targetId : item.itemId,
    meta: { kind, id },
  }, rootDir);
  return { kind, id, mode, targetId };
}
