import { buildEnhancedRowSignatures, detectUniformBottom, rowDistance } from "./row-signature.mjs";

const DEFAULT_ZONES = 16;
const DEFAULT_LOCK_THRESHOLD = 0.012;
const DEFAULT_MATCH_THRESHOLD = 0.015;
const DEFAULT_MIN_BAND_HEIGHT = 16;
const SPIKE_MAX_PX = 2;
const SPIKE_LOOKAHEAD_PX = 8;
const WINDOW_ROWS = 4;
const MAX_HASH_FREQ = 16;
const MAX_SEED_PAIRS_PER_HASH = 64;
const MAX_CHAIN_RUNS = 256;

function mixWindowHash(hashes, y) {
  let h = 0x811c9dc5;
  h ^= hashes[y];
  h = Math.imul(h, 0x01000193);
  h ^= hashes[y + 1];
  h = Math.imul(h, 0x01000193);
  h ^= hashes[y + 2];
  h = Math.imul(h, 0x01000193);
  h ^= hashes[y + 3];
  h = Math.imul(h, 0x01000193);
  return h >>> 0;
}

function topDownPrefixLock(sigA, sigB, hA, hB, threshold) {
  const limit = Math.min(hA, hB);
  let y = 0;
  while (y < limit) {
    if (rowDistance(sigA, y, sigB, y) <= threshold) {
      y++;
      continue;
    }
    // Tolerate isolated 1..2px anti-aliasing spike if the next 8px match cleanly
    let recovered = false;
    for (let skip = 1; skip <= SPIKE_MAX_PX; skip++) {
      if (y + skip + SPIKE_LOOKAHEAD_PX > limit) break;
      let sum = 0;
      let ok = true;
      for (let k = 0; k < SPIKE_LOOKAHEAD_PX; k++) {
        const d = rowDistance(sigA, y + skip + k, sigB, y + skip + k);
        if (d > threshold) {
          ok = false;
          break;
        }
        sum += d;
      }
      if (ok && sum / SPIKE_LOOKAHEAD_PX <= 0.008) {
        y += skip + SPIKE_LOOKAHEAD_PX;
        recovered = true;
        break;
      }
    }
    if (!recovered) break;
  }
  return y;
}

function bottomUpSuffixLock(sigA, sigB, hA, hB, topCut, threshold) {
  const limit = Math.min(hA - topCut, hB - topCut);
  let k = 0;
  while (k < limit) {
    const yA = hA - 1 - k;
    const yB = hB - 1 - k;
    if (rowDistance(sigA, yA, sigB, yB) <= threshold) {
      k++;
      continue;
    }
    let recovered = false;
    for (let skip = 1; skip <= SPIKE_MAX_PX; skip++) {
      if (k + skip + SPIKE_LOOKAHEAD_PX > limit) break;
      let sum = 0;
      let ok = true;
      for (let j = 0; j < SPIKE_LOOKAHEAD_PX; j++) {
        const d = rowDistance(sigA, hA - 1 - (k + skip + j), sigB, hB - 1 - (k + skip + j));
        if (d > threshold) {
          ok = false;
          break;
        }
        sum += d;
      }
      if (ok && sum / SPIKE_LOOKAHEAD_PX <= 0.008) {
        k += skip + SPIKE_LOOKAHEAD_PX;
        recovered = true;
        break;
      }
    }
    if (!recovered) break;
  }
  return k;
}

/**
 * Check if a matched run contains real structural content (horizontal edges or vertical transitions)
 * rather than being a purely flat uniform color strip (e.g. accidental whitespace match between
 * unrelated pages).
 */
function hasStructuralContent(sigA, startA, endA) {
  const len = endA - startA;
  if (len <= 0) return false;
  const f = sigA.features;
  const stride = sigA.stride;
  const z = sigA.zones;
  let nonSep = 0;
  let edgeRows = 0;
  let maxVertDelta = 0;

  const firstBase = startA * stride;
  const refLuma = f[firstBase + z];
  const refR = f[firstBase + z + 3];
  const refG = f[firstBase + z + 4];
  const refB = f[firstBase + z + 5];

  for (let y = startA; y < endA; y++) {
    const base = y * stride;
    if (sigA.isSeparator[y] === 0) nonSep++;
    if (f[base + z + 1] >= 0.012) edgeRows++;
    const dl = Math.abs(f[base + z] - refLuma);
    const dr = Math.abs(f[base + z + 3] - refR);
    const dg = Math.abs(f[base + z + 4] - refG);
    const db = Math.abs(f[base + z + 5] - refB);
    const delta = dl + dr + dg + db;
    if (delta > maxVertDelta) maxVertDelta = delta;
    if (edgeRows >= 2 || (nonSep >= 2 && maxVertDelta >= 0.04)) return true;
  }
  return maxVertDelta >= 0.04;
}

