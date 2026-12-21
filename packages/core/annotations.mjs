import fs from "node:fs";
import path from "node:path";
import {
  PROJECTS_DIR,
  ensureDir,
  resolveConfinedFile,
  withProjectFileLock,
  newId,
  readJsonLines,
  writeJsonAtomic,
  writeJsonLinesAtomic,
} from "./storage.mjs";
import { appendTasteRule, projectDataDir, projectDir } from "./projects.mjs";

function annotationsPath(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDataDir(projectId, rootDir), "annotations.jsonl");
}

export function annotationsAudioDir(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDataDir(projectId, rootDir), "annotations-audio");
}

export function annotationsFramesDir(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDataDir(projectId, rootDir), "annotations-frames");
}

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const JPEG = Buffer.from("ffd8ff", "hex");

function invalidFrame(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function frameBytes(value) {
  let bytes = value;
  let mime;
  if (typeof value === "string") {
    const prefix = /^data:image\/(png|jpeg);base64,/.exec(value);
    if (!prefix) throw invalidFrame("Expected a PNG or JPEG frame data URL");
    mime = prefix[1];
    const encoded = value.slice(prefix[0].length);
    if (encoded.length > Math.ceil(MAX_FRAME_BYTES / 3) * 4) throw invalidFrame("Frame exceeds 4 MiB");
    bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) throw invalidFrame("Invalid frame base64");
  }
  if (!Buffer.isBuffer(bytes)) throw invalidFrame("Expected a frame data URL or Buffer");
  if (bytes.length > MAX_FRAME_BYTES) throw invalidFrame("Frame exceeds 4 MiB");
  const type = bytes.subarray(0, 8).equals(PNG) ? "png" : bytes.subarray(0, 3).equals(JPEG) ? "jpeg" : null;
  if (!type || (mime && type !== mime)) throw invalidFrame("Invalid PNG or JPEG frame signature");
  return { bytes, ext: type === "png" ? "png" : "jpg" };
}

function framePath(projectId, fileName, rootDir, writing) {
  const dir = annotationsFramesDir(projectId, rootDir);
  for (const parent of [projectDir(projectId, rootDir), path.dirname(dir), dir]) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return null;
  }
  const file = path.join(dir, fileName);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return (stat ? stat.isFile() : writing) ? file : null;
}

export function saveAnnotationFrame(projectId, annotationId, dataUrlOrBuffer, rootDir = PROJECTS_DIR) {
  if (typeof annotationId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(annotationId)) {
    throw invalidFrame("Invalid annotation frame id");
  }
  const { bytes, ext } = frameBytes(dataUrlOrBuffer);
  const fileName = `${annotationId}.${ext}`;
  const file = framePath(projectId, fileName, rootDir, true);
  if (!file) throw invalidFrame("Unsafe frame directory or file (symlink or invalid type)");
  ensureDir(path.dirname(file));
  const tmp = file + "." + newId("tmp");
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return fileName;
}

export function resolveAnnotationFrameFile(projectId, fileName, rootDir = PROJECTS_DIR) {
  if (typeof fileName !== "string" || path.basename(fileName) !== fileName ||
      !/^[a-zA-Z0-9_-]{1,128}\.(png|jpg)$/.test(fileName)) return null;
  return framePath(projectId, fileName, rootDir, false);
}

function removeFrame(projectId, fileName, rootDir) {
  const file = resolveAnnotationFrameFile(projectId, fileName, rootDir);
  if (file) fs.rmSync(file, { force: true });
}

const MAX_STROKE_POINTS = 96;
const unit = n => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;

