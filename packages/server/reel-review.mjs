// Video review closed loop: the "Feedback Ready" handoff package and the final-delivery downloads.
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { listAnnotations, resolveAnnotationFrameFile } from "../core/annotations.mjs";
import { listReels, markReelFeedbackReady, resolveRenderFile } from "../core/reels.mjs";
import { buildStudioUrls } from "../core/storage.mjs";
import { sendJson } from "./http.mjs";

const pad = n => String(n).padStart(2, "0");

/** Frame-accurate `MM:SS:FF` (or `H:MM:SS:FF`) at the reel's frame rate. */
export function formatTimecode(sec, fps = 30) {
  if (!Number.isFinite(sec)) return null;
  const rate = Number.isFinite(fps) && fps >= 1 ? fps : 30;
  const frames = Math.max(0, Math.round(sec * rate));
  const base = Math.round(rate);
  const whole = Math.floor(frames / base);
  const stamp = `${pad(Math.floor((whole % 3600) / 60))}:${pad(whole % 60)}:${pad(frames % base)}`;
  return whole >= 3600 ? `${Math.floor(whole / 3600)}:${stamp}` : stamp;
}

/** Everything a coding agent needs to act on one reel's open notes, without opening Studio. */
export function buildFeedbackReadyPayload(projectId, reel, { version, config, projectsDir } = {}) {
  const fps = Number(reel.fps) || 30;
  const all = listAnnotations(projectId, { targetType: "reel", targetId: reel.id }, projectsDir)
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  const replies = all.filter(a => a.parentId);
  const open = all.filter(a => !a.parentId && a.status === "open")
    .sort((a, b) => (a.timeSec ?? Infinity) - (b.timeSec ?? Infinity));
  const notes = open.map(note => {
    const strokes = Array.isArray(note.frameStrokes) ? note.frameStrokes : [];
    return {
      id: note.id,
      timeSec: note.timeSec ?? null,
      timecode: formatTimecode(note.timeSec, note.timecodeFps || fps),
      text: note.text,
      author: note.author || "Reviewer",
      source: note.source || "text",
      reelVersion: note.reelVersion ?? null,
      shapes: strokes.length,
      frameStrokes: strokes,
      frameImagePath: note.frameFile ? resolveAnnotationFrameFile(projectId, note.frameFile, projectsDir) : null,
      replies: replies.filter(reply => reply.parentId === note.id)
        .map(reply => ({ id: reply.id, author: reply.author || "Reviewer", text: reply.text, createdAt: reply.createdAt })),
    };
  });
  const versions = Array.isArray(reel.versions) ? reel.versions : [];
  const picked = versions.find(v => v.version === Number(version)) || versions[versions.length - 1] || null;
  return {
    event: "studio.feedback_ready",
    projectId,
    reelId: reel.id,
    title: reel.title,
    version: picked ? picked.version : reel.version || 1,
    versionLabel: picked?.label || "",
    round: reel.round || 1,
    status: reel.status,
    fps,
    sourceThreadId: reel.sourceThreadId || null,
    feedbackReadyAt: reel.feedbackReadyAt || null,
    counts: {
      open: notes.length,
      resolved: all.filter(a => !a.parentId && a.status === "resolved").length,
      replies: notes.reduce((sum, note) => sum + note.replies.length, 0),
      shapes: notes.reduce((sum, note) => sum + note.shapes, 0),
    },
    notes,
    urls: buildStudioUrls({ project: projectId, mode: "reels", reel: reel.id }, config),
  };
}

function findReel(projectId, reelId, projectsDir) {
  const reel = listReels(projectId, projectsDir).find(r => r.id === reelId);
  if (!reel) throw Object.assign(new Error(`Reel not found: ${reelId}`), { statusCode: 404 });
  return reel;
}

/** POST /api/projects/:id/reels/:reelId/feedback-ready. Records the closed round; never calls out. */
export function feedbackReadyRoute(res, projectId, reelId, body, { projectsDir, config, state }) {
  const dryRun = body?.dryRun === true;
  const current = findReel(projectId, reelId, projectsDir);
  // A dry run previews the package without closing the round, so the reviewer sees what would be handed off.
  const reel = dryRun ? current : markReelFeedbackReady(projectId, reelId, projectsDir);
  const payload = buildFeedbackReadyPayload(projectId, reel, { version: body?.version, config, projectsDir });
  const cliCommand = `node bin/studio.mjs feedback --project ${projectId} --json`;
  if (dryRun) return sendJson(res, 200, { ok: true, transport: "local", delivered: false, dryRun: true, payload, cliCommand });
  return sendJson(res, 200, {
    ok: true, transport: "local", delivered: false, payload, cliCommand, state: state.broadcast("reel_feedback_ready"),
  });
}

const DELIVERY_KINDS = [
  ["master4k", "4k-master", ["all"]],
  ["social1080p", "social-1080p", ["all", "social"]],
  ["captionsSrt", "captions", ["all", "social"]],
];

