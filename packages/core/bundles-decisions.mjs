import path from "node:path";
import { PROJECTS_DIR, assertSafeSegment, readJsonSafe, resolveInside, writeJsonAtomic } from "./storage.mjs";
import {
  INVALID_CAPTURES, ROUNDS_FILE, roundFields, seenFields, isUnread, localAsset, bundleKind,
  baselineState, itemHash, readRounds, bundleItems, bundleItemId, defaultItemVariant,
  variantId, isReference, arenaVariantIds, arenaState, bundlesRoot, withBundleLock,
  normalizeChromeGroups
} from "./bundles-schema.mjs";
import {
  VALID_DECISIONS, isoTimeMs, writeBundleDecisions, staleDecision
} from "./bundles-sidecar.mjs";
import { loadBundle, readBundleDecisions } from "./bundles-reader.mjs";

function invalidArena(message) {
  throw Object.assign(new Error(message), { statusCode: 400, code: "INVALID_ARENA" });
}

function arenaFields(variants, saved, patch = {}, nextVariant) {
  if (!saved && patch.arena === undefined) return {};
  const allowed = arenaVariantIds(variants);
  const { arena = {}, status } = patch;
  if (!arena || typeof arena !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(arena))) {
    invalidArena("Expected an arena object.");
  }
  const { eliminated, favorite, blind, noneChosen } = arena;
  if (eliminated !== undefined && (!Array.isArray(eliminated) || eliminated.some(id => !allowed.has(id)))) {
    invalidArena("Expected an array of valid eliminated variants.");
  }
  if (favorite !== undefined && favorite !== null && !allowed.has(favorite)) {
    invalidArena("Expected a valid favorite variant or null.");
  }
  if ((blind !== undefined && typeof blind !== "boolean") || (noneChosen !== undefined && typeof noneChosen !== "boolean")) {
    invalidArena("Expected boolean blind and noneChosen flags.");
  }

  // Keep an implicit blind default out of the sidecar so a change of kind can still change it.
  const next = arenaState({ ...saved, ...arena }, allowed);
  if (favorite != null) {
    next.eliminated = next.eliminated.filter(id => id !== favorite);
    next.noneChosen = noneChosen === true;
  }
  if (next.noneChosen || next.eliminated.includes(next.favorite)) next.favorite = null;
  if (status === "approved") {
    next.eliminated = next.eliminated.filter(id => id !== nextVariant);
    next.noneChosen = false;
  }
  if (status === "pending" && noneChosen === undefined) next.noneChosen = false;
  return next.eliminated.length || next.favorite || next.blind !== undefined || next.noneChosen ? { arena: next } : {};
}

function writeSeenBatch(dir, rounds, entries, unread) {
  for (const { itemId, pairHash } of entries) {
    const entry = rounds[itemId] || { ...roundFields(), previousRound: null, previousRoundImage: null };
    rounds[itemId] = { ...entry, hash: pairHash, hashVersion: 2, ...seenFields(entry, unread) };
  }
  writeJsonAtomic(path.join(dir, ROUNDS_FILE), { items: rounds });
}

export function setBundleItemSeen(projectId, bundleId, itemId, unread, rootDir = PROJECTS_DIR) {
  const dir = resolveInside(bundlesRoot(projectId, rootDir), assertSafeSegment(bundleId, "bundleId"));
  return withBundleLock(dir, () => {
    const spec = readJsonSafe(localAsset(dir, "review-bundle.json"), null);
    const item = bundleItems(spec).find((it, i) => bundleItemId(it, i) === itemId);
    if (!item) throw Object.assign(new Error("Bundle item not found"), { statusCode: 404 });
    const rounds = readRounds(dir);
    const pairHash = itemHash(dir, item, bundleKind(spec));
    writeSeenBatch(dir, rounds, [{ itemId, pairHash }], unread);
  });
}

