// Shared state for the video review surfaces: timecodes, revisions, note filters, drawing and handoff.
// Pure state and helpers with no view imports, so every reels module can depend on it without cycles.

export const DRAW_COLORS = ["#d946ef", "#facc15", "#22c55e", "#f97316"];
export const DRAW_TOOLS = ["arrow", "line", "rect", "pen"];
const APPROVED = new Set(["approved_draft", "ready_for_final", "final"]);

export const reelReview = {
  scope: "",
  noteFilter: "open", // "open" | "resolved"
  versionFilter: "all", // "all" | version number
  version: null, // selected revision; null follows the latest
  general: false, // composer writes a general note instead of pinning the playhead
  replyTo: "",
  shapesFor: "", // note whose saved shapes are pinned over the paused frame
  deliveryOpen: false,
  deliveryPreview: "social1080p",
  seekOnLoad: null, // seconds from a `?t=` deep link or a revision switch, applied once
  restoreCompare: "", // compare mode to bring back after a revision that has nothing to compare against
  compareOn: false, // before/after comparison stays off the stage until the reviewer asks for it
};

export function syncReviewScope(projId, reelId) {
  const scope = projId && reelId ? `${projId}::${reelId}` : "";
  if (scope === reelReview.scope) return false;
  Object.assign(reelReview, {
    scope, noteFilter: "open", versionFilter: "all", version: null, general: false, replyTo: "", shapesFor: "",
    deliveryOpen: false, deliveryPreview: "social1080p", restoreCompare: "", compareOn: false,
  });
  return true;
}

export function reelFps(reel) {
  const fps = Number(reel?.fps);
  return Number.isFinite(fps) && fps >= 1 && fps <= 240 ? fps : 30;
}

const pad = (n) => String(n).padStart(2, "0");

/** Frame-accurate `MM:SS:FF` (or `H:MM:SS:FF`) at `fps`. */
export function fmtTimecode(sec, fps = 30) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return "";
  const frames = Math.max(0, Math.round(Number(sec) * fps));
  const base = Math.round(fps);
  const whole = Math.floor(frames / base);
  const stamp = `${pad(Math.floor((whole % 3600) / 60))}:${pad(whole % 60)}:${pad(frames % base)}`;
  return whole >= 3600 ? `${Math.floor(whole / 3600)}:${stamp}` : stamp;
}

/** Revisions that have a playable file, oldest first. The switcher appears only with two or more. */
export function reelVersions(reel) {
  return (Array.isArray(reel?.versions) ? reel.versions : []).filter((v) => v && v.ready !== false && v.video);
}

/** The revision on screen: the reviewer's pick, or the latest. Null when the reel has no revision list. */
export function activeVersion(reel) {
  const list = reelVersions(reel);
  if (list.length < 2) return null;
  return list.find((v) => v.version === reelReview.version) || list[list.length - 1];
}

export function isLatestVersion(reel, version = activeVersion(reel)) {
  const list = reelVersions(reel);
  return !version || !list.length || version.version === list[list.length - 1].version;
}

export function previousVersion(reel, version = activeVersion(reel)) {
  const list = reelVersions(reel);
  const index = version ? list.findIndex((v) => v.version === version.version) : -1;
  return index > 0 ? list[index - 1] : null;
}

/** Version number stamped on new notes, so the filter can tell revisions apart. */
export function noteVersion(reel) {
  return activeVersion(reel)?.version ?? null;
}

/** True when the revision on screen has an earlier cut to compare against. */
export function canCompareReel(reel) {
  if (!reel) return false;
  const version = activeVersion(reel);
  if (version && !isLatestVersion(reel, version)) return Boolean(previousVersion(reel, version));
  return Boolean(reel.previousRoundReady && reel.previousRoundVideo);
}

export function canShowDelivery(reel) {
  return Boolean(reel?.delivery && reel.deliveryReady && APPROVED.has(reel.status));
}

/** Top-level notes of a reel, with their replies attached (oldest reply first). */
export function threadNotes(annotations, reelId) {
  const all = (annotations || []).filter((a) => a.targetType === "reel" && a.targetId === reelId);
  const ids = new Set(all.map((a) => a.id));
  const replies = new Map();
  for (const a of all) {
    if (!a.parentId || !ids.has(a.parentId)) continue;
    if (!replies.has(a.parentId)) replies.set(a.parentId, []);
    replies.get(a.parentId).push(a);
  }
  for (const list of replies.values()) list.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return all.filter((a) => !a.parentId || !ids.has(a.parentId)).map((note) => ({ note, replies: replies.get(note.id) || [] }));
}

export function matchesVersionFilter(note) {
  return reelReview.versionFilter === "all" || note.reelVersion === reelReview.versionFilter;
}