function extendSeed(sigA, sigB, yA, yB, a0, a1, b0, b1, threshold) {
  if (rowDistance(sigA, yA, sigB, yB) > threshold) return null;

  let startA = yA;
  let startB = yB;
  while (startA > a0 && startB > b0) {
    if (rowDistance(sigA, startA - 1, sigB, startB - 1) <= threshold) {
      startA--;
      startB--;
      continue;
    }
    let recovered = false;
    for (let skip = 1; skip <= SPIKE_MAX_PX; skip++) {
      if (startA - skip - 6 < a0 || startB - skip - 6 < b0) break;
      let ok = true;
      for (let j = 1; j <= 6; j++) {
        if (rowDistance(sigA, startA - skip - j, sigB, startB - skip - j) > threshold) {
          ok = false;
          break;
        }
      }
      if (ok) {
        startA -= skip + 6;
        startB -= skip + 6;
        recovered = true;
        break;
      }
    }
    if (!recovered) break;
  }

  let endA = yA + 1;
  let endB = yB + 1;
  while (endA < a1 && endB < b1) {
    if (rowDistance(sigA, endA, sigB, endB) <= threshold) {
      endA++;
      endB++;
      continue;
    }
    let recovered = false;
    for (let skip = 1; skip <= SPIKE_MAX_PX; skip++) {
      if (endA + skip + 6 > a1 || endB + skip + 6 > b1) break;
      let ok = true;
      for (let j = 0; j < 6; j++) {
        if (rowDistance(sigA, endA + skip + j, sigB, endB + skip + j) > threshold) {
          ok = false;
          break;
        }
      }
      if (ok) {
        endA += skip + 6;
        endB += skip + 6;
        recovered = true;
        break;
      }
    }
    if (!recovered) break;
  }

  const len = endA - startA;
  const sampleStep = Math.max(1, (len / 32) | 0);
  let distSum = 0;
  let distCount = 0;
  for (let i = 0; i < len; i += sampleStep) {
    distSum += rowDistance(sigA, startA + i, sigB, startB + i);
    distCount++;
  }
  const avgDist = distCount > 0 ? distSum / distCount : 0;

  return {
    startA,
    endA,
    startB,
    endB,
    dy: startB - startA,
    len,
    avgDist,
  };
}

/**
 * Coarse strip fallback when quantized hash seeding misses (e.g. slight lossy re-compression).
 * Averages `stripH` rows into coarse strips and feeds matching pairs into 1px `extendSeed`.
 */