// Optional compact vector path (normalized 0..1) so the UI can replay a shape over the paused frame.
function strokePoints(points) {
  if (!Array.isArray(points)) return null;
  const valid = points.filter(p => p && typeof p === "object" && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (valid.length < 2) return null;
  const step = Math.max(1, (valid.length - 1) / (MAX_STROKE_POINTS - 1));
  const kept = [];
  for (let i = 0; kept.length < MAX_STROKE_POINTS && Math.round(i) < valid.length; i += step) kept.push(valid[Math.round(i)]);
  kept[kept.length - 1] = valid[valid.length - 1];
  return kept.map(p => ({ x: unit(p.x), y: unit(p.y) }));
}

function strokeSummaries(strokes) {
  if (!Array.isArray(strokes)) return null;
  return strokes.slice(0, 64).filter(s => s && typeof s === "object").map(s => {
    const box = s.bbox;
    let bbox = null;
    if (Array.isArray(box)) bbox = box.slice(0, 4).filter(Number.isFinite);
    else if (box && typeof box === "object") {
      bbox = Object.fromEntries(Object.entries(box).filter(([k, v]) => k.length <= 16 && Number.isFinite(v)).slice(0, 8));
    }
    const points = strokePoints(s.points);
    return {
      tool: String(s.tool || "").slice(0, 32), color: String(s.color || "").slice(0, 32),
      pointsCount: Number.isSafeInteger(s.pointsCount) ? Math.max(0, s.pointsCount) : 0, bbox,
      ...(points && { points }),
    };
  });
}

// Optional review-thread fields. Absent input leaves the stored note exactly as before.
function threadFields(input, rows) {
  const fields = {};
  if (input.parentId != null && input.parentId !== "") {
    const parent = rows.find(r => r.id === String(input.parentId));
    if (!parent || parent.id === input.id || parent.targetType !== input.targetType || parent.targetId !== input.targetId ||
        (parent.bundleId || null) !== input.bundleId) {
      throw Object.assign(new Error("Parent annotation not found"), { statusCode: 400 });
    }
    // Threads stay one level deep: a reply to a reply joins the same thread.
    fields.parentId = parent.parentId || parent.id;
  }
  const author = typeof input.author === "string" ? input.author.trim().slice(0, 80) : "";
  if (author) fields.author = author;
  const version = Number(input.reelVersion);
  if (input.reelVersion != null && Number.isInteger(version) && version > 0 && version < 10000) fields.reelVersion = version;
  const fps = Number(input.timecodeFps);
  if (input.timecodeFps != null && Number.isFinite(fps) && fps >= 1 && fps <= 240) fields.timecodeFps = Math.round(fps * 1000) / 1000;
  return fields;
}

function frameLabel(timeSec) {
  if (!Number.isFinite(timeSec)) return "Frame anotado";
  const seconds = Math.max(0, Math.floor(timeSec));
  const stamp = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
  return `Frame anotado @${stamp}`;
}

export function parseQuoteSelector(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const exact = typeof value.exact === "string" ? value.exact : "";
  if (!exact.trim()) return null;
  const prefix = typeof value.prefix === "string" ? value.prefix.slice(-64) : "";
  const suffix = typeof value.suffix === "string" ? value.suffix.slice(0, 64) : "";
  const start = typeof value.start === "number" && Number.isFinite(value.start) && value.start >= 0 ? Math.floor(value.start) : 0;
  const end = typeof value.end === "number" && Number.isFinite(value.end) && value.end >= start ? Math.floor(value.end) : start + exact.length;
  return { exact, prefix, suffix, start, end };
}

export function saveAnnotationAudio(projectId, annotationId, buffer, ext = "m4a", rootDir = PROJECTS_DIR) {
  const safeExt = String(ext || "m4a").replace(/[^a-z0-9]/gi, "").toLowerCase() || "m4a";
  const safeId = String(annotationId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) throw new Error("Invalid annotation id");
  const dir = annotationsAudioDir(projectId, rootDir);
  const fileName = `${safeId}.${safeExt}`;
  const file = audioPath(projectId, fileName, rootDir, true);
  if (!file) throw new Error("Unsafe audio file");
  ensureDir(dir);
  fs.writeFileSync(file, buffer, { flag: "wx", mode: 0o600 });
  return fileName;
}

export function resolveAnnotationAudioFile(projectId, fileName, rootDir = PROJECTS_DIR) {
  return audioPath(projectId, fileName, rootDir, false);
}

function audioPath(projectId, name, rootDir, writing) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+\.(m4a|webm|ogg|wav|mp3|mp4)$/.test(name)) return null;
  if (!fs.lstatSync(projectDir(projectId, rootDir), { throwIfNoEntry: false })?.isDirectory()) return null;
  return resolveConfinedFile(projectDataDir(projectId, rootDir), "annotations-audio/" + name, { allowMissing: writing });
}

export function withAnnotationsLock(projectId, rootDir, fn) {
  const dir = ensureDir(projectDataDir(projectId, rootDir));
  return withProjectFileLock(path.join(dir, ".annotations.lock"), fn);
}

