import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./storage.mjs";
import { readCatalogSnapshot, withCatalogWrite } from "./projects.mjs";

export function assertReviewedContent(item, hash, decision, patch) {
  const { expectedRound, expectedHash, expectedDecision, expectedUpdatedAt } = patch;
  // Check both the catalog and the bytes about to receive the decision, including in-place media changes.
  const hashChanged = expectedHash !== undefined && (expectedHash !== hash || expectedHash !== (item.contentHash ?? hash));
  if (hashChanged ||
      (expectedRound !== undefined && expectedRound !== (item.round || 1)) ||
      (expectedDecision !== undefined && expectedDecision !== decision) ||
      (expectedUpdatedAt !== undefined && expectedUpdatedAt !== (item.updatedAt ?? null))) {
    throw Object.assign(new Error("The reviewed version has changed"), { statusCode: 409, code: "STALE_CONTENT" });
  }
}

export function latestById(items) {
  const latest = new Map();
  for (const item of items) {
    const previous = latest.get(item.id);
    if (!previous || (item.archivedAt || "") > (previous.archivedAt || "")) latest.set(item.id, item);
  }
  return latest;
}

// Use the same two-snapshot journal that withCatalogWrite recovers after an interrupted settle.
export function restoreCatalogItem(dir, id, { kind, eligible, reopen, legacy = false }) {
  return withCatalogWrite(dir, () => {
    const catalog = readCatalogSnapshot(dir, "catalog");
    const archive = readCatalogSnapshot(dir, "archive");
    const old = legacy ? readCatalogSnapshot(dir, "_archive") : { items: [] };
    const index = catalog.items.findIndex(item => item.id === id);
    const active = catalog.items[index];
    const saved = latestById([...archive.items, ...old.items]).get(id);
    if (!active && !saved) throw Object.assign(new Error(`${kind} not found: ${id}`), { statusCode: 404 });
    if (active && !eligible(active)) {
      if (saved) throw Object.assign(new Error(`Active ${kind} already exists: ${id}`), { statusCode: 409 });
      return active;
    }
    const now = new Date().toISOString();
    const { archivedAt, archivedReason, ...fields } = active || saved;
    const item = { ...fields, ...reopen(fields), updatedAt: now };
    if (active) catalog.items[index] = item;
    else catalog.items.push(item);
    catalog.updatedAt = now;
    if (active) {
      writeJsonAtomic(path.join(dir, "catalog.json"), catalog);
      return item;
    }

    // A later submission can reuse the same id. Only move the selected revision.
    archive.items = archive.items.filter(row => row !== saved);
    archive.updatedAt = now;
    const pending = path.join(dir, ".archive-pending.json");
    writeJsonAtomic(pending, { catalog, archive });
    writeJsonAtomic(path.join(dir, "archive.json"), archive);
    writeJsonAtomic(path.join(dir, "catalog.json"), catalog);
    if (old.items.includes(saved)) {
      writeJsonAtomic(path.join(dir, "_archive.json"), { ...old, items: old.items.filter(row => row !== saved) });
    }
    fs.unlinkSync(pending);
    return item;
  });
}
