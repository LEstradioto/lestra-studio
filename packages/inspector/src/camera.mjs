/**
 * Pure camera math for 120fps synchronized pan, zoom, pinch, and loupe.
 * Zero DOM dependencies · runs identically in browser and Node tests.
 */

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
export const MIN_LOUPE_ZOOM = 2;
export const MAX_LOUPE_ZOOM = 8;
export const ZOOM_PRESETS = [1, 2, 4, 8];

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Clamp pan translation (tx, ty) in screen pixels relative to stage center.
 * When scale <= 1 (fit), translation snaps to (0, 0).
 * When zoomed in, keeps the content within viewport bounds.
 */
export function clampPan({ tx, ty, scale, viewportWidth, viewportHeight, contentWidth = 0, contentHeight = 0 }) {
  const s = clamp(scale, MIN_ZOOM, MAX_ZOOM);
  if (s <= MIN_ZOOM + 1e-4) {
    return { tx: 0, ty: 0 };
  }
  const vw = Math.max(1, viewportWidth || 1);
  const vh = Math.max(1, viewportHeight || 1);
  const baseW = contentWidth > 0 ? contentWidth : vw;
  const baseH = contentHeight > 0 ? contentHeight : vh;
  const maxTx = Math.max(0, (baseW * s - vw) / 2);
  const maxTy = Math.max(0, (baseH * s - vh) / 2);
  return {
    tx: clamp(tx, -maxTx, maxTx),
    ty: clamp(ty, -maxTy, maxTy),
  };
}

/**
 * Compute new { scale, tx, ty } zooming around a stage-local pointer (anchorX, anchorY).
 * Transform origin is stage center (viewportWidth / 2, viewportHeight / 2).
 */
export function zoomAtPoint(state, nextScale, anchorX, anchorY) {
  const s1 = clamp(state.scale ?? 1, MIN_ZOOM, MAX_ZOOM);
  const s2 = clamp(nextScale, MIN_ZOOM, MAX_ZOOM);
  const vw = Math.max(1, state.viewportWidth || 1);
  const vh = Math.max(1, state.viewportHeight || 1);
  const ax = Number.isFinite(anchorX) ? anchorX : vw / 2;
  const ay = Number.isFinite(anchorY) ? anchorY : vh / 2;

  if (s2 <= MIN_ZOOM + 1e-4) {
    return { ...state, scale: MIN_ZOOM, tx: 0, ty: 0 };
  }

  const ratio = s2 / s1;
  const rx = ax - vw / 2;
  const ry = ay - vh / 2;
  const rawTx = (state.tx || 0) * ratio + rx * (1 - ratio);
  const rawTy = (state.ty || 0) * ratio + ry * (1 - ratio);
  const clamped = clampPan({
    tx: rawTx,
    ty: rawTy,
    scale: s2,
    viewportWidth: vw,
    viewportHeight: vh,
    contentWidth: state.contentWidth,
    contentHeight: state.contentHeight,
  });
  return {
    ...state,
    scale: s2,
    tx: clamped.tx,
    ty: clamped.ty,
  };
}

/**
 * Apply pointer-centered wheel zoom (exponential for smooth trackpad & mouse wheel feel).
 */
export function wheelZoom(state, deltaY, anchorX, anchorY, { sensitivity = 0.0025 } = {}) {
  const clampedDelta = clamp(deltaY, -300, 300);
  const factor = Math.exp(-clampedDelta * sensitivity);
  return zoomAtPoint(state, (state.scale || 1) * factor, anchorX, anchorY);
}

/**
 * Pan camera by screen-space deltas (dx, dy) and clamp within bounds.
 */
export function panBy(state, dx, dy) {
  const clamped = clampPan({
    tx: (state.tx || 0) + (dx || 0),
    ty: (state.ty || 0) + (dy || 0),
    scale: state.scale || 1,
    viewportWidth: state.viewportWidth,
    viewportHeight: state.viewportHeight,
    contentWidth: state.contentWidth,
    contentHeight: state.contentHeight,
  });
  return {
    ...state,
    tx: clamped.tx,
    ty: clamped.ty,
  };
}

