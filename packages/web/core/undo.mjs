import { t as tr } from "./i18n.mjs";
// One undo service for every mode. Each entry carries its own `undo` closure, so ⌘Z, the dock
// Undo buttons and the undo bar all run the same path and no caller switches on entry types.
import { toast } from "./context.mjs";

const MAX_ENTRIES = 50;
const stack = [];
let barEntry = null;
let barLabel = null;
let barTimer = null;

const isLive = (entry) => !entry.expiresAt || entry.expiresAt > Date.now();

/**
 * Record an undoable action.
 * @param {object} spec
 * @param {"design"|"reels"|"texts"|"*"} spec.mode - mode whose ⌘Z undoes it; "*" means any mode
 * @param {string|Function} [spec.label] - text for the undo bar
 * @param {() => Promise<unknown>} spec.undo - reverts the action and refreshes the UI. Throw or return false on failure.
 * @param {string} [spec.coalesceKey] - merge into the previous entry with the same key pushed within coalesceMs
 * @param {number} [spec.coalesceMs]
 * @param {number} [spec.ttlMs] - the action can only be undone for this long (server undo tokens, recordings)
 */
export function pushUndo({ mode, label = "", undo, coalesceKey = "", coalesceMs = 6000, ttlMs = 0 }) {
  const now = Date.now();
  const prev = stack[stack.length - 1];
  if (coalesceKey && !prev?.running && prev?.coalesceKey === coalesceKey && now - prev.ts < coalesceMs) {
    prev.ts = now;
    return prev;
  }
  const entry = { mode, label, undo, coalesceKey, ts: now, expiresAt: ttlMs ? now + ttlMs : 0 };
  stack.push(entry);
  if (stack.length > MAX_ENTRIES) stack.shift();
  // A newer action takes over ⌘Z, so a bar offering an older one would undo the wrong thing.
  if (barEntry) hideUndoBar();
  syncUndoButtons();
  return entry;
}

/** True when `mode` has its own undoable action (global entries excluded). */
export function hasUndo(mode) {
  return stack.some((e) => e.mode === mode && isLive(e));
}

export async function undoLast(mode) {
  const entry = stack.findLast((e) => (e.mode === mode || e.mode === "*") && isLive(e));
  if (!entry) {
    toast(tr("nothingToUndo"));
    return;
  }
  await runUndo(entry);
}

async function runUndo(entry) {
  if (!stack.includes(entry) || !isLive(entry)) {
    toast(tr("nothingToUndo"));
    return;
  }
  if (entry.running) return;
  entry.running = true;
  try {
    const result = await entry.undo();
    if (result === false) return;
    const currentIndex = stack.indexOf(entry);
    if (currentIndex >= 0) stack.splice(currentIndex, 1);
    if (barEntry === entry) hideUndoBar();
  } catch (err) {
    toast(err?.message || tr("couldNotUndo"));
  } finally {
    entry.running = false;
    syncUndoButtons();
  }
}

export function showUndoBar(entry, label = entry?.label, timeoutMs = 15000) {
  if (!entry) return;
  const bar = document.getElementById("reframeUndoBar");
  const msg = document.getElementById("reframeUndoMsg");
  if (!bar || !msg) return;
  barEntry = entry;
  barLabel = typeof label === "function" ? label : () => label || "";
  msg.textContent = barLabel();
  bar.classList.add("show");
  clearTimeout(barTimer);
  barTimer = setTimeout(hideUndoBar, timeoutMs);
}

export function hideUndoBar() {
  clearTimeout(barTimer);
  barTimer = null;
  barEntry = null;
  barLabel = null;
  document.getElementById("reframeUndoBar")?.classList.remove("show");
}

/** Closing the bar declines a time-limited offer; ordinary entries stay on the ⌘Z stack. */
function dismissUndoBar() {
  const entry = barEntry;
  hideUndoBar();
  if (entry?.expiresAt) {
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    syncUndoButtons();
  }
}

export function syncUndoButtons() {
  const designBtn = document.getElementById("btnUndoDesign");
  if (designBtn) designBtn.disabled = !hasUndo("design");
  const reelBtn = document.getElementById("btnUndoReel");
  if (reelBtn) reelBtn.disabled = !hasUndo("reels");
}

export function bindUndoBar() {
  document.addEventListener("studio-language-change", () => {
    if (barLabel) document.getElementById("reframeUndoMsg").textContent = barLabel();
  });
  document.getElementById("btnUndoReframe")?.addEventListener("click", () => {
    if (barEntry) runUndo(barEntry);
  });
  document.getElementById("btnCloseReframeUndo")?.addEventListener("click", dismissUndoBar);
}
