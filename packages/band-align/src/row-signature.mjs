/**
 * Multi-zone horizontal luma + chroma + alpha + edge row signatures.
 * Pure typed arrays, zero allocations inside hot loops.
 */

const INV_255 = 1 / 255;
const LUMA_R = 0.2126 * INV_255;
const LUMA_G = 0.7152 * INV_255;
const LUMA_B = 0.0722 * INV_255;

/**
 * Build compact per-row signatures from a raw RGBA buffer.
 *
 * Feature layout per row (`stride = zones + 6`):
 *   [0 .. zones - 1]  alpha-weighted Rec.709 mean luma per horizontal zone (0..1)
 *   [zones + 0]       overall mean luma (0..1)
 *   [zones + 1]       horizontal edge energy gx (0..1)
 *   [zones + 2]       mean alpha (0..1)
 *   [zones + 3]       mean R (0..1)
 *   [zones + 4]       mean G (0..1)
 *   [zones + 5]       mean B (0..1)
 *
 * @param {Uint8Array | Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @param {number} [zones=16]
 */
export function buildEnhancedRowSignatures(rgba, width, height, zones = 16) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0) {
    throw new RangeError(`Invalid image dimensions: ${width}x${height}`);
  }
  const w = width;
  const h = height;
  const requiredBytes = w * h * 4;
  if (requiredBytes > 0) {
    if (!ArrayBuffer.isView(rgba) || rgba.byteLength < requiredBytes) {
      throw new RangeError(
        `RGBA buffer must be a typed array view with at least ${requiredBytes} bytes for ${w}x${h} (got ${ArrayBuffer.isView(rgba) ? rgba.byteLength : typeof rgba})`
      );
    }
  }
  const zCount = Math.max(1, zones | 0);
  const stride = zCount + 6;

  const features = new Float32Array(h * stride);
  const hashes = new Uint32Array(h);
  const isSeparator = new Uint8Array(h);

  if (w === 0 || h === 0) {
    return { width: w, height: h, zones: zCount, stride, features, hashes, isSeparator };
  }

  // Relative horizontal sampling: works identically across @1x vs @2x widths.
  const samplesPerZone = 4;
  const totalSamples = zCount * samplesPerZone;
  const sampleOffsets = new Int32Array(totalSamples);
  for (let s = 0; s < totalSamples; s++) {
    let x = (((s + 0.5) * w) / totalSamples) | 0;
    if (x >= w) x = w - 1;
    sampleOffsets[s] = x * 4;
  }

  const rowBytes = w * 4;
  const invSamplesPerZone = 1 / samplesPerZone;
  const invTotalSamples = 1 / totalSamples;
  const invEdges = totalSamples > 1 ? 1 / (totalSamples - 1) : 1;

  let prevMeanLuma = 0;
  let prevMeanR = 0;
  let prevMeanG = 0;
  let prevMeanB = 0;

  for (let y = 0; y < h; y++) {
    const rowBase = y * rowBytes;
    const featBase = y * stride;

    let sumLuma = 0;
    let sumAlpha = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumEdge = 0;
    let prevSampleLuma = 0;
    let sIdx = 0;

    // FNV-1a 32-bit perceptual hash
    let hash = 0x811c9dc5;

    for (let z = 0; z < zCount; z++) {
      let zLuma = 0;
      for (let k = 0; k < samplesPerZone; k++) {
        const p = rowBase + sampleOffsets[sIdx];
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];
        const a = rgba[p + 3];
        const af = a * INV_255;
        const luma = (r * LUMA_R + g * LUMA_G + b * LUMA_B) * af;

        zLuma += luma;
        sumLuma += luma;
        sumAlpha += af;
        sumR += r * INV_255 * af;
        sumG += g * INV_255 * af;
        sumB += b * INV_255 * af;

        if (sIdx > 0) {
          const diff = luma - prevSampleLuma;
          sumEdge += diff < 0 ? -diff : diff;
        }
        prevSampleLuma = luma;
        sIdx++;
      }

      const zoneMean = zLuma * invSamplesPerZone;
      features[featBase + z] = zoneMean;

      const qz = (zoneMean * 31 + 0.5) | 0;
      hash ^= qz;
      hash = Math.imul(hash, 0x01000193);
    }

    const meanLuma = sumLuma * invTotalSamples;
    const edgeEnergy = totalSamples > 1 ? sumEdge * invEdges : 0;
    const meanAlpha = sumAlpha * invTotalSamples;
    const meanR = sumR * invTotalSamples;
    const meanG = sumG * invTotalSamples;
    const meanB = sumB * invTotalSamples;

    features[featBase + zCount] = meanLuma;
    features[featBase + zCount + 1] = edgeEnergy;
    features[featBase + zCount + 2] = meanAlpha;
    features[featBase + zCount + 3] = meanR;
    features[featBase + zCount + 4] = meanG;
    features[featBase + zCount + 5] = meanB;

    hash ^= ((meanR * 31 + 0.5) | 0);
    hash = Math.imul(hash, 0x01000193);
    hash ^= ((meanG * 31 + 0.5) | 0);
    hash = Math.imul(hash, 0x01000193);
    hash ^= ((meanB * 31 + 0.5) | 0);
    hash = Math.imul(hash, 0x01000193);
    hash ^= ((edgeEnergy * 31 + 0.5) | 0);
    hash = Math.imul(hash, 0x01000193);
    hash ^= ((meanAlpha * 15 + 0.5) | 0);
    hash = Math.imul(hash, 0x01000193);
    hashes[y] = hash >>> 0;

    if (edgeEnergy < 0.008) {
      if (y === 0) {
        isSeparator[y] = 1;
      } else {
        const dl = meanLuma - prevMeanLuma;
        const dr = meanR - prevMeanR;
        const dg = meanG - prevMeanG;
        const db = meanB - prevMeanB;
        if (
          (dl < 0 ? -dl : dl) < 0.004 &&
          (dr < 0 ? -dr : dr) < 0.004 &&
          (dg < 0 ? -dg : dg) < 0.004 &&
          (db < 0 ? -db : db) < 0.004
        ) {
          isSeparator[y] = 1;
        }
      }
    }

    prevMeanLuma = meanLuma;
    prevMeanR = meanR;
    prevMeanG = meanG;
    prevMeanB = meanB;
  }

  return { width: w, height: h, zones: zCount, stride, features, hashes, isSeparator };
}

