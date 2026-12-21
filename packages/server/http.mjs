import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { resolveInside } from "../core/storage.mjs";

const GZIP_MIN_BYTES = 1024;

export function acceptsGzip(req) {
  const raw = String(req?.headers?.["accept-encoding"] || "");
  if (!/\bgzip\b/i.test(raw)) return false;
  return !/\bgzip\s*;\s*q\s*=\s*0(?:\.0*)?(?:\s*,|\s*$)/i.test(raw);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.resolve(__dirname, "..", "web");
export const WEB_INDEX = path.join(WEB_DIR, "index.html");
const INSPECTOR_DIR = path.resolve(__dirname, "..", "inspector", "src");

const MIME = {
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".srt": "application/x-subrip; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8",
};

export const NO_CACHE = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
  Pragma: "no-cache",
  Expires: "0",
};

export function readBody(req, limitBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      if (total > limitBytes) return;
      total += chunk.length;
      if (total > limitBytes) {
        chunks.length = 0;
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function streamRequestToFile(req, destPath, limitBytes, { limitCode } = {}) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    let opened = false;
    let finished = false;
    const ws = fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 });
    ws.on("open", () => { opened = true; });
    const cleanupAndReject = (err) => {
      const done = () => {
        if (opened) fs.rmSync(destPath, { force: true });
        reject(err);
      };
      if (ws.closed || ws.destroyed) done();
      else {
        ws.once("close", done);
        ws.destroy();
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.pause();
      cleanupAndReject(err);
    };
    ws.on("error", fail);
    req.on("error", fail);
    req.on("aborted", () => fail(Object.assign(new Error("Upload aborted"), { statusCode: 499 })));
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limitBytes) {
        fail(Object.assign(new Error("Payload too large"), { statusCode: 413, ...(limitCode ? { code: limitCode } : {}) }));
        return;
      }
      if (!ws.write(chunk)) req.pause();
    });
    ws.on("drain", () => {
      if (!settled) req.resume();
    });
    req.on("end", () => {
      if (settled) return;
      ws.end();
    });
    ws.on("finish", () => {
      finished = true;
    });
    ws.on("close", () => {
      if (settled || !finished) return;
      settled = true;
      resolve({ bytes: total });
    });
  });
}

function requireJson(req) {
  const mime = (req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (mime !== "application/json") {
    throw Object.assign(new Error("Content-Type must be application/json"), { statusCode: 415 });
  }
}

export function guardApiRequest(req, pathname, config) {
  if (!/^\/api(?:\/|$)/.test(pathname) || ["GET", "HEAD"].includes(req.method)) return;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const port = req.socket.localPort;
    const allowed = new Set(["127.0.0.1", "localhost", "[::1]"].map(host => new URL(`http://${host}:${port}`).origin));
    if (config.publicUrl) allowed.add(new URL(config.publicUrl).origin);
    if (config.trustProxy === true) {
      const proto = req.headers["x-forwarded-proto"];
      const host = req.headers["x-forwarded-host"];
      if (["http", "https"].includes(proto) && /^[a-z0-9.:[\]-]+$/i.test(host || "")) {
        allowed.add(`${proto}://${host}`);
      }
    }
    if (!allowed.has(origin)) throw Object.assign(new Error("Cross-origin request blocked"), { statusCode: 403 });
  }
  const binary = req.method === "POST" && (pathname === "/api/voice/transcribe" ||
    /^\/api\/projects\/[^/]+\/(annotations\/voice|recordings\/[^/]+\/media(?:\/chunk)?)$/.test(pathname));
  if (!binary) return requireJson(req);
  if (!/^(audio|video)\/[\w.+-]+(?:;|$)/i.test(req.headers["content-type"] || "")) {
    throw Object.assign(new Error("Expected audio or video media"), { statusCode: 415 });
  }
}

export async function readJsonBody(req, limit = 2 * 1024 * 1024) {
  requireJson(req);
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  return JSON.parse(buf.toString("utf8"));
}

export function sendPreEncodedJson(res, status, rawBuf, gzBuf = null) {
  const req = res.req;
  const useGzip = rawBuf.length >= GZIP_MIN_BYTES && acceptsGzip(req);
  const body = useGzip ? (gzBuf || zlib.gzipSync(rawBuf, { level: 1 })) : rawBuf;
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Vary": "Accept-Encoding",
    ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
    ...NO_CACHE,
  };
  res.writeHead(status, headers);
  res.end(req?.method === "HEAD" ? undefined : body);
}