// A later save must be distinguishable from the batch it edits, even in the same millisecond.
function nextDecisionTime(state) {
  return new Date(Math.max(Date.now(), isoTimeMs(state.updatedAt) + 1)).toISOString();
}

export function saveBundleDecision(projectId, bundleId, itemId, patch, rootDir = PROJECTS_DIR, opts = {}) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const bDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  const specPath = path.join(bDir, "review-bundle.json");
  return withBundleLock(bDir, () => {
    const spec = readJsonSafe(specPath, null);
    if (!spec) throw new Error(`Bundle not found: ${bId}`);
    const decState = readBundleDecisions(bDir);
    const now = nextDecisionTime(decState);

    if (itemId === "__technical_polish__") {
      if (patch.arena !== undefined) invalidArena("Arena requires a bundle item.");
      decState.technicalPolishApproved = Boolean(patch.approved);
      decState.technicalPolishUpdatedAt = now;
      decState.updatedAt = now;
      writeBundleDecisions(bDir, decState, spec, { ...opts, excludePolish: true });
      return loadBundle(projectId, bId, rootDir);
    }

    const key = String(itemId || "").trim();
    if (!key) throw new Error("Missing itemId");
    const specItems = Array.isArray(spec?.items) ? spec.items : [];
    const targetItem = specItems.find((it, idx) => String(it?.id || `item-${idx + 1}`) === key) || null;
    if (!targetItem) {
      throw new Error(`Item not found in bundle ${bId}: ${key}`);
    }

    const rounds = readRounds(bDir);
    const tracking = rounds[key] || {};
    const kind = bundleKind(spec);
    const pairHash = (kind !== "regression" && tracking.hash) || itemHash(bDir, targetItem, kind);
    const round = tracking.round || 1;
    if ((patch.expectedPairHash !== undefined && patch.expectedPairHash !== pairHash) ||
        (patch.expectedRound !== undefined && patch.expectedRound !== round)) {
      throw Object.assign(new Error("This comparison changed. Reload before deciding."), { statusCode: 409, code: "STALE_ITEM" });
    }
    const prev = decState.decisions[key] || {
      status: "pending",
      variant: defaultItemVariant(targetItem),
      comment: "",
    };
    const isStale = Boolean(staleDecision(prev, tracking, pairHash, prev.variant));
    const effectivePrevStatus = isStale ? "pending" : (prev.status || "pending");
    if (patch.expectedDecision !== undefined && effectivePrevStatus !== patch.expectedDecision) {
      throw Object.assign(new Error("This decision changed. Reload before deciding."), { statusCode: 409, code: "STALE_ITEM" });
    }
    const statusProvided = patch.status !== undefined;
    // Refuse to bind a stale approval/rejection without an explicit matching hash (protects against stale autosaves/tabs).
    if (
      statusProvided &&
      (patch.status === "approved" || patch.status === "rejected") &&
      (isStale || (prev.decisionHash && prev.decisionHash !== pairHash)) &&
      patch.expectedPairHash === undefined
    ) {
      throw Object.assign(new Error("This comparison changed. Reload before deciding."), { statusCode: 409, code: "STALE_ITEM" });
    }
    // Autosaving notes or triage must never reaffirm a decision from a different comparison.
    const nextStatus = statusProvided ? patch.status : isStale ? "pending" : prev.status;
    if (nextStatus === "approved" && INVALID_CAPTURES.has(baselineState(targetItem, kind))) {
      throw Object.assign(new Error("A valid capture is required for approval."), { statusCode: 409, code: "INVALID_CAPTURE" });
    }
    if (!VALID_DECISIONS.has(nextStatus)) {
      throw new Error(`Invalid decision status: ${nextStatus}`);
    }

    let nextVariant = prev.variant;
    if (patch.variant !== undefined && patch.variant !== null) {
      const candidate = String(patch.variant).trim();
      if (!candidate || isReference(candidate)) {
        throw new Error(`Cannot save non-variant reference as decision variant: ${candidate}`);
      }
      const allowedVariants =
        Array.isArray(targetItem?.variants) && targetItem.variants.length > 0
          ? targetItem.variants.map(variantId)
          : ["A"];
      if (!allowedVariants.includes(candidate)) {
        throw new Error(`Invalid variant "${candidate}" for item ${key} (allowed: ${allowedVariants.join(", ")})`);
      }
      nextVariant = candidate;
    }

    const { arena, ...previousDecision } = prev;
    decState.decisions[key] = {
      ...(statusProvided ? { status: nextStatus, decisionHash: pairHash, decisionRound: round } : previousDecision),
      variant: nextVariant,
      comment: patch.comment !== undefined ? String(patch.comment) : prev.comment,
      // Legacy decisions without a hash use this timestamp to detect a stale round.
      ...((statusProvided || !isStale) && { updatedAt: now }),
      ...arenaFields(targetItem.variants, arena, patch, nextVariant),
    };
    decState.updatedAt = now;
    writeBundleDecisions(bDir, decState, spec, { ...opts, excludeItemIds: new Set([key]) });
    if (statusProvided) writeSeenBatch(bDir, rounds, [{ itemId: key, pairHash }], false);
    return loadBundle(projectId, bId, rootDir);
  });
}