/**
 * Compute pinch-to-zoom + simultaneous two-finger pan between previous and next touch pairs.
 * Points are in stage-local coordinates: { x, y }.
 */
export function computePinchTransform(state, prevA, prevB, nextA, nextB) {
  const prevDist = Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y);
  const nextDist = Math.hypot(nextB.x - nextA.x, nextB.y - nextA.y);
  const prevCx = (prevA.x + prevB.x) / 2;
  const prevCy = (prevA.y + prevB.y) / 2;
  const nextCx = (nextA.x + nextB.x) / 2;
  const nextCy = (nextA.y + nextB.y) / 2;

  const scaleFactor = prevDist > 4 ? nextDist / prevDist : 1;
  const targetScale = clamp((state.scale || 1) * scaleFactor, MIN_ZOOM, MAX_ZOOM);

  // First zoom around previous centroid, then apply centroid pan delta
  const zoomed = zoomAtPoint(state, targetScale, prevCx, prevCy);
  return panBy(zoomed, nextCx - prevCx, nextCy - prevCy);
}

/**
 * Convert stage-local coordinates (px, py) into normalized [0..1] content coordinates.
 */
export function stageToNormalized(state, px, py) {
  const vw = Math.max(1, state.viewportWidth || 1);
  const vh = Math.max(1, state.viewportHeight || 1);
  const cw = state.contentWidth > 0 ? state.contentWidth : vw;
  const ch = state.contentHeight > 0 ? state.contentHeight : vh;
  const s = clamp(state.scale || 1, MIN_ZOOM, MAX_ZOOM);

  const rx = px - vw / 2;
  const ry = py - vh / 2;
  const ux = (rx - (state.tx || 0)) / s;
  const uy = (ry - (state.ty || 0)) / s;
  const nx = (ux + cw / 2) / cw;
  const ny = (uy + ch / 2) / ch;

  return {
    nx,
    ny,
    inside: nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1,
  };
}

/**
 * Compute 1:1 native pixel zoom scale relative to fitted content width.
 */
export function computeOneToOneScale({ naturalWidth = 0, fittedWidth = 0 } = {}) {
  if (naturalWidth > 0 && fittedWidth > 0) {
    const ratio = naturalWidth / fittedWidth;
    if (ratio > 1.08) return clamp(ratio, 1.25, MAX_ZOOM);
  }
  return 2;
}

/**
 * Step zoom up (+1) or down (-1) through discrete stops (Fit, 100%, 200%, 400%, 800%).
 */
export function stepZoom(state, direction, anchorX, anchorY) {
  const oneToOne = computeOneToOneScale({
    naturalWidth: state.naturalWidth,
    fittedWidth: state.contentWidth,
  });
  const stops = Array.from(new Set([1, Number(oneToOne.toFixed(2)), 2, 4, 8]))
    .filter((v) => v >= MIN_ZOOM && v <= MAX_ZOOM)
    .sort((a, b) => a - b);

  const cur = state.scale || 1;
  let target = cur;
  if (direction > 0) {
    target = stops.find((v) => v > cur + 0.05) ?? MAX_ZOOM;
  } else if (direction < 0) {
    for (let i = stops.length - 1; i >= 0; i--) {
      if (stops[i] < cur - 0.05) {
        target = stops[i];
        break;
      }
    }
    if (target === cur) target = MIN_ZOOM;
  }
  return zoomAtPoint(state, target, anchorX, anchorY);
}

/**
 * Compute loupe lens coordinates and inner image transform for a 200px magnifier.
 * Mirrors across panes in Mosaic mode via normalized (nx, ny).
 */
