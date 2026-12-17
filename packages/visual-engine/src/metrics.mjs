const unit = n => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;

function gray(pixels, i) {
  const y = (77 * pixels[i] + 150 * pixels[i + 1] + 29 * pixels[i + 2]) / 256;
  return 255 + (y - 255) * pixels[i + 3] / 255;
}

// Sample whole 8x8 windows so subsampling preserves local contrast.
export function computeSsim(a, b) {
  const width = Math.min(a.width, b.width), height = Math.min(a.height, b.height);
  const overlap = width * height;
  if (!overlap) return 0;
  const step = 8 * Math.ceil(Math.sqrt(overlap / 2_000_000));
  const left = a.data ?? a.rgba, right = b.data ?? b.rgba;
  const c1 = 2.55 ** 2, c2 = 7.65 ** 2;
  let sum = 0, samples = 0;
  for (let y = 0; y < height; y += step) {
    const rows = Math.min(8, height - y);
    for (let x = 0; x < width; x += step) {
      const cols = Math.min(8, width - x), n = rows * cols;
      let ax = 0, bx = 0, aa = 0, bb = 0, ab = 0;
      for (let row = y; row < y + rows; row++) {
        let i = (row * a.width + x) * 4, j = (row * b.width + x) * 4;
        for (let col = 0; col < cols; col++, i += 4, j += 4) {
          const u = gray(left, i), v = gray(right, j);
          ax += u; bx += v; aa += u * u; bb += v * v; ab += u * v;
        }
      }
      const m = ax / n, k = bx / n;
      const luminance = (2 * m * k + c1) / (m * m + k * k + c1);
      const contrast = (2 * (ab / n - m * k) + c2) / ((aa + bb) / n - m * m - k * k + c2);
      sum += n * luminance * contrast;
      samples += n;
    }
  }
  const union = a.width * a.height + b.width * b.height - overlap;
  return unit(sum / samples * overlap / union);
}

const basis = Array.from({ length: 8 }, (_, f) => Float64Array.from({ length: 32 }, (_, x) =>
  Math.cos(Math.PI * (x + 0.5) * f / 32) * (f ? 1 : Math.SQRT1_2)));

export function computePerceptualHash(img) {
  const { width, height } = img;
  const pixels = img.data ?? img.rgba;
  const rows = new Float64Array(32 * 8);
  const step = Math.max(1, Math.ceil(Math.sqrt(width * height / 1_000_000)));
  for (let y = 0; y < 32; y++) {
    const top = Math.floor(y * height / 32), bottom = Math.floor((y + 1) * height / 32);
    for (let x = 0; x < 32; x++) {
      const left = Math.floor(x * width / 32), right = Math.floor((x + 1) * width / 32);
      let total = 0, count = 0;
      for (let j = top; j < Math.max(top + 1, bottom); j += step) {
        for (let i = left; i < Math.max(left + 1, right); i += step) {
          total += gray(pixels, (j * width + i) * 4);
          count++;
        }
      }
      for (let u = 0; u < 8; u++) rows[y * 8 + u] += basis[u][x] * total / count;
    }
  }
  const ac = [];
  for (let v = 0; v < 8; v++) {
    for (let u = v ? 0 : 1; u < 8; u++) {
      let coef = 0;
      for (let y = 0; y < 32; y++) coef += rows[y * 8 + u] * basis[v][y];
      ac.push(Math.abs(coef) < 1e-8 ? 0 : coef);
    }
  }
  const median = [...ac].sort((a, b) => a - b)[31];
  let hash = 0n;
  for (const value of ac) hash = (hash << 1n) | BigInt(value > median);
  return hash.toString(16).padStart(16, "0");
}

export function comparePerceptualHash(a, b) {
  if (![a, b].every(h => /^[a-f0-9]{16}$/i.test(h))) throw new Error("Invalid perceptual hash");
  let bits = BigInt("0x" + a) ^ BigInt("0x" + b), distance = 0;
  while (bits) {
    bits &= bits - 1n;
    distance++;
  }
  return { distance, similarity: 1 - distance / 64 };
}

const BLOCKING_SEVERITY = /^(low|info|pass)$/i;

export function evaluateSmartPass({
  rawDiffPct, rawDiffPixels, alignedDiffPct, ssim, phashSimilarity, domFindings = [], ariaFindings = [],
  sameDimensions, nonEdgeDiffPixels, strongNonEdgeDiffPixels, maxTileStrongPixels,
  pageErrorsCount = 0, consoleErrorsCount = 0, stable = true,
}) {
  const blocked = reason => ({ score: 0, verdict: "fail", smartPass: false, reason });
  if (sameDimensions !== true) return blocked("Capture dimensions differ");
  if (stable === false) return blocked("Capture was unstable");
  if (pageErrorsCount > 0 || consoleErrorsCount > 0) return blocked("Page or console errors recorded");
  if (!Number.isFinite(rawDiffPct) || rawDiffPct < 0) return blocked("No pixel comparison");
  if (ariaFindings.some(f => !BLOCKING_SEVERITY.test(String(f?.severity ?? "medium")))) {
    return blocked("Accessibility changed");
  }
  if (domFindings.some(f => !BLOCKING_SEVERITY.test(String(f?.severity ?? "medium")))) {
    return blocked("DOM content, style, or layout changed");
  }
  if (rawDiffPct === 0) return { score: 1, verdict: "pass", smartPass: false, reason: "No pixel changes" };
  const localizedContrast = (Number.isFinite(maxTileStrongPixels) && maxTileStrongPixels > 16) ||
    (Number.isFinite(strongNonEdgeDiffPixels) && strongNonEdgeDiffPixels > 1);
  const nonEdgeCluster = Number.isFinite(nonEdgeDiffPixels) && Number.isFinite(rawDiffPixels) &&
    rawDiffPixels > 0 && nonEdgeDiffPixels > Math.max(1, rawDiffPixels * 0.25);
  const similar = ssim >= 0.992 && phashSimilarity >= 0.96 && rawDiffPct <= 3.5 &&
    (!Number.isFinite(alignedDiffPct) || alignedDiffPct <= 3.5);
  const smartPass = !localizedContrast && !nonEdgeCluster && similar;
  const score = unit(((ssim ?? 0) + (phashSimilarity ?? 0) + 1 - rawDiffPct / 100) / 3);
  const reason = localizedContrast
    ? "Localized high-contrast visual change"
    : nonEdgeCluster
      ? "Solid non-edge visual change"
      : smartPass
        ? "Subtle edge/anti-aliasing drift with high SSIM and no DOM, ARIA, or runtime errors"
        : "Inspect visual changes";
  return {
    score,
    verdict: smartPass ? "likely_pass" : score < 0.8 || localizedContrast || nonEdgeCluster ? "fail" : "review",
    smartPass,
    reason,
  };
}