function findCoarseFallbackRuns(sigA, sigB, a0, a1, b0, b1, matchThreshold, minRunHeight, diagLastEndA, runs) {
  const nA = a1 - a0;
  const nB = b1 - b0;
  const stripH = 16;
  if (nA < stripH * 4 || nB < stripH * 4) return;

  const countA = (nA / stripH) | 0;
  const countB = (nB / stripH) | 0;
  if (countA * countB > 160_000) return;

  const stride = sigA.stride;
  const z = sigA.zones;
  const coarseA = new Float32Array(countA * stride);
  const coarseB = new Float32Array(countB * stride);
  const invStrip = 1 / stripH;

  for (let i = 0; i < countA; i++) {
    const outBase = i * stride;
    const yStart = a0 + i * stripH;
    for (let r = 0; r < stripH; r++) {
      const inBase = (yStart + r) * stride;
      for (let c = 0; c < stride; c++) coarseA[outBase + c] += sigA.features[inBase + c];
    }
    for (let c = 0; c < stride; c++) coarseA[outBase + c] *= invStrip;
  }
  for (let j = 0; j < countB; j++) {
    const outBase = j * stride;
    const yStart = b0 + j * stripH;
    for (let r = 0; r < stripH; r++) {
      const inBase = (yStart + r) * stride;
      for (let c = 0; c < stride; c++) coarseB[outBase + c] += sigB.features[inBase + c];
    }
    for (let c = 0; c < stride; c++) coarseB[outBase + c] *= invStrip;
  }

  for (let i = 0; i < countA; i++) {
    const offA = i * stride;
    const lumaA = coarseA[offA + z];
    const edgeA = coarseA[offA + z + 1];
    if (edgeA < 0.01) continue;
    const yA = a0 + i * stripH + (stripH >> 1);

    for (let j = 0; j < countB; j++) {
      const offB = j * stride;
      const dl = lumaA - coarseB[offB + z];
      if ((dl < 0 ? -dl : dl) > 0.06) continue;
      const de = edgeA - coarseB[offB + z + 1];
      if ((de < 0 ? -de : de) > 0.06) continue;

      let zoneSum = 0;
      for (let k = 0; k < z; k++) {
        const d = coarseA[offA + k] - coarseB[offB + k];
        zoneSum += d < 0 ? -d : d;
      }
      if (zoneSum / z > 0.035) continue;

      // Refine exact offset within ±stripH/2
      const yBBase = b0 + j * stripH + (stripH >> 1);
      let bestYB = -1;
      let bestDist = matchThreshold;
      for (let off = -(stripH >> 1); off <= (stripH >> 1); off++) {
        const candB = yBBase + off;
        if (candB < b0 || candB >= b1) continue;
        const d = rowDistance(sigA, yA, sigB, candB);
        if (d <= bestDist) {
          bestDist = d;
          bestYB = candB;
        }
      }
      if (bestYB < 0) continue;

      const dy = bestYB - yA;
      const prevEnd = diagLastEndA.get(dy);
      if (prevEnd !== undefined && yA < prevEnd) continue;

      const run = extendSeed(sigA, sigB, yA, bestYB, a0, a1, b0, b1, matchThreshold);
      if (!run) continue;
      diagLastEndA.set(dy, run.endA);
      if (run.len >= minRunHeight && run.avgDist <= matchThreshold && hasStructuralContent(sigA, run.startA, run.endA)) {
        runs.push(run);
      }
    }
  }
}

/**
 * Find optimal monotonic non-overlapping chain of matched runs inside [a0, a1) x [b0, b1).
 */
