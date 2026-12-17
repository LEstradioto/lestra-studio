/**
 * Client-side pink pixel diff, used when a comparison has no precomputed mask (round vs round, Design
 * bundles, band-aligned views) or when the reviewer raises the tolerance. Zero dependencies.
 */

export const DIFF_MAX_PIXELS = 1_500_000;
const CACHE_SIZE = 6;
// #ff2e93 as one native-endian RGBA word, the same pink the visual engine writes.
const PINK = new Uint32Array(new Uint8Array([255, 46, 147, 255]).buffer)[0];

/** Scale down to at most maxPixels, preserving aspect ratio. */
export function fitDiffSize(width, height, maxPixels = DIFF_MAX_PIXELS) {
  const scale = Math.min(1, Math.sqrt(maxPixels / Math.max(1, width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale };
}

function channelDelta(a, b) {
  return Math.max(
    Math.abs((a & 255) - (b & 255)),
    Math.abs((a >>> 8 & 255) - (b >>> 8 & 255)),
    Math.abs((a >>> 16 & 255) - (b >>> 16 & 255)),
    Math.abs((a >>> 24) - (b >>> 24))
  );
}

/**
 * Compare two RGBA buffers of the same size. A pixel turns pink when any channel moves by more than
 * `tolerance` (0..255). `antiAlias` also drops lone pixels, which is how font smoothing noise shows up.
 */
export function computePinkDiff(ref, cand, width, height, { tolerance = 0, antiAlias = false } = {}) {
  const count = width * height;
  const a = new Uint32Array(ref.buffer, ref.byteOffset, count);
  const b = new Uint32Array(cand.buffer, cand.byteOffset, count);
  const out = new Uint32Array(count);
  let changed = 0;
  for (let i = 0; i < count; i++) {
    if (a[i] !== b[i] && channelDelta(a[i], b[i]) > tolerance) {
      out[i] = PINK;
      changed += 1;
    }
  }
  if (antiAlias && changed) {
    const lone = [];
    for (let i = 0; i < count; i++) {
      if (!out[i]) continue;
      const x = i % width;
      const left = x > 0 ? 1 : 0;
      const right = x < width - 1 ? 1 : 0;
      let touches = (left && out[i - 1]) || (right && out[i + 1]);
      for (const row of [i - width, i + width]) {
        if (touches || row < 0 || row >= count) continue;
        touches = out[row] || (left && out[row - 1]) || (right && out[row + 1]);
      }
      if (!touches) lone.push(i);
    }
    for (const i of lone) out[i] = 0;
    changed -= lone.length;
  }
  return { data: new Uint8ClampedArray(out.buffer), changed };
}

const isReady = (img) => Boolean(img?.complete && img.naturalWidth > 0);

function readPixels(img, size, bands, side) {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const c2d = canvas.getContext("2d", { willReadFrequently: true });
  c2d.imageSmoothingQuality = "high";
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const s = size.scale;
  if (!bands) {
    c2d.drawImage(img, 0, 0, w * s, h * s);
  } else {
    const unit = h / (side === "ref" ? bands.heightA : bands.heightB);
    for (const band of bands.bands) {
      const y = (side === "ref" ? band.yA : band.yB) * unit;
      const bandH = (side === "ref" ? band.hA : band.hB) * unit;
      if (bandH > 0) c2d.drawImage(img, 0, y, w, bandH, 0, band.virtual.y * s, w * s, bandH * s);
    }
  }
  return c2d.getImageData(0, 0, size.width, size.height).data;
}

/**
 * Renders diffs of loaded <img> pairs into canvases. Keeps the last results and the decoded pixels of
 * the current pair, so toggling the lens is free and dragging the tolerance only re-runs the comparison.
 */
export function createDiffRenderer({ maxPixels = DIFF_MAX_PIXELS, cacheSize = CACHE_SIZE } = {}) {
  const cache = new Map();
  let pair = null;

  /** Returns { key, canvas, changed }, or null while an image is loading or its pixels are unreadable. */
  function render({ imgRef, imgCand, tolerance = 0, bands = null, bandKey = "" }) {
    if (!isReady(imgRef) || !isReady(imgCand)) return null;
    const pairKey = [imgRef.currentSrc, imgCand.currentSrc, bandKey].join("\n");
    const key = `${pairKey}\n${tolerance}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    try {
      if (pair?.key !== pairKey) {
        const size = fitDiffSize(imgCand.naturalWidth, bands?.virtualCanvasHeight || imgCand.naturalHeight, maxPixels);
        pair = { key: pairKey, size, ref: readPixels(imgRef, size, bands, "ref"), cand: readPixels(imgCand, size, bands, "cand") };
      }
      const { width, height } = pair.size;
      const { data, changed } = computePinkDiff(pair.ref, pair.cand, width, height, { tolerance, antiAlias: tolerance > 0 });
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").putImageData(new ImageData(data, width, height), 0, 0);
      const result = { key, canvas, changed };
      cache.set(key, result);
      if (cache.size > cacheSize) cache.delete(cache.keys().next().value);
      return result;
    } catch {
      // Cross-origin embeds taint the canvas; the images still compare in every other lens.
      pair = null;
      return null;
    }
  }

  return { render };
}
