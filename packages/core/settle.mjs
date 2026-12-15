import { PROJECTS_DIR, loadStudioConfig } from "./storage.mjs";
import { listAnnotations, withAnnotationsLock } from "./annotations.mjs";
import { loadProject } from "./projects.mjs";
import { cleanupSettledRecordings, listRecordings, listArchivedRecordings } from "./recordings.mjs";
import { archiveBundle, listBundles } from "./bundles.mjs";
import { archiveSettledReels, listReels } from "./reels.mjs";
import { cleanupResolvedTexts, listTexts } from "./texts.mjs";

export function settleProject(projectId, opts = {}, rootDir = PROJECTS_DIR, cfg = loadStudioConfig()) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) throw new Error("Expected a JSON object for settle options");
  const {
    dryRun = false,
    includeAllDecidedBundles = true,
    includeResolvedTexts = true,
    includeSettledReels = true,
    includeResolvedRecordings = true,
    reason = "settled",
  } = opts;
  if (![dryRun, includeAllDecidedBundles, includeResolvedTexts, includeSettledReels, includeResolvedRecordings].every(v => typeof v === "boolean")) {
    throw new Error("Settle options must be booleans");
  }
  if (!loadProject(projectId, rootDir)) throw new Error(`Project not found: ${projectId}`);

  return withAnnotationsLock(projectId, rootDir, () => {
    const notes = listAnnotations(projectId, { status: "open" }, rootDir);
    const blocked = type => new Set(notes.filter(note => note.targetType === type).map(note => note.targetId));
    const reviews = new Set(notes.map(note => note.bundleId || (note.targetType === "bundle" && note.targetId)).filter(Boolean));
    const unscoped = new Set(notes.filter(note => note.targetType === "bundle_item" && !note.bundleId).map(note => note.targetId));

    // Use the same merged decisions for the preview and the under-lock archive check,
    // including the legacy sidecar only when the operator enabled it.
    const bundles = listBundles(projectId, rootDir);
    function eligible(bundle) {
      if (reviews.has(bundle.id) || bundle.items.some(item => unscoped.has(item.id))) return false;
      if (["resolved", "archived"].includes(bundle.lifecycle.state)) return true;
      return includeAllDecidedBundles && bundle.items.length > 0 && bundle.counts.pending === 0 &&
        bundle.counts.unread === 0 && bundle.counts.stale === 0 && bundle.counts.captureError === 0 &&
        bundle.counts.needsChanges === 0 && (bundle.technicalPolish.length === 0 || bundle.technicalPolishApproved);
    }
    let bundlesArchived = 0;
    const errors = [];
    for (const bundle of bundles.filter(eligible)) {
      try {
        if (dryRun || archiveBundle(projectId, bundle.id, { reason, eligible, uniqueOnConflict: true }, rootDir)) {
          bundlesArchived++;
        }
      } catch (err) {
        errors.push({ type: "bundle", id: bundle.id, message: err?.message || String(err) });
      }
    }
    const textsArchived = includeResolvedTexts ? cleanupResolvedTexts(projectId, { dryRun, blocked: blocked("text_doc") }, rootDir).archivedTexts.length : 0;
    const reelsArchived = includeSettledReels ? archiveSettledReels(projectId, { dryRun, blocked: blocked("reel") }, rootDir).archivedReels.length : 0;
    const { archivedRecordings, rawCleanedBytes } = includeResolvedRecordings
      ? cleanupSettledRecordings(projectId, { dryRun, cleanRaw: cfg.recordingAutoCleanRawOnSettle !== false, agentVariant: cfg.recordingAgentVariant }, rootDir)
      : { archivedRecordings: [], rawCleanedBytes: 0 };
    const recordings = listRecordings(projectId, {}, rootDir);
    const hasRecordings = recordings.length || listArchivedRecordings(projectId, rootDir).length;
    return {
      recordingsArchived: archivedRecordings.length, rawCleanedBytes,
      ok: errors.length === 0, dryRun, projectId, bundlesArchived, textsArchived, reelsArchived,
      ...(errors.length ? { errors } : {}),
      remainingOpen: {
        openAnnotations: notes.length,
        ...(hasRecordings ? { recordings: recordings.length - (dryRun ? archivedRecordings.length : 0) } : {}),
        bundles: dryRun ? bundles.length - bundlesArchived : listBundles(projectId, rootDir).length,
        texts: listTexts(projectId, rootDir).length - (dryRun ? textsArchived : 0),
        reels: listReels(projectId, rootDir).length - (dryRun ? reelsArchived : 0),
      },
    };
  });
}