function alignInnerRegion(sigA, sigB, a0, a1, b0, b1, { matchThreshold, minRunHeight }) {
  const nA = a1 - a0;
  const nB = b1 - b0;
  if (nA < minRunHeight || nB < minRunHeight || nA < WINDOW_ROWS || nB < WINDOW_ROWS) {
    return [];
  }

  // Step 3a: Build 4-row rolling window hash index for A and B (zero array allocs for unique hashes)
  const indexB = new Map();
  const limitB = b1 - WINDOW_ROWS;
  for (let y = b0; y <= limitB; y++) {
    const h = mixWindowHash(sigB.hashes, y);
    const prev = indexB.get(h);
    if (prev === undefined) {
      indexB.set(h, y);
    } else if (prev === -1) {
      // Already overflowed MAX_HASH_FREQ
      continue;
    } else if (typeof prev === "number") {
      indexB.set(h, [prev, y]);
    } else if (prev.length < MAX_HASH_FREQ) {
      prev.push(y);
    } else {
      indexB.set(h, -1);
    }
  }

  const countA = new Map();
  const limitA = a1 - WINDOW_ROWS;
  const winHashesA = new Uint32Array(limitA - a0 + 1);
  for (let y = a0; y <= limitA; y++) {
    const h = mixWindowHash(sigA.hashes, y);
    winHashesA[y - a0] = h;
    const entryB = indexB.get(h);
    if (entryB !== undefined && entryB !== -1) {
      countA.set(h, (countA.get(h) || 0) + 1);
    }
  }

  // Step 3b: Seed-and-extend maximal matched runs (middle-out friendly via full diagonal coverage)
  const diagLastEndA = new Map();
  const runs = [];

  for (let yA = a0; yA <= limitA; yA++) {
    const h = winHashesA[yA - a0];
    const freqA = countA.get(h);
    if (!freqA || freqA > MAX_HASH_FREQ) continue;
    const entryB = indexB.get(h);
    if (entryB === undefined || entryB === -1) continue;

    if (typeof entryB === "number") {
      const yB = entryB;
      const dy = yB - yA;
      const prevEnd = diagLastEndA.get(dy);
      if (prevEnd !== undefined && yA < prevEnd) continue;

      const run = extendSeed(sigA, sigB, yA, yB, a0, a1, b0, b1, matchThreshold);
      if (!run) continue;
      diagLastEndA.set(dy, run.endA);
      if (run.len >= minRunHeight && run.avgDist <= matchThreshold && hasStructuralContent(sigA, run.startA, run.endA)) {
        runs.push(run);
      }
    } else {
      if (freqA * entryB.length > MAX_SEED_PAIRS_PER_HASH) continue;
      for (let j = 0; j < entryB.length; j++) {
        const yB = entryB[j];
        const dy = yB - yA;
        const prevEnd = diagLastEndA.get(dy);
        if (prevEnd !== undefined && yA < prevEnd) continue;

        const run = extendSeed(sigA, sigB, yA, yB, a0, a1, b0, b1, matchThreshold);
        if (!run) continue;
        diagLastEndA.set(dy, run.endA);
        if (run.len >= minRunHeight && run.avgDist <= matchThreshold && hasStructuralContent(sigA, run.startA, run.endA)) {
          runs.push(run);
        }
      }
    }
  }

  // Step 3c: Coarse fallback if hash seeding found nothing in a large inner region
  if (runs.length === 0) {
    findCoarseFallbackRuns(sigA, sigB, a0, a1, b0, b1, matchThreshold, minRunHeight, diagLastEndA, runs);
  }

  if (runs.length === 0) return [];

  // Deduplicate and bound candidate count for O(M^2) weighted monotonic chain DP
  let candidates = runs;
  if (candidates.length > MAX_CHAIN_RUNS) {
    candidates.sort((x, y) => y.len - x.len);
    candidates = candidates.slice(0, MAX_CHAIN_RUNS);
  }
  candidates.sort((x, y) => x.startA - y.startA || x.startB - y.startB);

  const m = candidates.length;
  const dp = new Float64Array(m);
  const parent = new Int32Array(m);
  parent.fill(-1);

  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < m; i++) {
    const curr = candidates[i];
    const baseWeight = curr.len * (1 - curr.avgDist * 2);
    dp[i] = baseWeight;

    for (let p = 0; p < i; p++) {
      const prev = candidates[p];
      if (curr.endA <= prev.endA || curr.endB <= prev.endB) continue;

      // Allow minor overlap in shared separator margins, crediting only the non-overlapping gain
      const effStartA = curr.startA < prev.endA ? prev.endA : curr.startA;
      const effStartB = curr.startB < prev.endB ? prev.endB : curr.startB;
      const shiftA = effStartA - curr.startA;
      const shiftB = effStartB - curr.startB;
      const clip = shiftA > shiftB ? shiftA : shiftB;
      const effLen = curr.len - clip;
      if (effLen < minRunHeight) continue;

      // Tiny preference for diagonal continuity
      const jumpPenalty = curr.dy === prev.dy ? 0 : 0.5;
      const candScore = dp[p] + effLen * (1 - curr.avgDist * 2) - jumpPenalty;
      if (candScore > dp[i]) {
        dp[i] = candScore;
        parent[i] = p;
      }
    }

    if (dp[i] > bestScore) {
      bestScore = dp[i];
      bestIdx = i;
    }
  }

  // Reconstruct chain in forward order and resolve any shared-margin overlaps cleanly
  const chain = [];
  for (let idx = bestIdx; idx !== -1; idx = parent[idx]) {
    chain.push({ ...candidates[idx] });
  }
  chain.reverse();

  const resolved = [];
  for (const r of chain) {
    if (resolved.length > 0) {
      const prev = resolved[resolved.length - 1];
      const ovA = prev.endA - r.startA;
      const ovB = prev.endB - r.startB;
      const ov = ovA > ovB ? ovA : ovB;
      if (ov > 0) {
        r.startA += ov;
        r.startB += ov;
        r.len = r.endA - r.startA;
      }
    }
    if (r.len >= minRunHeight) {
      resolved.push(r);
    }
  }

  return resolved;
}

function meanRangeScore(sigA, yA, hA, sigB, yB, hB) {
  const n = Math.min(hA, hB);
  if (n <= 0) return 0;
  const step = Math.max(1, (n / 32) | 0);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i += step) {
    sum += rowDistance(sigA, yA + i, sigB, yB + i);
    cnt++;
  }
  const avg = cnt > 0 ? sum / cnt : 1;
  return Math.max(0, Math.min(1, 1 - avg));
}

function formatDeltaLabel(deltaY) {
  return deltaY > 0 ? `+${deltaY}px` : `${deltaY}px`;
}

