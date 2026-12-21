// Ink geometry: pressure-shaped freehand outlines, arrow paths and hit tests.
const n1 = v => Math.round(v * 10) / 10;

// Turns pen samples [[x, y, pressure], …] into a filled outline: width follows pressure,
// both ends taper, and every corner is smoothed with a quadratic through the midpoints.
export function strokePath(points, size, scale = 1) {
  const pts = scale === 1 ? points : points.map(([x, y, p]) => [x * scale, y * scale, p]);
  const width = size * scale;
  if (!pts.length) return "";
  const span = pts.reduce((max, [x, y]) => Math.max(max, Math.hypot(x - pts[0][0], y - pts[0][1])), 0);
  if (pts.length < 3 || span < width * 0.4) {
    const [x, y] = pts[0], r = width * 0.55;
    return `M${n1(x - r)} ${n1(y)}a${n1(r)} ${n1(r)} 0 1 0 ${n1(r * 2)} 0a${n1(r)} ${n1(r)} 0 1 0 ${n1(-r * 2)} 0z`;
  }
  const last = pts.length - 1;
  const left = [], right = [];
  for (let i = 0; i <= last; i++) {
    const [x, y, p = 0.5] = pts[i];
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(last, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    const taper = Math.min(1, (i + 1) / 4, (last - i + 1) / 4);
    const half = (width / 2) * (0.38 + 0.9 * p) * (0.35 + 0.65 * taper);
    const nx = (-dy / len) * half, ny = (dx / len) * half;
    left.push([x + nx, y + ny]);
    if (i === 0) right.push([x - (dx / len) * half, y - (dy / len) * half]);
    right.push([x - nx, y - ny]);
    if (i === last) left.push([x + (dx / len) * half, y + (dy / len) * half]);
  }
  // `right` starts with the start cap; reversed, that cap closes the loop next to left[0].
  const ring = [...left, ...right.reverse()];
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const start = mid(ring[ring.length - 1], ring[0]);
  let d = `M${n1(start[0])} ${n1(start[1])}`;
  for (let i = 0; i < ring.length; i++) {
    const m = mid(ring[i], ring[(i + 1) % ring.length]);
    d += `Q${n1(ring[i][0])} ${n1(ring[i][1])} ${n1(m[0])} ${n1(m[1])}`;
  }
  return `${d}z`;
}

// A resolved arrow {a, b, c} becomes a shaft and an open chevron head pointing along the curve.
export function arrowPaths({ a, b, c }, headScale = 1) {
  const straight = Math.abs((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) < 0.5;
  const shaft = straight
    ? `M${n1(a.x)} ${n1(a.y)}L${n1(b.x)} ${n1(b.y)}`
    : `M${n1(a.x)} ${n1(a.y)}Q${n1(c.x)} ${n1(c.y)} ${n1(b.x)} ${n1(b.y)}`;
  const from = straight ? a : c;
  const angle = Math.atan2(b.y - from.y, b.x - from.x);
  const length = Math.min(15 * headScale, Math.hypot(b.x - a.x, b.y - a.y) * 0.45);
  const wing = side => `${n1(b.x - Math.cos(angle + side * 0.5) * length)} ${n1(b.y - Math.sin(angle + side * 0.5) * length)}`;
  return { shaft, head: `M${wing(-1)}L${n1(b.x)} ${n1(b.y)}L${wing(1)}` };
}

function segmentDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
}

// Distance from a point to a freehand stroke given as absolute [x, y, pressure] samples.
export function strokeDistance(p, points) {
  let best = Math.hypot(p.x - points[0][0], p.y - points[0][1]);
  for (let i = 1; i < points.length; i++) {
    best = Math.min(best, segmentDistance(p, { x: points[i - 1][0], y: points[i - 1][1] }, { x: points[i][0], y: points[i][1] }));
  }
  return best;
}

// Distance from a point to the outline of a rectangle. Inside counts as distance to the nearest side.
export function borderDistance(p, r) {
  const dx = Math.max(r.x - p.x, 0, p.x - (r.x + r.w)), dy = Math.max(r.y - p.y, 0, p.y - (r.y + r.h));
  if (dx || dy) return Math.hypot(dx, dy);
  return Math.min(p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y);
}

export const rectFromPoints = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });

// ---------- rectangles ----------
export function unionRects(rects) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) {
    if (!r) continue;
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
export const rectsIntersect = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
export const pointInRect = (p, r, pad = 0) => p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;
export const inflate = (r, by) => ({ x: r.x - by, y: r.y - by, w: r.w + by * 2, h: r.h + by * 2 });
export const centerOf = r => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

function controlPoint(a, b, bend) {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
  return { x: mx - (dy / len) * bend, y: my + (dx / len) * bend };
}

// Walks from a point inside a rectangle toward another point and stops just outside the border.
function clipToRect(rect, from, toward, gap, reach) {
  const r = inflate(rect, gap);
  const length = Math.hypot(toward.x - from.x, toward.y - from.y);
  if (!length) return from;
  const dx = (toward.x - from.x) / length, dy = (toward.y - from.y) / length;
  let s = Infinity;
  if (dx > 0) s = Math.min(s, (r.x + r.w - from.x) / dx);
  if (dx < 0) s = Math.min(s, (r.x - from.x) / dx);
  if (dy > 0) s = Math.min(s, (r.y + r.h - from.y) / dy);
  if (dy < 0) s = Math.min(s, (r.y - from.y) / dy);
  if (!Number.isFinite(s) || s >= reach * 0.9) return null;
  return { x: from.x + dx * s, y: from.y + dy * s };
}

/**
 * The curved link from a note to what it is about: a point on the card (for example a paragraph),
 * or the nearest edge of the card. Null when the two overlap, where a link would only add noise.
 */
export function linkLine(noteRect, targetRect, point = null) {
  const from = centerOf(noteRect);
  const to = point || centerOf(targetRect);
  const reach = Math.hypot(to.x - from.x, to.y - from.y);
  if (reach < 24) return null;
  const bend = Math.min(46, reach * 0.16) * (to.x >= from.x ? -1 : 1);
  const mid = controlPoint(from, to, bend);
  const a = clipToRect(noteRect, from, mid, 6, reach);
  const b = point || clipToRect(targetRect, to, mid, 10, reach);
  // A note sitting right beside its card needs no arrow: nearness already says what it is about.
  if (!a || !b || Math.hypot(b.x - a.x, b.y - a.y) < 40) return null;
  return { a, b, c: controlPoint(a, b, bend) };
}

// ---------- board marks: { type: "pen" | "box" | "arrow", points: [[x, y, pressure?], ...], size } ----------
export function markBounds(mark) {
  const pad = (mark.size || 4) / 2 + 3;
  const xs = mark.points.map(p => p[0]), ys = mark.points.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x: x - pad, y: y - pad, w: Math.max(...xs) - x + pad * 2, h: Math.max(...ys) - y + pad * 2 };
}

export function markDistance(p, mark) {
  const [a, b] = [mark.points[0], mark.points[mark.points.length - 1]];
  if (mark.type === "box") return borderDistance(p, rectFromPoints({ x: a[0], y: a[1] }, { x: b[0], y: b[1] }));
  if (mark.type === "arrow") return segmentDistance(p, { x: a[0], y: a[1] }, { x: b[0], y: b[1] });
  return strokeDistance(p, mark.points);
}

/** Keep at most `max` samples of a freehand stroke, always including both ends. */
export function resample(points, max) {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  const out = [];
  for (let i = 0; i < max; i++) out.push(points[Math.round(i * step)]);
  out[out.length - 1] = points[points.length - 1];
  return out;
}