function groupTargets(spec, items, payload) {
  if (payload.mode === "restore") {
    const { entries, appliedAt } = payload;
    if (!Array.isArray(entries) || !entries.length ||
        entries.some(e => typeof e?.itemId !== "string" || !VALID_DECISIONS.has(e.status)) ||
        new Set(entries.map(e => e.itemId)).size !== entries.length) {
      throw Object.assign(new Error("Expected unique restore entries with valid decisions."), { statusCode: 400 });
    }
    const appliedMs = isoTimeMs(appliedAt);
    if (appliedMs < 0) {
      throw Object.assign(new Error("A valid batch timestamp (appliedAt) is required for restore."), { statusCode: 400 });
    }
    return { entries, appliedMs };
  }

  const group = normalizeChromeGroups(spec.chromeGroups).find(g => g.id === payload.groupId);
  if (group?.verified !== true) {
    throw Object.assign(new Error("A verified group is required."), { statusCode: 409, code: "UNVERIFIED_GROUP" });
  }
  const { status, excludeIds = [], expectedHashes, expectedRounds } = payload;
  if (!VALID_DECISIONS.has(status) || !Array.isArray(excludeIds) || excludeIds.some(id => typeof id !== "string")) {
    throw Object.assign(new Error("Invalid group decision or exclusions."), { statusCode: 400 });
  }
  const excluded = new Set(excludeIds);
  const members = [...new Set(group.itemIds)].filter(id => items.has(id));
  const entries = members.filter(id => !excluded.has(id)).map(itemId => ({
    itemId, expectedPairHash: expectedHashes?.[itemId],
    expectedRound: expectedRounds && Object.hasOwn(expectedRounds, itemId) ? expectedRounds[itemId] : undefined,
  }));
  if (!entries.length) throw Object.assign(new Error("No group members selected."), { statusCode: 400 });
  return { entries, excludedIds: members.filter(id => excluded.has(id)) };
}