/**
 * Bidirectional band alignment ("Cut the Image") on two raw RGBA image buffers.
 *
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray }} imgA
 * @param {{ width: number, height: number, data: Uint8Array | Uint8ClampedArray }} imgB
 * @param {object} [opts]
 */
function assertValidRgbaImage(img, label) {
  const w = img?.width;
  const h = img?.height;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0) {
    throw new RangeError(`Invalid ${label} dimensions: ${w}x${h}`);
  }
  const required = w * h * 4;
  if (required > 0) {
    if (!ArrayBuffer.isView(img?.data) || img.data.byteLength < required) {
      throw new RangeError(
        `${label} RGBA data must be a typed array view with at least ${required} bytes for ${w}x${h}`
      );
    }
  }
  return { w, h };
}

export function alignBands(imgA, imgB, opts = {}) {
  const { w: widthA, h: heightA } = assertValidRgbaImage(imgA, "Image A");
  const { w: widthB, h: heightB } = assertValidRgbaImage(imgB, "Image B");
  const totalDeltaY = heightB - heightA;

  if (heightA === 0 && heightB === 0) {
    return {
      version: 1,
      heightA: 0,
      heightB: 0,
      totalDeltaY: 0,
      matchedRatio: 1,
      bands: [],
      markers: [],
    };
  }
  if (heightA === 0) {
    return {
      version: 1,
      heightA: 0,
      heightB,
      totalDeltaY: heightB,
      matchedRatio: 0,
      bands: [{ type: "inserted", yA: 0, hA: 0, yB: 0, hB: heightB, dy: 0, score: 0 }],
      markers: [{ yA: 0, yB: 0, deltaY: heightB, label: formatDeltaLabel(heightB) }],
    };
  }
  if (heightB === 0) {
    return {
      version: 1,
      heightA,
      heightB: 0,
      totalDeltaY: -heightA,
      matchedRatio: 0,
      bands: [{ type: "deleted", yA: 0, hA: heightA, yB: 0, hB: 0, dy: 0, score: 0 }],
      markers: [{ yA: 0, yB: 0, deltaY: -heightA, label: formatDeltaLabel(-heightA) }],
    };
  }

  const zones = opts.zones ?? DEFAULT_ZONES;
  const lockThreshold = opts.lockThreshold ?? DEFAULT_LOCK_THRESHOLD;
  const matchThreshold = opts.matchThreshold ?? DEFAULT_MATCH_THRESHOLD;
  const minRunHeight = Math.min(opts.minBandHeight ?? DEFAULT_MIN_BAND_HEIGHT, Math.max(4, Math.min(heightA, heightB)));
  const enableTrimBottom = opts.trimUniformBottom !== false;

  // Step 1: Enhanced row signatures
  const sigA = buildEnhancedRowSignatures(imgA.data, widthA, heightA, zones);
  const sigB = buildEnhancedRowSignatures(imgB.data, widthB, heightB, zones);

  // Step 0b: Non-destructive trailing uniform bottom detection (only when bottoms don't already match)
  let effHA = heightA;
  let effHB = heightB;
  if (enableTrimBottom && rowDistance(sigA, heightA - 1, sigB, heightB - 1) > lockThreshold) {
    const trailA = detectUniformBottom(sigA);
    const trailB = detectUniformBottom(sigB);
    if (trailB >= 16 && trailB > trailA) {
      const candHB = heightB - (trailB - trailA);
      if (candHB > 0 && rowDistance(sigA, heightA - 1, sigB, candHB - 1) <= lockThreshold) {
        effHB = candHB;
      }
    } else if (trailA >= 16 && trailA > trailB) {
      const candHA = heightA - (trailA - trailB);
      if (candHA > 0 && rowDistance(sigA, candHA - 1, sigB, heightB - 1) <= lockThreshold) {
        effHA = candHA;
      }
    }
  }

  // Step 2: Top-Down Prefix Lock + Bottom-Up Suffix Lock
  let topCut = topDownPrefixLock(sigA, sigB, effHA, effHB, lockThreshold);

  // Fast path: 100% identical images
  if (topCut === effHA && topCut === effHB && effHA === heightA && effHB === heightB) {
    const score = meanRangeScore(sigA, 0, heightA, sigB, 0, heightB);
    return {
      version: 1,
      heightA,
      heightB,
      totalDeltaY: 0,
      matchedRatio: 1,
      bands: [{ type: "matched", yA: 0, hA: heightA, yB: 0, hB: heightB, dy: 0, score }],
      markers: [],
    };
  }

  let botCut = bottomUpSuffixLock(sigA, sigB, effHA, effHB, topCut, lockThreshold);

  // Guard against tiny accidental 1..7px border matches on completely different images
  const minEdgeLock = Math.min(8, Math.floor(Math.min(effHA, effHB) / 2));
  if (topCut > 0 && topCut < minEdgeLock && topCut < effHA && topCut < effHB) {
    topCut = 0;
  }
  if (botCut > 0 && botCut < minEdgeLock && botCut < effHA - topCut && botCut < effHB - topCut) {
    botCut = 0;
  }

  // Collect all matched anchor segments in ascending order
  const anchors = [];
  if (topCut > 0) {
    anchors.push({
      startA: 0,
      endA: topCut,
      startB: 0,
      endB: topCut,
      dy: 0,
      score: meanRangeScore(sigA, 0, topCut, sigB, 0, topCut),
    });
  }

  // Step 3: Middle-Out / Strip-LCS alignment for remaining interior [topCut .. effH - botCut)
  const midA0 = topCut;
  const midA1 = effHA - botCut;
  const midB0 = topCut;
  const midB1 = effHB - botCut;

  if (midA1 > midA0 && midB1 > midB0) {
    const innerRuns = alignInnerRegion(sigA, sigB, midA0, midA1, midB0, midB1, {
      matchThreshold,
      minRunHeight,
    });
    for (const r of innerRuns) {
      anchors.push({
        startA: r.startA,
        endA: r.endA,
        startB: r.startB,
        endB: r.endB,
        dy: r.startB - r.startA,
        score: Math.max(0, Math.min(1, 1 - r.avgDist)),
      });
    }
  }

  if (botCut > 0) {
    const bStartA = effHA - botCut;
    const bStartB = effHB - botCut;
    anchors.push({
      startA: bStartA,
      endA: effHA,
      startB: bStartB,
      endB: effHB,
      dy: bStartB - bStartA,
      score: meanRangeScore(sigA, bStartA, botCut, sigB, bStartB, botCut),
    });
  }

  // Merge contiguous matched anchors on the exact same diagonal
  const mergedAnchors = [];
  for (const a of anchors) {
    const prev = mergedAnchors[mergedAnchors.length - 1];
    if (prev && prev.endA === a.startA && prev.endB === a.startB && prev.dy === a.dy) {
      const len1 = prev.endA - prev.startA;
      const len2 = a.endA - a.startA;
      prev.score = (prev.score * len1 + a.score * len2) / (len1 + len2);
      prev.endA = a.endA;
      prev.endB = a.endB;
    } else {
      mergedAnchors.push({ ...a });
    }
  }

  // Arbitrate boundaries between adjacent matched anchors separated by a pure insertion or deletion:
  // if one anchor greedily absorbed near-matching padding rows that match the neighbor strictly better,
  // slide the cut to minimize rowDistance (eliminates false diffs and tightens edge accuracy to <=1px).
  for (let i = 0; i + 1 < mergedAnchors.length; i++) {
    const prev = mergedAnchors[i];
    const next = mergedAnchors[i + 1];
    const eps = 1e-4;

    if (prev.endA === next.startA && next.startB > prev.endB) {
      // Pure insertion boundary: slide right if prev matches row c strictly better than next
      while (next.endA - next.startA > 1) {
        const c = prev.endA;
        const dPrev = rowDistance(sigA, c, sigB, prev.endB);
        const dNext = rowDistance(sigA, c, sigB, next.startB);
        if (dPrev + eps < dNext && dPrev <= matchThreshold) {
          prev.endA++;
          prev.endB++;
          next.startA++;
          next.startB++;
        } else {
          break;
        }
      }
      // Or slide left if next matches row c-1 strictly better than prev
      while (prev.endA - prev.startA > 1) {
        const c = prev.endA - 1;
        const dPrev = rowDistance(sigA, c, sigB, prev.endB - 1);
        const dNext = rowDistance(sigA, c, sigB, next.startB - 1);
        if (dNext + eps < dPrev && dNext <= matchThreshold) {
          prev.endA--;
          prev.endB--;
          next.startA--;
          next.startB--;
        } else {
          break;
        }
      }
    } else if (prev.endB === next.startB && next.startA > prev.endA) {
      // Pure deletion boundary: slide right if prev matches row b strictly better than next
      while (next.endB - next.startB > 1) {
        const b = prev.endB;
        const dPrev = rowDistance(sigA, prev.endA, sigB, b);
        const dNext = rowDistance(sigA, next.startA, sigB, b);
        if (dPrev + eps < dNext && dPrev <= matchThreshold) {
          prev.endA++;
          prev.endB++;
          next.startA++;
          next.startB++;
        } else {
          break;
        }
      }
      // Or slide left if next matches row b-1 strictly better than prev
      while (prev.endB - prev.startB > 1) {
        const b = prev.endB - 1;
        const dPrev = rowDistance(sigA, prev.endA - 1, sigB, b);
        const dNext = rowDistance(sigA, next.startA - 1, sigB, b);
        if (dNext + eps < dPrev && dNext <= matchThreshold) {
          prev.endA--;
          prev.endB--;
          next.startA--;
          next.startB--;
        } else {
          break;
        }
      }
    }
  }

  // Build complete contiguous band partition covering [0, heightA) and [0, heightB)
  const bands = [];
  const markers = [];

  const emitGap = (yA, hA, yB, hB) => {
    if (hA <= 0 && hB <= 0) return;
    let type;
    let score = 0;
    if (hA === 0 && hB > 0) {
      type = "inserted";
    } else if (hB === 0 && hA > 0) {
      type = "deleted";
    } else {
      type = "changed";
      score = meanRangeScore(sigA, yA, hA, sigB, yB, hB);
    }
    bands.push({ type, yA, hA, yB, hB, dy: yB - yA, score });
    const deltaY = hB - hA;
    if (deltaY !== 0) {
      markers.push({ yA, yB, deltaY, label: formatDeltaLabel(deltaY) });
    }
  };

  let curA = 0;
  let curB = 0;
  let matchedRows = 0;

  for (const a of mergedAnchors) {
    if (a.startA > curA || a.startB > curB) {
      emitGap(curA, a.startA - curA, curB, a.startB - curB);
    }
    const h = a.endA - a.startA;
    if (h > 0) {
      bands.push({
        type: "matched",
        yA: a.startA,
        hA: h,
        yB: a.startB,
        hB: h,
        dy: a.dy,
        score: a.score,
      });
      matchedRows += h;
    }
    curA = a.endA;
    curB = a.endB;
  }

  if (curA < heightA || curB < heightB) {
    emitGap(curA, heightA - curA, curB, heightB - curB);
  }

  const matchedRatio = Math.min(1, matchedRows / Math.max(heightA, heightB, 1));

  return {
    version: 1,
    heightA,
    heightB,
    totalDeltaY,
    matchedRatio,
    bands,
    markers,
  };
}

