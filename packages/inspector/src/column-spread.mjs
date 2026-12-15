/**
 * Pure Long-Page Column Spread layout math.
 * Auto-detects tall captures (aspectRatio > 1.85), computes optimal column count (2..6),
 * column widths, quiet-line cut snapping (±48px), segment heights, and GPU offsets
 * with crisp 1px hairline dividers (never noisy 16px gaps).
 */

export const TALL_ASPECT_THRESHOLD = 1.85;
export const AUTO_HINT_ASPECT_THRESHOLD = 2.5;
export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 6;
export const DEFAULT_MIN_COL_WIDTH = 240;
export const DEFAULT_HAIRLINE_GAP = 1;
export const QUIET_CUT_SNAP_PX = 48;

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function snapToQuietCut(nominalY, cuts, minY, maxY, tolerance = QUIET_CUT_SNAP_PX) {
  if (!Array.isArray(cuts) || !cuts.length) return nominalY;
  let best = nominalY;
  let bestDist = tolerance + 1;
  for (const raw of cuts) {
    const c = Number(raw);
    if (!Number.isFinite(c) || c <= minY || c >= maxY) continue;
    const dist = Math.abs(c - nominalY);
    if (dist <= tolerance && dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

/**
 * Compute optimal Column Spread layout for a capture inside a viewport.
 *
 * @param {object} opts
 * @param {number} opts.naturalWidth
 * @param {number} opts.naturalHeight
 * @param {number} opts.viewportWidth
 * @param {number} opts.viewportHeight
 * @param {number} [opts.minColWidth=240]
 * @param {number} [opts.gap=1] Crisp hairline divider width in CSS px
 * @param {number} [opts.maxColumns=6]
 * @param {number[]} [opts.cuts] Optional quiet-line Y coords in natural pixels for ±48px cut snapping
 * @param {number} [opts.forcedColumns] Optional explicit column override (1..6)
 */
export function computeColumnLayout({
  naturalWidth,
  naturalHeight,
  viewportWidth,
  viewportHeight,
  minColWidth = DEFAULT_MIN_COL_WIDTH,
  gap = DEFAULT_HAIRLINE_GAP,
  maxColumns = MAX_COLUMNS,
  cuts = null,
  forcedColumns = null,
} = {}) {
  const nw = Math.max(1, Number(naturalWidth) || 0);
  const nh = Math.max(1, Number(naturalHeight) || 0);
  const vw = Math.max(1, Number(viewportWidth) || 0);
  const vh = Math.max(1, Number(viewportHeight) || 0);
  const safeGap = Math.max(0, Number.isFinite(gap) ? gap : DEFAULT_HAIRLINE_GAP);
  const safeMinCol = Math.max(120, Number(minColWidth) || DEFAULT_MIN_COL_WIDTH);

  const aspectRatio = nh / nw;
  const viewportAspect = vh / vw;
  const isTall = aspectRatio > TALL_ASPECT_THRESHOLD;
  const shouldHint = aspectRatio >= AUTO_HINT_ASPECT_THRESHOLD;

  const maxFitByWidth = Math.max(1, Math.floor((vw + safeGap) / (safeMinCol + safeGap)));
  const upperCols = Math.min(Math.max(1, maxColumns), MAX_COLUMNS, maxFitByWidth);

  let columns = 1;
  if (forcedColumns !== null && forcedColumns !== undefined) {
    columns = clamp(Math.round(forcedColumns), 1, Math.max(1, upperCols));
  } else if (isTall && upperCols >= MIN_COLUMNS) {
    // Aspect-balanced target column count so segments approach viewport height
    const ideal = Math.ceil(Math.sqrt(aspectRatio / Math.max(0.2, viewportAspect)));
    columns = clamp(ideal, MIN_COLUMNS, upperCols);
  }

  // Compute column width without upscaling narrow captures past 1:1
  const availPerCol = (vw - safeGap * (columns - 1)) / columns;
  const columnWidth = columns === 1
    ? Math.min(vw, nw * Math.min(1, vh / nh))
    : Math.min(availPerCol, nw);
  const scale = columnWidth / nw;
  const scaledTotalHeight = nh * scale;
  const totalWidth = columnWidth * columns + safeGap * (columns - 1);

  // Build cut boundaries in natural pixel space
  const boundaries = [0];
  const nominalNatSeg = nh / columns;
  for (let i = 1; i < columns; i++) {
    const nominal = Math.round(i * nominalNatSeg);
    const prevBound = boundaries[i - 1];
    const minY = prevBound + Math.max(64, nominalNatSeg * 0.4);
    const maxY = nh - Math.max(64, nominalNatSeg * 0.4);
    boundaries.push(snapToQuietCut(nominal, cuts, minY, maxY));
  }
  boundaries.push(nh);

  const segments = [];
  let maxSegmentHeight = 0;
  for (let i = 0; i < columns; i++) {
    const naturalStartY = boundaries[i];
    const naturalEndY = boundaries[i + 1];
    const naturalSegH = Math.max(1, naturalEndY - naturalStartY);
    const offsetY = naturalStartY * scale;
    const segmentHeight = naturalSegH * scale;
    if (segmentHeight > maxSegmentHeight) maxSegmentHeight = segmentHeight;
    segments.push({
      index: i,
      naturalStartY,
      naturalEndY,
      naturalHeight: naturalSegH,
      offsetY,
      gpuOffsetY: offsetY === 0 ? 0 : -offsetY,
      segmentHeight,
    });
  }

  const displayHeight = maxSegmentHeight;
  const scrollsVertically = displayHeight > vh + 1;

  return {
    isTall,
    shouldHint,
    aspectRatio,
    columns,
    gap: safeGap,
    columnWidth,
    totalWidth,
    scale,
    scaledTotalHeight,
    segmentHeight: displayHeight,
    displayHeight,
    scrollsVertically,
    segments,
  };
}

/**
 * Convert a click (localX, localY) inside column `colIndex` back into
 * normalized full-page [0..1, 0..1] coordinates for spatial pins.
 */
export function columnPointToNormalized(layout, colIndex, localX, localY) {
  const seg = layout?.segments?.[colIndex];
  if (!seg || !layout.columnWidth || !layout.scaledTotalHeight) return null;
  const x = clamp(localX / layout.columnWidth, 0, 1);
  const yPx = seg.offsetY + clamp(localY, 0, seg.segmentHeight);
  const y = clamp(yPx / layout.scaledTotalHeight, 0, 1);
  return { x, y };
}
