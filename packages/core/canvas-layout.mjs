// Spatial Canvas layout sidecar. Review data (bundles, reels, texts, annotations, decisions) stays in
// the project's own files; this file holds only where things sit on the board and board-only ink.
import fs from "node:fs";
import path from "node:path";
import { PROJECTS_DIR, readJsonSafe, withProjectFileLock, writeJsonAtomic } from "./storage.mjs";
import { projectDir } from "./projects.mjs";

export const CANVAS_COLORS = ["ink", "coral", "amber", "emerald", "indigo"];
export const CANVAS_MARK_TYPES = ["pen", "box", "arrow"];
export const CANVAS_LIMITS = {
  positions: 500, marks: 300, points: 200, coord: 50000, minSize: 60, maxSize: 4000, minInk: 1, maxInk: 40,
};

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ID_TEXT = "[^\\u0000-\\u001f\\u007f]{1,160}";
const REF_KEY = new RegExp(
  `^(?:item:[A-Za-z0-9][A-Za-z0-9._-]{0,80}:${ID_TEXT}|reel:${ID_TEXT}|text:${ID_TEXT}|ann:[A-Za-z0-9_-]{1,128})$`, "u");
const MARK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PATCH_KEYS = new Set(["positions", "removePositions", "marks", "addMarks", "removeMarks", "reset"]);
const POSITION_KEYS = new Set(["x", "y", "w", "h"]);
const MARK_KEYS = new Set(["id", "type", "color", "size", "points"]);

function invalid(message) {
  return Object.assign(new Error(message), { statusCode: 400, code: "INVALID_CANVAS_LAYOUT" });
}

const isPlainObject = value => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const round1 = value => Math.round(value * 10) / 10;
const inRange = (value, min, max) => typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;

export function isCanvasRefKey(key) {
  return typeof key === "string" && key.length <= 256 && !FORBIDDEN_KEYS.has(key) && REF_KEY.test(key);
}

function assertOnlyKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || !allowed.has(key)) throw invalid(`Unexpected ${label} field: ${key.slice(0, 40)}`);
  }
}

function parsePosition(value) {
  if (!isPlainObject(value)) throw invalid("Expected a position object");
  assertOnlyKeys(value, POSITION_KEYS, "position");
  const { coord, minSize, maxSize } = CANVAS_LIMITS;
  if (!inRange(value.x, -coord, coord) || !inRange(value.y, -coord, coord)) throw invalid("Position is outside the board");
  const out = { x: round1(value.x), y: round1(value.y) };
  for (const side of ["w", "h"]) {
    if (value[side] === undefined) continue;
    if (!inRange(value[side], minSize, maxSize)) throw invalid("Size is outside the allowed range");
    out[side] = round1(value[side]);
  }
  return out;
}

function parsePoint(point) {
  const { coord } = CANVAS_LIMITS;
  if (!Array.isArray(point) || point.length < 2 || point.length > 3) throw invalid("Expected [x, y] or [x, y, pressure] points");
  if (!inRange(point[0], -coord, coord) || !inRange(point[1], -coord, coord)) throw invalid("Point is outside the board");
  if (point.length === 3 && !inRange(point[2], 0, 1)) throw invalid("Pressure must be between 0 and 1");
  return point.length === 3
    ? [round1(point[0]), round1(point[1]), Math.round(point[2] * 100) / 100]
    : [round1(point[0]), round1(point[1])];
}

function parseMark(value) {
  if (!isPlainObject(value)) throw invalid("Expected a mark object");
  assertOnlyKeys(value, MARK_KEYS, "mark");
  if (typeof value.id !== "string" || !MARK_ID.test(value.id)) throw invalid("Invalid mark id");
  if (!CANVAS_MARK_TYPES.includes(value.type)) throw invalid("Invalid mark type");
  if (!CANVAS_COLORS.includes(value.color)) throw invalid("Invalid mark color");
  if (!Array.isArray(value.points)) throw invalid("Expected mark points");
  const min = value.type === "pen" ? 1 : 2;
  const max = value.type === "pen" ? CANVAS_LIMITS.points : 2;
  if (value.points.length < min || value.points.length > max) throw invalid("Invalid number of mark points");
  const mark = { id: value.id, type: value.type, color: value.color, points: value.points.map(parsePoint) };
  if (value.size !== undefined) {
    if (!inRange(value.size, CANVAS_LIMITS.minInk, CANVAS_LIMITS.maxInk)) throw invalid("Invalid mark size");
    mark.size = round1(value.size);
  }
  return mark;
}

function parseMarks(list, label) {
  if (!Array.isArray(list)) throw invalid(`Expected ${label} to be a list`);
  if (list.length > CANVAS_LIMITS.marks) throw invalid("Too many marks");
  const seen = new Set();
  return list.map(parseMark).filter(mark => !seen.has(mark.id) && seen.add(mark.id));
}