export function saveBundleGroupDecision(projectId, bundleId, payload, rootDir = PROJECTS_DIR, opts = {}) {
  const bId = assertSafeSegment(bundleId, "bundleId");
  const bDir = resolveInside(bundlesRoot(projectId, rootDir), bId);
  return withBundleLock(bDir, () => {
    const spec = readJsonSafe(localAsset(bDir, "review-bundle.json"), null);
    if (!spec) throw new Error(`Bundle not found: ${bId}`);
    const items = new Map(bundleItems(spec).map((item, i) => [bundleItemId(item, i), item]));
    const restore = payload.mode === "restore";
    const { entries, excludedIds, appliedMs } = groupTargets(spec, items, payload);
    const kind = bundleKind(spec);
    const rounds = readRounds(bDir);
    const decState = readBundleDecisions(bDir);
    const staleItemIds = [], invalidItemIds = [], changedItemIds = [];
    const previousDecisions = [];
    for (const entry of entries) {
      const { itemId, expectedPairHash, expectedRound } = entry;
      const item = items.get(itemId);
      if (!item) {
        staleItemIds.push(itemId);
        continue;
      }
      const tracking = rounds[itemId] || {};
      const round = tracking.round || 1;
      const pairHash = (kind !== "regression" && tracking.hash) || itemHash(bDir, item, kind);
      if (expectedPairHash !== pairHash || (expectedRound !== undefined && expectedRound !== round)) {
        staleItemIds.push(itemId);
      }
      const prev = decState.decisions[itemId];
      if (restore) {
        if (entry.status === "approved" && INVALID_CAPTURES.has(baselineState(item, kind))) {
          invalidItemIds.push(itemId);
        }
        if (appliedMs !== null && isoTimeMs(prev?.updatedAt) > appliedMs) changedItemIds.push(itemId);
        continue;
      }
      if (payload.status === "approved" && INVALID_CAPTURES.has(baselineState(item, kind))) {
        invalidItemIds.push(itemId);
      }
      previousDecisions.push({
        itemId, hadEntry: Boolean(prev), status: prev?.status || "pending",
        variant: prev?.variant || defaultItemVariant(item), comment: prev?.comment || "",
        decisionHash: prev?.decisionHash ?? null, decisionRound: prev?.decisionRound ?? null,
        updatedAt: prev?.updatedAt ?? null, pairHash, round,
        ...arenaFields(item.variants, prev?.arena),
      });
    }
    if (invalidItemIds.length) {
      throw Object.assign(new Error("A valid capture is required for approval."), { statusCode: 409, code: "INVALID_CAPTURE", invalidItemIds });
    }
    if (staleItemIds.length) {
      throw Object.assign(new Error("Reload changed comparisons before deciding."), { statusCode: 409, code: "STALE_ITEM", staleItemIds });
    }
    if (changedItemIds.length) {
      throw Object.assign(new Error("Decisions changed after this batch."), { statusCode: 409, code: "CONCURRENT_CHANGE", changedItemIds });
    }

    const now = nextDecisionTime(decState);
    const ids = entries.map(e => e.itemId);
    if (restore) {
      for (const entry of entries) {
        const { itemId, status, decisionHash, decisionRound } = entry;
        if (entry.hadEntry === false) {
          delete decState.decisions[itemId];
          continue;
        }
        decState.decisions[itemId] = {
          status, variant: entry.variant || defaultItemVariant(items.get(itemId)),
          comment: entry.comment ?? "", updatedAt: entry.updatedAt ?? null,
          ...(decisionHash && { decisionHash }), ...(decisionRound != null && { decisionRound }),
          ...arenaFields(items.get(itemId).variants, undefined, { arena: entry.arena }),
        };
      }
    } else {
      for (const prev of previousDecisions) {
        decState.decisions[prev.itemId] = {
          status: payload.status, decisionHash: prev.pairHash, decisionRound: prev.round, variant: prev.variant,
          comment: payload.comment !== undefined ? String(payload.comment) : prev.comment, updatedAt: now,
          ...arenaFields(items.get(prev.itemId).variants, prev.arena, { status: payload.status }, prev.variant),
        };
      }
    }
    decState.updatedAt = now;
    // A mirrored file still contains the batch during undo, including entries just deleted.
    writeBundleDecisions(bDir, decState, spec, { ...opts, excludeItemIds: new Set(ids) });
    if (!restore) writeSeenBatch(bDir, rounds, previousDecisions, false);
    const bundle = loadBundle(projectId, bId, rootDir);
    if (restore) return { bundle, restoredIds: ids };
    return { bundle, groupId: payload.groupId, status: payload.status, appliedIds: ids, excludedIds, appliedAt: now, previousDecisions };
  });
}

