import fs from "node:fs";
import path from "node:path";
import {
  PROJECTS_DIR,
  ensureDir,
  resolveConfinedFile,
  withProjectFileLock,
  newId,
  readJsonLines,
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

function strokeSummaries(strokes) {
  if (!Array.isArray(strokes)) return null;
  return strokes.slice(0, 64).filter(s => s && typeof s === "object").map(s => {
    const box = s.bbox;
    let bbox = null;
    if (Array.isArray(box)) bbox = box.slice(0, 4).filter(Number.isFinite);
    else if (box && typeof box === "object") {
      bbox = Object.fromEntries(Object.entries(box).filter(([k, v]) => k.length <= 16 && Number.isFinite(v)).slice(0, 8));
    }
    return {
      tool: String(s.tool || "").slice(0, 32), color: String(s.color || "").slice(0, 32),
      pointsCount: Number.isSafeInteger(s.pointsCount) ? Math.max(0, s.pointsCount) : 0, bbox,
    };
  });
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
    const hasFrame = input.frameDataUrl != null;
    if (hasFrame && typeof input.frameDataUrl !== "string") throw invalidFrame("Expected a frame data URL");
    const text = String(input.text || "").trim() || (hasFrame ? frameLabel(input.timeSec) : "");
    if (!text) throw new Error("Annotation text is required");
    const filePath = annotationsPath(projectId, rootDir);
    const rows = readJsonLines(filePath);
    const quote = parseQuoteSelector(input.quote);
    const now = new Date().toISOString();
    const id = input.id ? String(input.id) : newId("ann");
    const existingIdx = input.id ? rows.findIndex((r) => r.id === id) : -1;
    const previous = rows[existingIdx];
    const frameStrokes = hasFrame || input.frameStrokes !== undefined
      ? strokeSummaries(input.frameStrokes) : previous?.frameStrokes ?? null;
    const frameFile = hasFrame ? saveAnnotationFrame(projectId, id, input.frameDataUrl, rootDir) : previous?.frameFile ?? null;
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
      targetType: String(input.targetType || "reel"), // reel | bundle_item | text_doc
      targetId: String(input.targetId || ""),
      bundleId: input.bundleId ? String(input.bundleId) : null,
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
    writeJsonLinesAtomic(filePath, rows);
    return row;
  });
}

export function deleteAnnotation(projectId, annotationId, rootDir = PROJECTS_DIR) {
  return withAnnotationsLock(projectId, rootDir, () => {
    const filePath = annotationsPath(projectId, rootDir);
    const rows = readJsonLines(filePath);
    const target = rows.find((r) => r.id === annotationId);
    if (!target) throw new Error(`Annotation not found: ${annotationId}`);
    const next = rows.filter((r) => r.id !== annotationId);
    writeJsonLinesAtomic(filePath, next);
    if (target.frameFile) removeFrame(projectId, target.frameFile, rootDir);
    if (target.audioFile) {
      const audioPath = resolveAnnotationAudioFile(projectId, target.audioFile, rootDir);
      if (audioPath) {
        try { fs.unlinkSync(audioPath); } catch {}
      }
    }
    return { deleted: annotationId };
  });
}