export function computeLoupeCoords(state, pointerX, pointerY, { loupeZoom = 3, loupeSize = 200 } = {}) {
  const vw = Math.max(1, state.viewportWidth || 1);
  const vh = Math.max(1, state.viewportHeight || 1);
  const cw = state.contentWidth > 0 ? state.contentWidth : vw;
  const ch = state.contentHeight > 0 ? state.contentHeight : vh;
  const zoom = clamp(loupeZoom, MIN_LOUPE_ZOOM, MAX_LOUPE_ZOOM);
  const size = Math.max(64, loupeSize);
  const half = size / 2;

  const norm = stageToNormalized(state, pointerX, pointerY);
  const nx = clamp(norm.nx, 0, 1);
  const ny = clamp(norm.ny, 0, 1);

  const boxX = clamp(pointerX - half, 8, Math.max(8, vw - size - 8));
  const boxY = clamp(pointerY - half, 8, Math.max(8, vh - size - 8));

  // Inner image size at loupe magnification & translation so (nx, ny) is centered in the loupe
  const imgW = cw * zoom;
  const imgH = ch * zoom;
  const offsetX = half - nx * imgW;
  const offsetY = half - ny * imgH;

  return {
    nx,
    ny,
    inside: norm.inside,
    boxX,
    boxY,
    size,
    zoom,
    imgW,
    imgH,
    offsetX,
    offsetY,
    pixelated: zoom >= 4,
  };
}

/**
 * Stateful camera controller wrapping pure math functions.
 */
export function createCamera(initial = {}) {
  let state = {
    scale: clamp(initial.scale ?? MIN_ZOOM, MIN_ZOOM, MAX_ZOOM),
    tx: initial.tx ?? 0,
    ty: initial.ty ?? 0,
    viewportWidth: initial.viewportWidth ?? 0,
    viewportHeight: initial.viewportHeight ?? 0,
    contentWidth: initial.contentWidth ?? 0,
    contentHeight: initial.contentHeight ?? 0,
    naturalWidth: initial.naturalWidth ?? 0,
    naturalHeight: initial.naturalHeight ?? 0,
  };

  return {
    getState() {
      return { ...state };
    },
    setMetrics({ viewportWidth, viewportHeight, contentWidth, contentHeight, naturalWidth, naturalHeight } = {}) {
      if (viewportWidth !== undefined) state.viewportWidth = viewportWidth;
      if (viewportHeight !== undefined) state.viewportHeight = viewportHeight;
      if (contentWidth !== undefined) state.contentWidth = contentWidth;
      if (contentHeight !== undefined) state.contentHeight = contentHeight;
      if (naturalWidth !== undefined) state.naturalWidth = naturalWidth;
      if (naturalHeight !== undefined) state.naturalHeight = naturalHeight;
      const clamped = clampPan(state);
      state = { ...state, tx: clamped.tx, ty: clamped.ty };
      return this.getState();
    },
    fit() {
      state = { ...state, scale: MIN_ZOOM, tx: 0, ty: 0 };
      return this.getState();
    },
    zoomTo(scale, anchorX, anchorY) {
      state = zoomAtPoint(state, scale, anchorX, anchorY);
      return this.getState();
    },
    zoomByWheel(deltaY, anchorX, anchorY, opts) {
      state = wheelZoom(state, deltaY, anchorX, anchorY, opts);
      return this.getState();
    },
    pan(dx, dy) {
      state = panBy(state, dx, dy);
      return this.getState();
    },
    pinch(prevA, prevB, nextA, nextB) {
      state = computePinchTransform(state, prevA, prevB, nextA, nextB);
      return this.getState();
    },
    step(direction, anchorX, anchorY) {
      state = stepZoom(state, direction, anchorX, anchorY);
      return this.getState();
    },
    toggleFit100(anchorX, anchorY) {
      if (state.scale > MIN_ZOOM + 0.05) {
        return this.fit();
      }
      const target = computeOneToOneScale({
        naturalWidth: state.naturalWidth,
        fittedWidth: state.contentWidth,
      });
      return this.zoomTo(target, anchorX, anchorY);
    },
    toNormalized(px, py) {
      return stageToNormalized(state, px, py);
    },
    getLoupe(px, py, opts) {
      return computeLoupeCoords(state, px, py, opts);
    },
    isZoomed() {
      return state.scale > MIN_ZOOM + 0.01;
    },
  };
}
