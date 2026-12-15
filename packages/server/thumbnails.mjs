import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const ALLOWED_WIDTHS = [160, 320];
const MIN_BYTES_FOR_THUMB = 24 * 1024;
const MAX_CONCURRENT = 4;
const FFMPEG_TIMEOUT_MS = 8000;
const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), "lestra-studio-thumbs");

export function normalizeThumbWidth(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n <= 200 ? ALLOWED_WIDTHS[0] : ALLOWED_WIDTHS[1];
}

export function isRasterImagePath(filePath) {
  return RASTER_EXTS.has(path.extname(String(filePath || "")).toLowerCase());
}

export function createThumbnailer({ ffmpegPath = "ffmpeg", cacheDir = DEFAULT_CACHE_DIR, minBytes = MIN_BYTES_FOR_THUMB } = {}) {
  const inFlight = new Map();
  const queue = [];
  let active = 0;
  let ffmpegUnavailable = false;
  let dirReady = false;

  function ensureCacheDir() {
    if (dirReady) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    dirReady = true;
  }

  function runLimited(fn) {
    return new Promise((resolve, reject) => {
      const start = () => {
        active += 1;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            active -= 1;
            const next = queue.shift();
            if (next) next();
          });
      };
      if (active < MAX_CONCURRENT) start();
      else queue.push(start);
    });
  }

  async function renderJpegThumb(srcPath, destPath, width) {
    if (ffmpegUnavailable) return null;
    ensureCacheDir();
    const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.jpg`;
    // Filmstrip tiles (52x34) and hover cards (244x132) crop from top-center, so cap source height to 1:1
    // before scaling; turns a 375x36597 or 1920x17926 PNG (2.5MB) into a crisp ~5KB JPEG.
    const vf = `crop=iw:min(ih\\,max(2\\,iw)):0:0,scale='min(${width},iw)':-2:flags=fast_bilinear`;
    try {
      await execFileAsync(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel", "error",
          "-y",
          "-i", srcPath,
          "-frames:v", "1",
          "-vf", vf,
          "-q:v", "5",
          "-f", "image2",
          tmpPath,
        ],
        { timeout: FFMPEG_TIMEOUT_MS, windowsHide: true }
      );
      const outStat = fs.statSync(tmpPath);
      if (!outStat.isFile() || outStat.size === 0) {
        fs.rmSync(tmpPath, { force: true });
        return null;
      }
      fs.renameSync(tmpPath, destPath);
      return destPath;
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      if (err?.code === "ENOENT") ffmpegUnavailable = true;
      return null;
    }
  }

  async function getThumbnail(filePath, requestedWidth) {
    const width = normalizeThumbWidth(requestedWidth);
    if (!width || !isRasterImagePath(filePath)) return null;
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size < minBytes) return null;

    const key = crypto
      .createHash("sha256")
      .update(`${filePath}\0${stat.size}\0${Math.trunc(stat.mtimeMs)}\0${width}`)
      .digest("hex")
      .slice(0, 32);
    const destPath = path.join(cacheDir, `${key}.jpg`);

    try {
      const cached = fs.statSync(destPath);
      if (cached.isFile() && cached.size > 0) {
        return { filePath: destPath, mime: "image/jpeg" };
      }
    } catch {}

    let pending = inFlight.get(key);
    if (!pending) {
      pending = runLimited(() => renderJpegThumb(filePath, destPath, width)).finally(() => {
        inFlight.delete(key);
      });
      inFlight.set(key, pending);
    }
    const built = await pending;
    return built ? { filePath: built, mime: "image/jpeg" } : null;
  }

  return { getThumbnail };
}
