import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { newId, resolveInside } from "./storage.mjs";
import { ms, roundVideoSec, text } from "./recordings-packet.mjs";

const MiB = 1024 * 1024;
const COPY_BUF_BYTES = 256 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

export function checkedPath(base, ...parts) {
  const file = resolveInside(base, ...parts);
  let current = base;
  for (const part of path.relative(base, file).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unexpected recording symlink");
  }
  return file;
}

export function atomicFile(file, bytes) {
  const tmp = file + "." + newId("tmp");
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function writePreparedTripletAtomic(files) {
  const staged = [];
  try {
    for (const { target, bytes } of files) {
      const tmp = target + "." + newId("tmp");
      staged.push({ target, tmp });
      fs.writeFileSync(tmp, bytes, { flag: "wx" });
    }
    for (const { target, tmp } of staged) {
      fs.renameSync(tmp, target);
    }
  } finally {
    for (const { tmp } of staged) fs.rmSync(tmp, { force: true });
  }
}

export function openVerifiedRegularFile(srcPath) {
  let lstat;
  try {
    lstat = fs.lstatSync(srcPath);
  } catch {
    throw Object.assign(new Error("Invalid media source"), { statusCode: 400 });
  }
  if (lstat.isSymbolicLink()) throw Object.assign(new Error("Unexpected recording symlink"), { statusCode: 400 });
  if (!lstat.isFile()) throw Object.assign(new Error("Invalid media source"), { statusCode: 400 });
  let fd;
  try {
    fd = fs.openSync(srcPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    if (err?.code === "ELOOP") throw Object.assign(new Error("Unexpected recording symlink"), { statusCode: 400 });
    throw Object.assign(new Error("Invalid media source"), { statusCode: 400 });
  }
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) throw Object.assign(new Error("Invalid media source"), { statusCode: 400 });
    return { fd, size: fstat.size };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function copyFdToAtomicFile(srcFd, destPath) {
  const tmp = destPath + "." + newId("tmp");
  let dstFd = null;
  let total = 0;
  try {
    dstFd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    const buf = Buffer.allocUnsafe(COPY_BUF_BYTES);
    while (true) {
      const n = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let offset = 0;
      while (offset < n) offset += fs.writeSync(dstFd, buf, offset, n - offset);
      total += n;
    }
    fs.closeSync(dstFd);
    dstFd = null;
    fs.renameSync(tmp, destPath);
    return total;
  } finally {
    if (dstFd !== null) try { fs.closeSync(dstFd); } catch {}
    fs.rmSync(tmp, { force: true });
  }
}

export function inspectChunkSource(srcPathOrBuffer) {
  if (Buffer.isBuffer(srcPathOrBuffer)) {
    const sha256 = crypto.createHash("sha256").update(srcPathOrBuffer).digest("hex");
    return { size: srcPathOrBuffer.length, sha256, fd: null };
  }
  const { fd, size } = openVerifiedRegularFile(srcPathOrBuffer);
  try {
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(COPY_BUF_BYTES);
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
    return { size: pos, sha256: hash.digest("hex"), fd };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export function reconcileFileOffset(filePath, expectedBytes) {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile()) return;
  if (expectedBytes === 0) {
    fs.rmSync(filePath, { force: true });
  } else if (st.size > expectedBytes) {
    fs.truncateSync(filePath, expectedBytes);
  }
}

export function assertNotTruncated(filePath, expectedBytes) {
  if (!expectedBytes || expectedBytes <= 0) return;
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size < expectedBytes) {
    throw Object.assign(new Error("Recording media file is truncated below committed offset"), {
      statusCode: 500, code: "RECORDING_CORRUPT",
    });
  }
}

export function appendVerifiedChunk(source, srcFd, destPath, expectedBytes) {
  assertNotTruncated(destPath, expectedBytes);
  reconcileFileOffset(destPath, expectedBytes);
  let dstFd = null;
  let total = 0;
  try {
    if (Buffer.isBuffer(source)) {
      fs.appendFileSync(destPath, source);
      return source.length;
    }
    dstFd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND, 0o600);
    const buf = Buffer.allocUnsafe(COPY_BUF_BYTES);
    let pos = 0;
    while (true) {
      const n = fs.readSync(srcFd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      let offset = 0;
      while (offset < n) offset += fs.writeSync(dstFd, buf, offset, n - offset);
      total += n;
    }
    fs.closeSync(dstFd);
    dstFd = null;
    return total;
  } catch (err) {
    if (dstFd !== null) try { fs.closeSync(dstFd); } catch {}
    try { reconcileFileOffset(destPath, expectedBytes); } catch {}
    throw err;
  }
}

export function readTimelineLines(filePath, maxBytes) {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size === 0) return [];
  const limit = Math.min(st.size, maxBytes);
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  const decoder = new StringDecoder("utf8");
  const events = [];
  let carry = "";
  try {
    const buf = Buffer.allocUnsafe(COPY_BUF_BYTES);
    let pos = 0;
    while (pos < limit) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, limit - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunk = carry + decoder.write(buf.subarray(0, n));
      const lines = chunk.split("\n");
      carry = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try { events.push(JSON.parse(trimmed)); } catch { /* skip corrupt trailing partial line */ }
      }
    }
    const tail = (carry + decoder.end()).trim();
    if (tail) {
      try { events.push(JSON.parse(tail)); } catch { /* skip corrupt trailing partial line */ }
    }
  } finally {
    fs.closeSync(fd);
  }
  return events;
}