function parseIdList(list, label, test, max) {
  if (!Array.isArray(list) || list.length > max) throw invalid(`Expected ${label} to be a short list`);
  for (const id of list) if (!test(id)) throw invalid(`Invalid entry in ${label}`);
  return list;
}

export function emptyCanvasLayout() {
  return { positions: Object.create(null), marks: [], updatedAt: null };
}

export function canvasLayoutPath(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDir(projectId, rootDir), ".canvas-layout.json");
}

// A hand-edited or damaged file never breaks the board: unreadable entries are dropped on load.
function sanitize(raw) {
  const layout = emptyCanvasLayout();
  if (!isPlainObject(raw)) return layout;
  if (isPlainObject(raw.positions)) {
    for (const key of Object.keys(raw.positions)) {
      if (Object.keys(layout.positions).length >= CANVAS_LIMITS.positions) break;
      if (!isCanvasRefKey(key)) continue;
      try { layout.positions[key] = parsePosition(raw.positions[key]); } catch {}
    }
  }
  if (Array.isArray(raw.marks)) {
    const seen = new Set();
    for (const entry of raw.marks) {
      if (layout.marks.length >= CANVAS_LIMITS.marks) break;
      try {
        const mark = parseMark(entry);
        if (!seen.has(mark.id) && seen.add(mark.id)) layout.marks.push(mark);
      } catch {}
    }
  }
  if (typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))) {
    layout.updatedAt = new Date(raw.updatedAt).toISOString();
  }
  return layout;
}

function read(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  // Only a regular file is a layout. A link or directory in its place is ignored and replaced on write.
  if (!stat?.isFile()) return emptyCanvasLayout();
  return sanitize(readJsonSafe(file, null));
}

export function loadCanvasLayout(projectId, rootDir = PROJECTS_DIR) {
  return read(canvasLayoutPath(projectId, rootDir));
}

function write(file, layout) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) fs.rmSync(file, { recursive: true, force: true });
  writeJsonAtomic(file, layout, { mode: 0o600 });
  return layout;
}

/**
 * Merge a patch into the layout under a file lock:
 * `positions` (merge by ref key), `removePositions` (keys), `marks` (replace all),
 * `addMarks` (add or replace by id), `removeMarks` (ids) and `reset: true` (start from empty).
 */
export function patchCanvasLayout(projectId, patch, rootDir = PROJECTS_DIR) {
  if (!isPlainObject(patch)) throw invalid("Expected a layout patch object");
  assertOnlyKeys(patch, PATCH_KEYS, "layout");
  if (patch.reset !== undefined && typeof patch.reset !== "boolean") throw invalid("Expected reset to be true or false");
  const positions = [];
  if (patch.positions !== undefined) {
    if (!isPlainObject(patch.positions)) throw invalid("Expected positions to be an object");
    const keys = Object.keys(patch.positions);
    if (keys.length > CANVAS_LIMITS.positions) throw invalid("Too many positions");
    for (const key of keys) {
      if (!isCanvasRefKey(key)) throw invalid("Invalid layout key");
      positions.push([key, parsePosition(patch.positions[key])]);
    }
  }
  const removePositions = patch.removePositions === undefined ? []
    : parseIdList(patch.removePositions, "removePositions", isCanvasRefKey, CANVAS_LIMITS.positions);
  const marks = patch.marks === undefined ? null : parseMarks(patch.marks, "marks");
  const addMarks = patch.addMarks === undefined ? [] : parseMarks(patch.addMarks, "addMarks");
  const removeMarks = patch.removeMarks === undefined ? []
    : parseIdList(patch.removeMarks, "removeMarks", id => typeof id === "string" && MARK_ID.test(id), CANVAS_LIMITS.marks);

  const file = canvasLayoutPath(projectId, rootDir);
  return withProjectFileLock(file + ".lock", () => {
    const layout = patch.reset ? emptyCanvasLayout() : read(file);
    for (const key of removePositions) delete layout.positions[key];
    for (const [key, position] of positions) layout.positions[key] = position;
    if (Object.keys(layout.positions).length > CANVAS_LIMITS.positions) throw invalid("Too many positions");
    if (marks) layout.marks = marks;
    if (removeMarks.length) layout.marks = layout.marks.filter(mark => !removeMarks.includes(mark.id));
    for (const mark of addMarks) {
      const at = layout.marks.findIndex(existing => existing.id === mark.id);
      if (at >= 0) layout.marks[at] = mark;
      else layout.marks.push(mark);
    }
    if (layout.marks.length > CANVAS_LIMITS.marks) throw invalid("Too many marks");
    layout.updatedAt = new Date().toISOString();
    return write(file, layout);
  });
}

export function clearCanvasLayout(projectId, rootDir = PROJECTS_DIR) {
  const file = canvasLayoutPath(projectId, rootDir);
  return withProjectFileLock(file + ".lock", () => {
    fs.rmSync(file, { recursive: true, force: true });
    return emptyCanvasLayout();
  });
}