export function listAnnotations(projectId, { targetType, targetId, status } = {}, rootDir = PROJECTS_DIR) {
  let rows = readJsonLines(annotationsPath(projectId, rootDir));
  if (targetType) rows = rows.filter((r) => r.targetType === targetType);
  if (targetId) rows = rows.filter((r) => r.targetId === targetId);
  if (status) rows = rows.filter((r) => r.status === status);
  return rows.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

export function addAnnotation(projectId, input, rootDir = PROJECTS_DIR) {
  return withAnnotationsLock(projectId, rootDir, () => {
    for (const key of ["id", "parentId"]) {
      if (input[key] != null && (typeof input[key] !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input[key]))) {
        throw Object.assign(new Error("Invalid annotation " + key), { statusCode: 400 });
      }
    }
    const hasFrame = input.frameDataUrl != null;
    if (hasFrame && typeof input.frameDataUrl !== "string") throw invalidFrame("Expected a frame data URL");
    const filePath = annotationsPath(projectId, rootDir);
    const rows = readJsonLines(filePath);
    const quote = parseQuoteSelector(input.quote);
    const now = new Date().toISOString();
    const id = input.id ? String(input.id) : newId("ann");
    const existingIdx = input.id ? rows.findIndex((r) => r.id === id) : -1;
    const previous = rows[existingIdx];
    const text = (hasFrame && input.preserveText && previous?.text) ||
      String(input.text || "").trim() || (hasFrame ? frameLabel(input.timeSec) : "");
    if (!text) throw new Error("Annotation text is required");
    const targetType = input.targetType === undefined ? previous?.targetType || "reel" : input.targetType;
    if (!["project", "bundle", "bundle_item", "text_doc", "reel"].includes(targetType)) {
      throw Object.assign(new Error("Invalid annotation targetType"), { statusCode: 400 });
    }
    const targetId = targetType === "project" ? projectId : String(input.targetId ?? previous?.targetId ?? "");
    const bundleId = input.bundleId ? String(input.bundleId) : previous?.bundleId ?? null;
    const frameStrokes = hasFrame || input.frameStrokes !== undefined
      ? strokeSummaries(input.frameStrokes) : previous?.frameStrokes ?? null;
    const thread = threadFields({ ...input, targetId, targetType, bundleId }, rows);
    // A reused client ID must not overwrite the media still held for Undo.
    let frameFile = previous?.frameFile ?? null;
    if (hasFrame) {
      const reserved = !frameFile && ["png", "jpg"].some(ext => resolveAnnotationFrameFile(projectId, id + "." + ext, rootDir));
      const stem = frameFile ? path.parse(frameFile).name : reserved ? newId("frame") : id;
      frameFile = saveAnnotationFrame(projectId, stem, input.frameDataUrl, rootDir);
    }
    if (existingIdx >= 0) {
      const updated = {
        ...previous,
        ...(previous.status === "resolved" && previous.text !== text && input.status !== "resolved"
          ? { status: "open", resolvedAt: null } : {}),
        frameFile,
        frameStrokes,
        text,
        ...(typeof input.timeSec === "number" && Number.isFinite(input.timeSec)
          ? { timeSec: Number(input.timeSec.toFixed(2)) }
          : {}),
        ...(quote ? { quote } : {}),
        ...(input.source === "voice" ? { source: "voice" } : {}),
        updatedAt: now,
      };
      rows[existingIdx] = updated;
      writeJsonLinesAtomic(filePath, rows);
      if (previous.frameFile && previous.frameFile !== frameFile) removeFrame(projectId, previous.frameFile, rootDir);
      return updated;
    }
    const entry = {
      id,
      projectId,
      targetType, targetId, bundleId,
      text,
      source: input.source === "voice" ? "voice" : "text",
      timeSec: typeof input.timeSec === "number" && Number.isFinite(input.timeSec) ? Number(input.timeSec.toFixed(2)) : null,
      pin:
        input.pin && typeof input.pin.x === "number" && typeof input.pin.y === "number"
          ? {
              x: Math.max(0, Math.min(1, Number(input.pin.x.toFixed(4)))),
              y: Math.max(0, Math.min(1, Number(input.pin.y.toFixed(4)))),
              side: input.pin.side || "after",
            }
          : null,
      quote,
      frameFile,
      frameStrokes,
      ...thread,
      audioFile: input.audioFile ? path.basename(String(input.audioFile)) : null,
      audioMime: input.audioMime ? String(input.audioMime) : null,
      durationMs: typeof input.durationMs === "number" && Number.isFinite(input.durationMs) ? Math.round(input.durationMs) : null,
      provider: input.provider ? String(input.provider) : null,
      status: "open",
      promotedToTaste: false,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
    };
    rows.push(entry);
    writeJsonLinesAtomic(filePath, rows);
    return entry;
  });
}