export function sendJson(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  sendPreEncodedJson(res, status, buf);
}

function buildWeakEtag(stat) {
  const ino = stat.ino !== undefined ? stat.ino.toString(16) : "0";
  const mtime = stat.mtimeNs !== undefined ? stat.mtimeNs.toString(16) : Math.trunc(stat.mtimeMs).toString(16);
  const ctime = stat.ctimeNs !== undefined ? stat.ctimeNs.toString(16) : Math.trunc(stat.ctimeMs || 0).toString(16);
  return `W/"${ino}-${stat.size.toString(16)}-${mtime}-${ctime}"`;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const raw = String(header).trim();
  if (raw === "*") return true;
  const norm = (tag) => tag.trim().replace(/^W\//i, "");
  const target = norm(etag);
  return raw.split(",").some((part) => norm(part) === target);
}

export function streamFileWithRanges(req, res, filePath, { allRanges = false, mime, immutable = false } = {}) {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = mime || MIME[ext] || "application/octet-stream";
  const etag = buildWeakEtag(stat);
  const lastModified = stat.mtime.toUTCString();
  const cacheControl = immutable ? "private, max-age=31536000, immutable" : "private, no-cache";
  const range = req.headers.range;
  function stream(options) {
    const input = fs.createReadStream(filePath, options);
    res.once("close", () => input.destroy());
    input.once("error", error => res.destroy(error));
    input.pipe(res);
  }

  if (range && (allRanges || ext === ".mp4" || ext === ".webm" || ext === ".m4a" || ext === ".wav" || ext === ".ogg" || ext === ".mp3")) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m && (m[1] || m[2])) {
      const start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
      const end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
      if (start <= end && start < stat.size) {
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(end - start + 1),
          "Content-Type": contentType,
          "ETag": etag,
          "Last-Modified": lastModified,
          "Cache-Control": cacheControl,
        });
        if (req.method === "HEAD") return res.end();
        stream({ start, end });
        return;
      }
    }
    if (allRanges) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
  }
  if (!range && etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, {
      "ETag": etag,
      "Last-Modified": lastModified,
      "Cache-Control": cacheControl,
    });
    return res.end();
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(stat.size),
    "Accept-Ranges": "bytes",
    "ETag": etag,
    "Last-Modified": lastModified,
    "Cache-Control": cacheControl,
  });
  if (req.method === "HEAD") return res.end();
  stream();
}

export const STATIC_ASSETS = {
  web: { root: WEB_DIR, extensions: new Set([".css", ".mjs", ".js", ".svg", ".json", ".webmanifest"]) },
  inspector: { root: INSPECTOR_DIR, extensions: new Set([".mjs", ".js"]) },
};

export function serveUiAsset(req, res, area, encodedPath) {
  let rel;
  try {
    rel = decodeURIComponent(encodedPath);
  } catch {
    return sendJson(res, 400, { error: "Invalid asset path" });
  }
  const { root, extensions } = STATIC_ASSETS[area];
  const ext = path.extname(rel);
  if (rel.includes("..") || rel.includes("\\") || rel.includes("\0") || path.isAbsolute(rel) || !extensions.has(ext)) {
    return sendJson(res, 404, { error: "Asset not found" });
  }
  try {
    const target = fs.realpathSync(resolveInside(root, rel));
    resolveInside(fs.realpathSync(root), target);
    const stat = fs.statSync(target, { bigint: true });
    if (!stat.isFile() || !extensions.has(path.extname(target))) return sendJson(res, 404, { error: "Asset not found" });
    const etag = buildWeakEtag(stat);
    if (etagMatches(req.headers["if-none-match"], etag)) {
      res.writeHead(304, { "ETag": etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding" });
      return res.end();
    }
    const rawSize = Number(stat.size);
    const useGzip = rawSize >= GZIP_MIN_BYTES && acceptsGzip(req);
    const rawBody = req.method === "HEAD" && !useGzip ? null : fs.readFileSync(target);
    const body = useGzip ? zlib.gzipSync(rawBody, { level: 1 }) : rawBody;
    res.writeHead(200, {
      "Content-Type": MIME[ext],
      "Content-Length": String(body ? body.length : rawSize),
      "ETag": etag,
      "Cache-Control": "no-cache",
      "Vary": "Accept-Encoding",
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
    });
    return res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    return sendJson(res, 404, { error: "Asset not found" });
  }
}