function batchError(statusCode, code, message, details) {
  throw Object.assign(new Error(message), { statusCode, code, ...details });
}

function batchTargets(payload, restore) {
  const targets = restore ? payload.restoreEntries : payload?.itemIds;
  if (!Array.isArray(targets) || !targets.length) batchError(400, "EMPTY_BATCH", "Select at least one item.");
  if (restore) {
    const appliedMs = isoTimeMs(payload.appliedAt);
    if (appliedMs < 0) {
      batchError(400, "INVALID_BATCH", "A valid batch timestamp (appliedAt) is required for restore.");
    }
  }
  const hashes = payload.expectedHashes;
  const validHashes = hashes && typeof hashes === "object" && !Array.isArray(hashes);
  const expectedTs = payload.expectedUpdatedAt;
  const validExpectedTs = expectedTs && typeof expectedTs === "object" && !Array.isArray(expectedTs);
  const ids = new Set();
  return targets.map(target => {
    const entry = restore ? target : {
      itemId: target, status: payload.status, comment: payload.comment,
      expectedHash: validHashes && typeof target === "string" && Object.hasOwn(hashes, target) ? hashes[target] : undefined,
      expectedUpdatedAt: validExpectedTs && typeof target === "string" && Object.hasOwn(expectedTs, target) ? expectedTs[target] : undefined,
    };
    if (typeof entry?.itemId !== "string" || !entry.itemId.trim()) {
      batchError(400, "EMPTY_BATCH", "Expected a non-empty item ID.");
    }
    if (ids.has(entry.itemId) || !VALID_DECISIONS.has(entry.status) ||
        (entry.comment !== undefined && typeof entry.comment !== "string")) {
      batchError(400, "INVALID_BATCH", "Expected unique items with valid decisions and comments.");
    }
    ids.add(entry.itemId);
    return entry;
  });
}

