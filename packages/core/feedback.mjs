import path from "node:path";
import { createHash } from "node:crypto";
import { PROJECTS_DIR, readJsonSafe, writeJsonAtomic, withProjectFileLock } from "./storage.mjs";
import { listProjects, projectDir } from "./projects.mjs";
import { listAnnotations } from "./annotations.mjs";
import { listRecordings } from "./recordings.mjs";
import { listReels } from "./reels.mjs";
import { listTexts } from "./texts.mjs";
import { listBundles } from "./bundles.mjs";
import { readBatchHistory } from "./bundles-reader.mjs";

export function batchDecisions(bundle) {
  return (bundle.batchDecisions ?? readBatchHistory(bundle.dir)).map(entry => ({ ...entry, bundleId: bundle.id }));
}

// Store a high-water mark so deleting or archiving the newest note cannot rewind a watcher.
export function feedbackRevision(projectId, rootDir = PROJECTS_DIR, queue, allRecordings, { readOnly = false } = {}) {
  const annotations = queue?.annotations ?? listAnnotations(projectId, {}, rootDir);
  const reels = queue?.reels ?? listReels(projectId, rootDir);
  const texts = queue?.texts ?? listTexts(projectId, rootDir);
  const bundles = queue?.bundles ?? listBundles(projectId, rootDir);
  const recordings = allRecordings ?? listProjects(rootDir).flatMap(p => listRecordings(p.id, {}, rootDir));
  const events = [
    ...annotations.map(a => ["note", a.id, a.updatedAt || a.createdAt, a.status, a.text, a.resolvedAt]),
    ...reels.map(r => ["reel", r.id, r.updatedAt, r.status, r.approvedHash]),
    ...texts.map(t => ["text", t.id, t.decisionUpdatedAt || t.updatedAt, t.decision, t.lifecycleState]),
    ...bundles.flatMap(b => [
      ["bundle", b.id, b.decisionUpdatedAt, b.technicalPolishApproved, b.lifecycle.state],
      ...b.items.map(i => [b.id, i.id, i.updatedAt, i.decision, i.comment, i.decisionHash]),
    ]),
    ...recordings.filter(r => r.projectId === projectId || r.projectsTouched?.includes(projectId))
      .map(r => ["recording", r.id, r.updatedAt, r.status, r.acknowledgedByProjects]),
  ];
  const latest = events.reduce((max, row) => Math.max(max, Date.parse(row[2]) || 0), 0);
  const digest = createHash("sha256").update(JSON.stringify(events.map(row => JSON.stringify(row)).sort())).digest("hex");
  const file = path.join(projectDir(projectId, rootDir), ".feedback-revision.json");
  const saved = readJsonSafe(file, null);
  if (saved?.digest === digest) return saved.revision;
  if (!saved && !events.length) return 0;
  if (readOnly) return Math.max(latest, (saved?.revision || 0) + 1);
  return withProjectFileLock(file + ".lock", () => {
    const current = readJsonSafe(file, null);
    if (current?.digest === digest) return current.revision;
    const revision = Math.max(latest, (current?.revision || 0) + 1);
    writeJsonAtomic(file, { digest, revision });
    return revision;
  });
}