function deliveryFiles(projectId, reel, projectsDir) {
  const delivery = reel.delivery;
  if (!delivery) return [];
  const entry = (kind, label, ref, name, bundles) => {
    const file = ref ? resolveRenderFile(projectId, ref, projectsDir) : null;
    if (!file) return null;
    return { kind, label, ref, file, name: name + path.extname(ref).toLowerCase(), bytes: fs.statSync(file).size, bundles };
  };
  return [
    ...DELIVERY_KINDS.map(([kind, name, bundles]) => entry(kind, kind, delivery[kind], name, bundles)),
    ...delivery.thumbnails.map((thumb, index) => entry("thumbnail", thumb.label, thumb.file, `thumbnails/frame-${index + 1}`, ["all", "social"])),
  ].filter(Boolean);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crcCache = new Map();

function crcUpdate(crc, chunk) {
  for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}

async function crcOfFile(file, res) {
  const { size, mtimeMs } = fs.statSync(file);
  const cached = crcCache.get(file);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.crc;
  let crc = 0xffffffff;
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  const cancel = () => stream.destroy();
  res.once("close", cancel);
  res.once("error", cancel);
  try {
    for await (const chunk of stream) crc = crcUpdate(crc, chunk);
  } finally {
    res.off("close", cancel);
    res.off("error", cancel);
    stream.destroy();
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  if (crcCache.size > 256) crcCache.clear();
  crcCache.set(file, { size, mtimeMs, crc });
  return crc;
}

function dosStamp(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

// Stored (uncompressed) ZIP: media is already compressed, and a known size lets browsers show progress.
function zipHeader(entry, central) {
  const name = Buffer.from(entry.name, "utf8");
  const head = Buffer.alloc(central ? 46 : 30);
  let o = head.writeUInt32LE(central ? 0x02014b50 : 0x04034b50, 0);
  if (central) o = head.writeUInt16LE(20, o);
  o = head.writeUInt16LE(20, o);
  o = head.writeUInt16LE(0x0800, o); // UTF-8 names
  o = head.writeUInt16LE(0, o);
  o = head.writeUInt16LE(entry.stamp.time, o);
  o = head.writeUInt16LE(entry.stamp.day, o);
  o = head.writeUInt32LE(entry.crc, o);
  o = head.writeUInt32LE(entry.bytes, o);
  o = head.writeUInt32LE(entry.bytes, o);
  o = head.writeUInt16LE(name.length, o);
  o = head.writeUInt16LE(0, o);
  if (central) {
    o += 6; // comment length, disk number, internal attributes
    o = head.writeUInt32LE(0, o);
    head.writeUInt32LE(entry.offset, o);
  }
  return Buffer.concat([head, name]);
}

const ZIP_LIMIT = 0xffffffff - 64 * 1024;

async function sendZip(req, res, fileName, entries) {
  let offset = 0;
  for (const entry of entries) {
    if (res.destroyed) return;
    entry.stamp = dosStamp(entry.file ? fs.statSync(entry.file).mtime : new Date());
    entry.crc = entry.file ? await crcOfFile(entry.file, res) : (crcUpdate(0xffffffff, entry.data) ^ 0xffffffff) >>> 0;
    entry.offset = offset;
    offset += zipHeader(entry, false).length + entry.bytes;
  }
  const central = Buffer.concat(entries.map(entry => zipHeader(entry, true)));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  const total = offset + central.length + end.length;
  if (total > ZIP_LIMIT || entries.length > 0xfffe) {
    return sendJson(res, 413, { ok: false, error: "Delivery is too large for a single archive. Download the files individually." });
  }
  res.writeHead(200, {
    "Content-Type": "application/zip",
    "Content-Length": String(total),
    "Content-Disposition": `attachment; filename="${fileName}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") return res.end();
  // pipeline cancels backpressure waits on response close/error and returns the generator.
  await pipeline(async function* ({ signal }) {
    for (const entry of entries) {
      yield zipHeader(entry, false);
      if (!entry.file) { yield entry.data; continue; }
      const stream = fs.createReadStream(entry.file, { highWaterMark: 1024 * 1024, signal });
      try {
        yield* stream;
      } finally {
        stream.destroy();
      }
    }
    yield central;
    yield end;
  }, res);
}

/** GET /api/projects/:id/reels/:reelId/delivery[?bundle=all|social]. JSON manifest, or one ZIP of the bundle. */
export async function deliveryRoute(req, res, url, projectId, reelId, { projectsDir }) {
  const reel = findReel(projectId, reelId, projectsDir);
  const files = deliveryFiles(projectId, reel, projectsDir);
  const manifest = {
    projectId, reelId, title: reel.title, version: reel.version || 1, status: reel.status,
    files: files.map(({ kind, label, ref, name, bytes, bundles }) => ({ kind, label, file: ref, name, bytes, bundles })),
  };
  const bundle = url.searchParams.get("bundle");
  if (!bundle) return sendJson(res, 200, { ok: true, ...manifest });
  if (!["all", "social"].includes(bundle)) return sendJson(res, 400, { ok: false, error: "Unknown delivery bundle" });
  const picked = files.filter(file => file.bundles.includes(bundle));
  if (!picked.length) return sendJson(res, 404, { ok: false, error: "No delivery files are ready" });
  const data = Buffer.from(JSON.stringify({ ...manifest, bundle, files: manifest.files.filter(f => f.bundles.includes(bundle)) }, null, 2) + "\n");
  const safeId = reelId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return sendZip(req, res, `${safeId}-${bundle === "all" ? "delivery" : "social"}.zip`, [
    ...picked.map(({ file, name, bytes }) => ({ file, name: `${safeId}/${name}`, bytes })),
    { data, name: `${safeId}/delivery.json`, bytes: data.length },
  ]);
}