export function resolveAnnotation(projectId, annotationId, patch = {}, rootDir = PROJECTS_DIR) {
  return withAnnotationsLock(projectId, rootDir, () => {
    const filePath = annotationsPath(projectId, rootDir);
    const rows = readJsonLines(filePath);
    const idx = rows.findIndex((r) => r.id === annotationId);
    if (idx < 0) throw Object.assign(new Error(`Annotation not found: ${annotationId}`), { statusCode: 404 });
    const row = { ...rows[idx] };
    const hasContentEdit = patch.text !== undefined || patch.timeSec !== undefined;
    if (patch.text !== undefined) {
      const clean = String(patch.text).trim();
      if (!clean) throw new Error("Annotation text is required");
      row.text = clean;
    }
    if (typeof patch.timeSec === "number" && Number.isFinite(patch.timeSec)) {
      row.timeSec = Number(patch.timeSec.toFixed(2));
    } else if (patch.timeSec === null) {
      row.timeSec = null; // back to a general note
    }
    const edited = row.text !== rows[idx].text;
    const nextStatus = patch.status ?? (edited ? "open" : hasContentEdit ? undefined : "resolved");
    if (nextStatus !== undefined && !["open", "resolved"].includes(nextStatus)) throw new Error("Invalid annotation status");
    row.updatedAt = new Date().toISOString();
    if (nextStatus) {
      row.status = nextStatus;
      row.resolvedAt = nextStatus === "resolved" ? new Date().toISOString() : null;
    }
    if (patch.promoteToTaste) {
      appendTasteRule(projectId, row.text, rootDir);
      row.promotedToTaste = true;
    }
    rows[idx] = row;
    if (nextStatus && !row.parentId) {
      // Replies follow their thread: resolving or reopening the note carries them along.
      rows.forEach((reply, i) => {
        if (reply.parentId === row.id && reply.status !== nextStatus) {
          rows[i] = { ...reply, status: nextStatus, resolvedAt: row.resolvedAt, updatedAt: row.updatedAt };
        }
      });
    }
    writeJsonLinesAtomic(filePath, rows);
    return row;
  });
}

function undoStore(projectId, rootDir, live) {
  const file = path.join(projectDir(projectId, rootDir), ".annotations-undo.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Invalid annotation undo file");
  let entries = [];
  if (stat) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) entries = parsed.filter(e => e && typeof e === "object" && Array.isArray(e.rows));
    } catch {}
  }
  const cutoff = Date.now() - 3600000;
  const keep = entries.filter(entry => Date.parse(entry.deletedAt) > cutoff).slice(-30);
  const save = () => {
    writeJsonAtomic(file, keep, { mode: 0o600 });
    const retained = [...live, ...keep.flatMap(entry => entry.rows)];
    for (const entry of entries) {
      if (keep.includes(entry)) continue;
      for (const row of entry.rows) {
        for (const [field, resolve] of [["frameFile", resolveAnnotationFrameFile], ["audioFile", resolveAnnotationAudioFile]]) {
          if (!row[field] || retained.some(other => other[field] === row[field])) continue;
          const media = resolve(projectId, row[field], rootDir);
          if (media) fs.rmSync(media, { force: true });
        }
      }
    }
  };
  if (keep.length !== entries.length) save();
  return { keep, save };
}

export function deleteAnnotation(projectId, annotationId, rootDir = PROJECTS_DIR, { strokeOnly = false } = {}) {
  return withAnnotationsLock(projectId, rootDir, () => {
    const filePath = annotationsPath(projectId, rootDir);
    const rows = readJsonLines(filePath);
    const target = rows.find(r => r.id === annotationId);
    if (!target) throw Object.assign(new Error("Annotation not found"), { statusCode: 404 });
    const removed = rows.filter(r => r.id === annotationId || r.parentId === annotationId);
    // A reply can arrive after the browser checked its snapshot.
    if (strokeOnly && (removed.length > 1 || target.text !== frameLabel(target.timeSec))) {
      throw Object.assign(new Error("Drawing has comments"), { statusCode: 409, code: "HAS_COMMENTS" });
    }
    const store = undoStore(projectId, rootDir, rows);
    store.keep.push({ id: annotationId, deletedAt: new Date().toISOString(), rows: removed });
    if (store.keep.length > 30) store.keep.shift();
    store.save();
    writeJsonLinesAtomic(filePath, rows.filter(r => !removed.includes(r)));
    return { deleted: annotationId };
  });
}

export function restoreDeletedAnnotation(projectId, annotationId, rootDir = PROJECTS_DIR) {
  return withAnnotationsLock(projectId, rootDir, () => {
    const filePath = annotationsPath(projectId, rootDir);
    const live = readJsonLines(filePath);
    const store = undoStore(projectId, rootDir, live);
    const index = store.keep.findLastIndex(entry => entry.id === annotationId);
    if (index < 0) throw Object.assign(new Error("Deleted annotation not found"), { statusCode: 404 });
    const { rows } = store.keep[index];
    const ids = new Set(live.map(row => row.id));
    const reply = rows.length === 1 && rows[0].parentId ? rows[0] : null;
    const orphan = reply && !live.some(row => row.id === reply.parentId && !row.parentId &&
      row.targetType === reply.targetType && row.targetId === reply.targetId && row.bundleId === reply.bundleId);
    if (rows.some(row => ids.has(row.id)) || orphan) {
      throw Object.assign(new Error("Annotation ID conflict or missing parent"), { statusCode: 409 });
    }
    live.push(...rows);
    writeJsonLinesAtomic(filePath, live);
    store.keep.splice(index, 1);
    store.save();
    return { restored: rows };
  });
}
