import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function lockOwnerExited(lockPath) {
  const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
  if (ageMs > 60000) return true;
  const pid = Number(fs.readFileSync(lockPath, "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return ageMs > 5000;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
}

export function withProjectFileLock(lockPath, fn) {
  let fd = null;
  const start = Date.now();
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        if (lockOwnerExited(lockPath)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (readErr) {
        if (readErr.code !== "ENOENT") throw readErr;
      }
      if (Date.now() - start > 3000) {
        throw new Error(`Timed out acquiring ${path.basename(lockPath)}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export function slugify(input) {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

export function assertSafeSegment(seg, label = "id") {
  const s = String(seg || "").trim();
  if (!s || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(s) || s.includes("..")) {
    throw new Error(`Invalid ${label}: ${s}`);
  }
  return s;
}

export function resolveInside(baseDir, ...parts) {
  const base = path.resolve(baseDir);
  const full = path.resolve(base, ...parts);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error(`Path escapes base directory: ${parts.join("/")}`);
  }
  return full;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonSafe(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
  return data;
}

export function readJsonLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function writeJsonLinesAtomic(filePath, rows) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  fs.writeFileSync(tmp, payload, "utf8");
  fs.renameSync(tmp, filePath);
}

export function newId(prefix = "id") {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

export function resolveConfinedFile(rootDir, relPath, { allowMissing = false } = {}) {
  if (typeof relPath !== "string" || path.isAbsolute(relPath) || /[\\:\0]/.test(relPath)) return null;
  const parts = relPath.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return null;
  try {
    if (!fs.lstatSync(rootDir).isDirectory()) return null;
    const root = fs.realpathSync(rootDir);
    let file = root;
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat && allowMissing) return resolveInside(root, relPath);
      if (!stat || (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())) return null;
    }
    const real = fs.realpathSync(file);
    return real !== root ? resolveInside(root, real) : null;
  } catch {
    return null;
  }
}