export function saveBundleBatchDecision(projectId, bundleId, payload, rootDir = PROJECTS_DIR, opts = {}) {
  const dir = resolveInside(bundlesRoot(projectId, rootDir), assertSafeSegment(bundleId, "bundleId"));
  const restore = payload?.restoreEntries !== undefined;
  const entries = batchTargets(payload, restore);
  const appliedMs = restore ? isoTimeMs(payload.appliedAt) : -1;
  const { batchKind = "custom", assessmentId = null, agentVerdict = null } = payload;
  if (typeof batchKind !== "string" || (!restore && !["new_baselines", "smart_pass", "filtered", "custom"].includes(batchKind)) ||
      (assessmentId !== null && typeof assessmentId !== "string") ||
      ![null, "approve", "review", "caution"].includes(agentVerdict)) {
    batchError(400, "INVALID_BATCH", "Invalid batch metadata.");
  }
  return withBundleLock(dir, () => {
    const spec = readJsonSafe(localAsset(dir, "review-bundle.json"), null);
    if (!spec) batchError(404, "ITEM_NOT_FOUND", "Bundle not found.");
    const items = new Map(bundleItems(spec).map((item, i) => [bundleItemId(item, i), item]));
    const kind = bundleKind(spec);
    const rounds = readRounds(dir);
    const state = readBundleDecisions(dir);
    const now = nextDecisionTime(state);
    const staleItemIds = [], invalidItemIds = [], changedItemIds = [], previousStates = [], seen = [], restoreUnread = [];
    for (const entry of entries) {
      const { itemId, status, expectedHash } = entry;
      const item = items.get(itemId);
      if (!item) batchError(404, "ITEM_NOT_FOUND", "Bundle item not found.");
      const pairHash = (kind !== "regression" && rounds[itemId]?.hash) || itemHash(dir, item, kind);
      if (expectedHash !== pairHash) staleItemIds.push(itemId);
      if (status === "approved" && INVALID_CAPTURES.has(baselineState(item, kind))) invalidItemIds.push(itemId);
      const hadEntry = Object.hasOwn(state.decisions, itemId);
      const prev = hadEntry ? state.decisions[itemId] : null;
      if (restore) {
        if (isoTimeMs(prev?.updatedAt) > appliedMs) changedItemIds.push(itemId);
        continue;
      }
      if (entry.expectedUpdatedAt !== undefined && (prev?.updatedAt ?? null) !== entry.expectedUpdatedAt) {
        changedItemIds.push(itemId);
      }
      const tracking = rounds[itemId] || {};
      const variant = prev?.variant || defaultItemVariant(item);
      previousStates.push({
        itemId,
        hadEntry,
        status: prev?.status || "pending",
        variant,
        comment: prev?.comment || "",
        decisionHash: prev?.decisionHash ?? null,
        decisionRound: prev?.decisionRound ?? null,
        updatedAt: prev?.updatedAt ?? null,
        ...arenaFields(item.variants, prev?.arena),
        expectedHash: pairHash,
        wasUnread: isUnread(tracking),
      });
      seen.push({ itemId, pairHash });
    }
    if (invalidItemIds.length) batchError(400, "INVALID_CAPTURE", "Approval requires valid captures.", { invalidItemIds });
    if (staleItemIds.length) batchError(409, "STALE_DECISION", "Reload changed comparisons.", { staleItemIds });
    if (changedItemIds.length) batchError(409, "CONCURRENT_CHANGE", "Decisions changed concurrently.", { changedItemIds });

    if (restore) {
      for (const entry of entries) {
        const { itemId, status, decisionHash, decisionRound } = entry;
        const item = items.get(itemId);
        if (entry.hadEntry === false) {
          delete state.decisions[itemId];
        } else {
          state.decisions[itemId] = {
            status,
            variant: entry.variant || defaultItemVariant(item),
            comment: entry.comment ?? "",
            updatedAt: entry.updatedAt ?? null,
            ...(decisionHash ? { decisionHash } : {}),
            ...(decisionRound != null ? { decisionRound } : {}),
            ...arenaFields(item.variants, undefined, { arena: entry.arena }),
          };
        }
        if (entry.wasUnread === true) {
          const pairHash = (kind !== "regression" && rounds[itemId]?.hash) || itemHash(dir, item, kind);
          restoreUnread.push({ itemId, pairHash });
        }
      }
    } else {
      for (const prev of previousStates) {
        const item = items.get(prev.itemId);
        const tracking = rounds[prev.itemId] || {};
        state.decisions[prev.itemId] = {
          status: payload.status,
          variant: prev.variant,
          comment: payload.comment !== undefined ? String(payload.comment) : prev.comment,
          updatedAt: now,
          decisionHash: prev.expectedHash,
          decisionRound: tracking.round || 1,
          ...arenaFields(item.variants, prev.arena, { status: payload.status }, prev.variant),
        };
      }
    }

    const updatedIds = entries.map(entry => entry.itemId);
    const status = restore ? "restore" : payload.status;
    const alignedWithAgent = restore || !agentVerdict ? null :
      agentVerdict === "approve" ? status === "approved" : status !== "approved";
    state.batchHistory = [...(state.batchHistory || []), {
      at: now, status, batchKind, assessmentId, agentVerdict, count: updatedIds.length,
      itemIds: updatedIds.slice(0, 50), truncated: updatedIds.length > 50, alignedWithAgent,
    }].slice(-50);
    state.updatedAt = now;
    writeBundleDecisions(dir, state, spec, { ...opts, excludeItemIds: new Set(updatedIds) });
    if (!restore) writeSeenBatch(dir, rounds, seen, false);
    else if (restoreUnread.length) writeSeenBatch(dir, rounds, restoreUnread, true);
    return {
      ok: true, updatedIds, previousStates, appliedAt: now, status, batchKind,
      state: loadBundle(projectId, bundleId, rootDir),
    };
  });
}