/**
 * Perceptual distance between row yA of sigA and row yB of sigB (0..1).
 * Zero allocations.
 */
export function rowDistance(sigA, yA, sigB, yB) {
  const zCount = sigA.zones;
  const fA = sigA.features;
  const fB = sigB.features;
  const offA = yA * sigA.stride;
  const offB = yB * sigB.stride;

  let zoneSum = 0;
  let maxZoneDiff = 0;
  for (let z = 0; z < zCount; z++) {
    const d = fA[offA + z] - fB[offB + z];
    const ad = d < 0 ? -d : d;
    zoneSum += ad;
    if (ad > maxZoneDiff) maxZoneDiff = ad;
  }
  const zoneDiff = zoneSum / zCount;

  const dl = fA[offA + zCount] - fB[offB + zCount];
  const de = fA[offA + zCount + 1] - fB[offB + zCount + 1];
  const da = fA[offA + zCount + 2] - fB[offB + zCount + 2];
  const dr = fA[offA + zCount + 3] - fB[offB + zCount + 3];
  const dg = fA[offA + zCount + 4] - fB[offB + zCount + 4];
  const db = fA[offA + zCount + 5] - fB[offB + zCount + 5];

  const lumaDiff = dl < 0 ? -dl : dl;
  const edgeDiff = de < 0 ? -de : de;
  const alphaDiff = da < 0 ? -da : da;
  const chromaDiff = ((dr < 0 ? -dr : dr) + (dg < 0 ? -dg : dg) + (db < 0 ? -db : db)) / 3;

  const weighted = 0.45 * zoneDiff + 0.15 * chromaDiff + 0.15 * lumaDiff + 0.15 * edgeDiff + 0.10 * alphaDiff;
  const localized = 0.6 * maxZoneDiff;
  return weighted > localized ? weighted : localized;
}

/**
 * Detect trailing uniform rows at the bottom of an image signature without mutating pixels.
 */
export function detectUniformBottom(sig, { tolerance = 0.004 } = {}) {
  const h = sig.height;
  if (h <= 1) return 0;
  const last = h - 1;
  if (sig.features[last * sig.stride + sig.zones + 1] >= 0.008) return 0;

  let run = 1;
  for (let y = h - 2; y >= 0; y--) {
    if (sig.features[y * sig.stride + sig.zones + 1] >= 0.008) break;
    if (rowDistance(sig, y, sig, last) > tolerance) break;
    run++;
  }
  return run;
}
