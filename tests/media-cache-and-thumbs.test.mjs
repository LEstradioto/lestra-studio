import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { createStudioServer } from "../packages/server/server.mjs";
import { createProject } from "../packages/core/projects.mjs";

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (~c) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeNoisyTallPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  let seed = 1337;
  for (let y = 0; y < height; y++) {
    const start = y * rowBytes;
    raw[start] = 0;
    for (let x = 0; x < width; x++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const p = start + 1 + x * 4;
      raw[p] = (seed >>> 24) & 0xff;
      raw[p + 1] = ((x * 3 + y) & 0xff);
      raw[p + 2] = (seed >>> 16) & 0xff;
      raw[p + 3] = 255;
    }
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

test("bundle media supports ETag/304, versioned immutable caching, and cached top-cropped thumbnails", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-media-cache-"));
  const thumbCacheDir = path.join(tmp, "thumbs");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const projectsDir = path.join(tmp, "projects");
  createProject({ id: "demo", name: "Demo" }, projectsDir);
  const bundleDir = path.join(projectsDir, "demo", "bundles", "b1");
  fs.mkdirSync(path.join(bundleDir, "depois"), { recursive: true });
  const tallPng = makeNoisyTallPng(400, 1200);
  assert.ok(tallPng.length > 32 * 1024, "fixture PNG must exceed thumbnail threshold");
  fs.writeFileSync(path.join(bundleDir, "depois", "tall.png"), tallPng);
  fs.writeFileSync(path.join(bundleDir, "depois", "preview.html"), "<!doctype html><p>hi</p>");
  fs.writeFileSync(
    path.join(bundleDir, "review-bundle.json"),
    JSON.stringify({ items: [{ id: "tall", title: "Tall", afterImage: "depois/tall.png", previewHtml: "depois/preview.html" }] })
  );

  const { server } = createStudioServer({ projectsDir, thumbCacheDir, config: { disableUpdates: true } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // 1. Unversioned full PNG returns ETag + Last-Modified + private, no-cache and validates 304
  const fullUrl = `${origin}/media/demo/bundles/b1/depois/tall.png`;
  const r1 = await fetch(fullUrl);
  assert.equal(r1.status, 200);
  const etag = r1.headers.get("etag");
  assert.ok(etag && etag.startsWith('W/"'));
  assert.equal(r1.headers.get("cache-control"), "private, no-cache");
  assert.equal((await r1.arrayBuffer()).byteLength, tallPng.length);

  const r304 = await fetch(fullUrl, { headers: { "If-None-Match": etag } });
  assert.equal(r304.status, 304);
  assert.equal((await r304.arrayBuffer()).byteLength, 0);

  // 2. Versioned raster PNG gets immutable cache; HTML previews NEVER become immutable or thumbnailed
  const rVer = await fetch(`${fullUrl}?v=e3bbcde622ff4450`);
  assert.equal(rVer.status, 200);
  assert.equal(rVer.headers.get("cache-control"), "private, max-age=31536000, immutable");

  const rHtml = await fetch(`${origin}/media/demo/bundles/b1/depois/preview.html?v=e3bbcde622ff4450&thumb=160`);
  assert.equal(rHtml.status, 200);
  assert.equal(rHtml.headers.get("cache-control"), "private, no-cache");
  assert.match(rHtml.headers.get("content-security-policy") || "", /sandbox allow-scripts allow-forms/);

  // 3. ?thumb=160 returns a small cached JPEG (and serves 304 on ETag match)
  const rThumb = await fetch(`${fullUrl}?v=e3bbcde622ff4450&thumb=160`);
  assert.equal(rThumb.status, 200);
  assert.equal(rThumb.headers.get("content-type"), "image/jpeg");
  assert.equal(rThumb.headers.get("cache-control"), "private, max-age=31536000, immutable");
  const thumbBuf = Buffer.from(await rThumb.arrayBuffer());
  assert.equal(thumbBuf[0], 0xff);
  assert.equal(thumbBuf[1], 0xd8);
  assert.ok(thumbBuf.length < tallPng.length / 5, `expected compact thumbnail (<20% of ${tallPng.length}), got ${thumbBuf.length}`);
  assert.equal(fs.readdirSync(thumbCacheDir).filter((f) => f.endsWith(".jpg")).length, 1);

  const rThumb304 = await fetch(`${fullUrl}?v=e3bbcde622ff4450&thumb=160`, {
    headers: { "If-None-Match": rThumb.headers.get("etag") },
  });
  assert.equal(rThumb304.status, 304);

  // 4. Graceful fallback to original PNG when ffmpeg binary is unavailable
  const { server: noFfmpegServer } = createStudioServer({
    projectsDir,
    thumbCacheDir: path.join(tmp, "thumbs-missing"),
    ffmpegPath: "/nonexistent/ffmpeg-binary-check",
    config: { disableUpdates: true },
  });
  await new Promise((resolve) => noFfmpegServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { noFfmpegServer.close(resolve); noFfmpegServer.closeAllConnections(); }));
  const fallbackOrigin = `http://127.0.0.1:${noFfmpegServer.address().port}`;
  const rFallback = await fetch(`${fallbackOrigin}/media/demo/bundles/b1/depois/tall.png?thumb=160`);
  assert.equal(rFallback.status, 200);
  assert.equal(rFallback.headers.get("content-type"), "image/png");
  assert.equal((await rFallback.arrayBuffer()).byteLength, tallPng.length);
});