/**
 * Compute aligned vs raw pixel diff ratios using a BandAlignmentManifest.
 * Proves that false diffs drop to ~0% on shifted matched bands.
 */
export function computeBandDiffRatio(imgA, imgB, manifest, { threshold = 2 } = {}) {
  const { w: wA, h: hA } = assertValidRgbaImage(imgA, "Image A");
  const { w: wB, h: hB } = assertValidRgbaImage(imgB, "Image B");
  const dA = imgA.data;
  const dB = imgB.data;

  const areaA = wA * hA;
  const areaB = wB * hB;
  if (areaA === 0 && areaB === 0) {
    return {
      matchedDiffRatio: 0,
      overallDiffRatio: 0,
      rawDiffRatio: 0,
      eliminatedRatio: 0,
      matchedPixels: 0,
      matchedDiffPixels: 0,
      totalPixels: 0,
      totalDiffPixels: 0,
    };
  }
  if (areaA === 0 || areaB === 0) {
    const existing = Math.max(areaA, areaB);
    return {
      matchedDiffRatio: 0,
      overallDiffRatio: 1,
      rawDiffRatio: 1,
      eliminatedRatio: 0,
      matchedPixels: 0,
      matchedDiffPixels: 0,
      totalPixels: existing,
      totalDiffPixels: existing,
    };
  }

  const cmpW = Math.min(wA, wB);

  const canUseU32 =
    wA === wB &&
    dA.byteOffset % 4 === 0 &&
    dB.byteOffset % 4 === 0 &&
    dA.byteLength >= wA * hA * 4 &&
    dB.byteLength >= wB * hB * 4;
  const u32A = canUseU32 ? new Uint32Array(dA.buffer, dA.byteOffset, wA * hA) : null;
  const u32B = canUseU32 ? new Uint32Array(dB.buffer, dB.byteOffset, wB * hB) : null;

  const countRowDiff = (yA, yB) => {
    if (yA < 0 || yA >= hA || yB < 0 || yB >= hB) return cmpW;
    let diff = 0;
    if (u32A && u32B) {
      const pA = yA * wA;
      const pB = yB * wB;
      if (threshold === 0) {
        for (let x = 0; x < wA; x++) {
          if (u32A[pA + x] !== u32B[pB + x]) diff++;
        }
      } else {
        for (let x = 0; x < wA; x++) {
          if (u32A[pA + x] !== u32B[pB + x]) {
            const bA = (pA + x) * 4;
            const bB = (pB + x) * 4;
            if (
              Math.abs(dA[bA] - dB[bB]) > threshold ||
              Math.abs(dA[bA + 1] - dB[bB + 1]) > threshold ||
              Math.abs(dA[bA + 2] - dB[bB + 2]) > threshold ||
              Math.abs(dA[bA + 3] - dB[bB + 3]) > threshold
            ) {
              diff++;
            }
          }
        }
      }
      return diff;
    }

    const rowBaseA = yA * wA * 4;
    const rowBaseB = yB * wB * 4;
    for (let x = 0; x < cmpW; x++) {
      const xA = wA === cmpW ? x : ((x * wA) / cmpW) | 0;
      const xB = wB === cmpW ? x : ((x * wB) / cmpW) | 0;
      const bA = rowBaseA + xA * 4;
      const bB = rowBaseB + xB * 4;
      if (
        Math.abs(dA[bA] - dB[bB]) > threshold ||
        Math.abs(dA[bA + 1] - dB[bB + 1]) > threshold ||
        Math.abs(dA[bA + 2] - dB[bB + 2]) > threshold ||
        Math.abs(dA[bA + 3] - dB[bB + 3]) > threshold
      ) {
        diff++;
      }
    }
    return diff;
  };

  let matchedPixels = 0;
  let matchedDiffPixels = 0;
  let totalPixels = 0;
  let totalDiffPixels = 0;

  const bands = Array.isArray(manifest?.bands) ? manifest.bands : [];
  for (const band of bands) {
    const yA = Math.max(0, Math.min(hA, Number(band.yA) | 0));
    const yB = Math.max(0, Math.min(hB, Number(band.yB) | 0));
    const bHA = Math.max(0, Math.min(hA - yA, Number(band.hA) | 0));
    const bHB = Math.max(0, Math.min(hB - yB, Number(band.hB) | 0));
    if (band.type === "matched") {
      const h = Math.min(bHA, bHB);
      const px = h * cmpW;
      matchedPixels += px;
      totalPixels += px;
      for (let r = 0; r < h; r++) {
        const d = countRowDiff(yA + r, yB + r);
        matchedDiffPixels += d;
        totalDiffPixels += d;
      }
    } else if (band.type === "inserted" || band.type === "deleted") {
      const h = Math.max(bHA, bHB);
      const px = h * cmpW;
      totalPixels += px;
      totalDiffPixels += px;
    } else {
      const minH = Math.min(bHA, bHB);
      const maxH = Math.max(bHA, bHB);
      totalPixels += maxH * cmpW;
      for (let r = 0; r < minH; r++) {
        totalDiffPixels += countRowDiff(yA + r, yB + r);
      }
      totalDiffPixels += (maxH - minH) * cmpW;
    }
  }

  // Raw unaligned diff for comparison
  const rawMinH = Math.min(hA, hB);
  const rawMaxH = Math.max(hA, hB);
  const rawTotalPixels = Math.max(1, rawMaxH * cmpW);
  let rawDiffPixels = (rawMaxH - rawMinH) * cmpW;
  for (let y = 0; y < rawMinH; y++) {
    rawDiffPixels += countRowDiff(y, y);
  }

  const matchedDiffRatio = matchedPixels > 0 ? matchedDiffPixels / matchedPixels : 0;
  const overallDiffRatio = totalPixels > 0 ? totalDiffPixels / totalPixels : 0;
  const rawDiffRatio = rawDiffPixels / rawTotalPixels;
  const eliminatedRatio = rawDiffRatio > 0 ? Math.max(0, (rawDiffRatio - overallDiffRatio) / rawDiffRatio) : 0;

  return {
    matchedDiffRatio,
    overallDiffRatio,
    rawDiffRatio,
    eliminatedRatio,
    matchedPixels,
    matchedDiffPixels,
    totalPixels,
    totalDiffPixels,
  };
}