export function serializeEventsJsonl(events) {
  if (!events.length) return Buffer.alloc(0);
  return Buffer.from(events.map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
}

export function prepareFrame(frame, index) {
  const source = Buffer.isBuffer(frame) ? frame : frame?.dataUrl ?? frame?.buffer;
  let bytes = source;
  let declared;
  if (!Buffer.isBuffer(source)) {
    if (typeof source !== "string" || source.length > 4 * Math.ceil(2 * MiB / 3) + 32) throw new Error("Invalid keyframe size");
    const match = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source);
    if (!match) throw new Error("Invalid keyframe data URL");
    declared = match[1];
    bytes = Buffer.from(match[2], "base64");
  }
  const png = bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
  const jpeg = bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
  if (bytes.length > 2 * MiB || !(png || jpeg) || declared && declared !== (png ? "png" : "jpeg")) throw new Error("Invalid keyframe image");
  const file = `frames/kf-${String(index + 1).padStart(2, "0")}.${png ? "png" : "jpg"}`;
  const videoTimeSec = roundVideoSec(frame?.videoTimeSec);
  const kfProjectId = text(frame?.projectId, 128);
  const kfMode = text(frame?.mode, 40);
  const kfTargetId = text(frame?.targetId, 128);
  return {
    file,
    bytes,
    entry: {
      path: file,
      tMs: ms(frame.tMs),
      reason: text(frame.reason, 80),
      seq: Number.isInteger(frame.seq) ? frame.seq : null,
      ...(videoTimeSec !== null ? { videoTimeSec } : {}),
      ...(kfProjectId ? { projectId: kfProjectId } : {}),
      ...(kfMode ? { mode: kfMode } : {}),
      ...(kfTargetId ? { targetId: kfTargetId } : {}),
    },
  };
}

export function hashBatchPayload(serializedEvents, preparedFrames) {
  const hash = crypto.createHash("sha256");
  hash.update(serializedEvents);
  hash.update("\0");
  for (const item of preparedFrames) {
    const { path: _ignored, ...metaFields } = item.entry;
    hash.update(JSON.stringify(metaFields));
    hash.update("\0");
    hash.update(item.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function writePreparedFrames(dir, prepared) {
  const writtenPaths = [];
  try {
    for (const item of prepared) {
      const baseIndex = item.file.replace(/\.(?:jpg|png)$/, "");
      fs.rmSync(checkedPath(dir, `${baseIndex}.jpg`), { force: true });
      fs.rmSync(checkedPath(dir, `${baseIndex}.png`), { force: true });
      const fullPath = checkedPath(dir, item.file);
      // Track BEFORE writing so partial files created before ENOSPC are also cleaned up
      writtenPaths.push(fullPath);
      fs.writeFileSync(fullPath, item.bytes, { flag: "wx" });
    }
    return writtenPaths;
  } catch (err) {
    for (const p of writtenPaths) fs.rmSync(p, { force: true });
    throw err;
  }
}
