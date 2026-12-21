// One stroke renderer for every drawing surface: the review-recording overlay (SVG), the recording
// compositor and keyframes (canvas), and the paused-frame annotator (canvas). Stroke points are
// normalized 0..1 inside the media box, so the same stroke looks identical at any resolution.

export const STROKE_INK = "#f5a524";
const STROKE_HALO = "rgba(11, 11, 13, 0.72)";
const HALO_EXTRA = 3.4; // halo width beyond the ink, in stroke units
const WIDTH = { pen: 3.2, rect: 2.8, arrow: 3.2, line: 3.2 };
const SAFE_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** Ink for one stroke: its own `color` when it is a plain hex value, otherwise the shared recording ink. */
export function strokeInk(stroke) {
  return typeof stroke?.color === "string" && SAFE_COLOR.test(stroke.color) ? stroke.color : STROKE_INK;
}
const RECT_RADIUS = 4;
const MIN_ARROW_PX = 3;

/** Rect where a source of size iw×ih sits when contained (letterboxed) in cw×ch. */
export function containRect(cw, ch, iw, ih) {
  if (!cw || !ch || !iw || !ih) return null;
  const s = Math.min(cw / iw, ch / ih);
  const w = iw * s;
  const h = ih * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

/** Draw an image, video or canvas contained in cw×ch. Returns the painted rect, or null if it has no size yet. */
export function drawContained(c2d, src, cw, ch) {
  const box = containRect(cw, ch, src?.naturalWidth || src?.videoWidth || src?.width || 0, src?.naturalHeight || src?.videoHeight || src?.height || 0);
  if (box) c2d.drawImage(src, box.x, box.y, box.w, box.h);
  return box;
}

/** Stroke unit in px: strokes scale with the media box, never thinner than 0.85px per unit. */
const strokeUnit = (box) => Math.max(0.85, Math.min(box.w, box.h) / 380);

/** Pixel geometry of a stroke inside `box`, shared by the canvas and SVG painters. Null when too small to draw. */
function strokeGeometry(stroke, box) {
  const pts = stroke?.points;
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const at = (p) => [box.x + p.x * box.w, box.y + p.y * box.h];
  const unit = strokeUnit(box);
  const width = (WIDTH[stroke.tool] || WIDTH.pen) * unit;
  const halo = width + HALO_EXTRA * unit;
  const [x1, y1] = at(pts[0]);
  const [x2, y2] = at(pts[pts.length - 1]);
  if (stroke.tool === "rect") {
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    if (w < 2 || h < 2) return null;
    return { tool: "rect", width, halo, x: Math.min(x1, x2), y: Math.min(y1, y2), w, h, r: RECT_RADIUS * unit };
  }
  if (stroke.tool === "line") {
    if (Math.hypot(x2 - x1, y2 - y1) < MIN_ARROW_PX) return null;
    return { tool: "pen", width, halo, points: [[x1, y1], [x2, y2]] };
  }
  if (stroke.tool === "arrow") {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    if (dist < MIN_ARROW_PX) return null;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(11, Math.min(dist * 0.45, 14 * unit));
    const wing = (side) => [x2 - head * Math.cos(angle + side * Math.PI / 6), y2 - head * Math.sin(angle + side * Math.PI / 6)];
    // The shaft stops inside the head so its round cap never pokes past the tip.
    const shaftEnd = [x2 - head * 0.55 * Math.cos(angle), y2 - head * 0.55 * Math.sin(angle)];
    return { tool: "arrow", width, halo, headHalo: width, shaft: [[x1, y1], shaftEnd], head: [[x2, y2], wing(-1), wing(1)] };
  }
  return { tool: "pen", width, halo, points: pts.map(at) };
}

function tracePath(c2d, g) {
  c2d.beginPath();
  if (g.tool === "rect") {
    if (typeof c2d.roundRect === "function") c2d.roundRect(g.x, g.y, g.w, g.h, g.r);
    else c2d.rect(g.x, g.y, g.w, g.h);
    return;
  }
  const line = g.tool === "arrow" ? g.shaft : g.points;
  c2d.moveTo(line[0][0], line[0][1]);
  for (let i = 1; i < line.length; i++) c2d.lineTo(line[i][0], line[i][1]);
}

/** Paint one stroke (halo, then ink, then arrowhead) on a 2D context. */
export function drawStroke(c2d, stroke, box, { alpha = 1 } = {}) {
  const g = strokeGeometry(stroke, box);
  if (!g || alpha <= 0.01) return;
  c2d.save();
  c2d.globalAlpha = alpha;
  c2d.lineCap = "round";
  c2d.lineJoin = "round";
  const ink = strokeInk(stroke);
  for (const [style, width] of [[STROKE_HALO, g.halo], [ink, g.width]]) {
    c2d.strokeStyle = style;
    c2d.lineWidth = width;
    tracePath(c2d, g);
    c2d.stroke();
  }
  if (g.head) {
    c2d.beginPath();
    c2d.moveTo(...g.head[0]);
    c2d.lineTo(...g.head[1]);
    c2d.lineTo(...g.head[2]);
    c2d.closePath();
    c2d.strokeStyle = STROKE_HALO;
    c2d.lineWidth = g.headHalo;
    c2d.stroke();
    c2d.fillStyle = ink;
    c2d.fill();
  }
  c2d.restore();
}

const fx = (n) => n.toFixed(1);

/** SVG markup for one stroke in a w×h viewBox, matching drawStroke pixel for pixel. */
export function strokeSvg(stroke, w, h, { className = "", id = "" } = {}) {
  const g = strokeGeometry(stroke, { x: 0, y: 0, w, h });
  if (!g) return "";
  const paint = (color, width) => `stroke="${color}" stroke-width="${fx(width)}" stroke-linecap="round" stroke-linejoin="round" fill="none"`;
  const ink = strokeInk(stroke);
  const layers = [[STROKE_HALO, g.halo], [ink, g.width]];
  let body;
  if (g.tool === "rect") {
    body = layers.map(([c, sw]) => `<rect x="${fx(g.x)}" y="${fx(g.y)}" width="${fx(g.w)}" height="${fx(g.h)}" rx="${fx(g.r)}" ${paint(c, sw)}/>`).join("");
  } else {
    const line = g.tool === "arrow" ? g.shaft : g.points;
    const d = line.map(([x, y], i) => `${i ? "L" : "M"}${fx(x)} ${fx(y)}`).join(" ");
    body = layers.map(([c, sw]) => `<path d="${d}" ${paint(c, sw)}/>`).join("");
    if (g.head) {
      const pts = g.head.map(([x, y]) => `${fx(x)},${fx(y)}`).join(" ");
      body += `<polygon points="${pts}" fill="${ink}" stroke="${STROKE_HALO}" stroke-width="${fx(g.headHalo)}" stroke-linejoin="round" paint-order="stroke"/>`;
    }
  }
  return `<g${className ? ` class="${className}"` : ""}${id ? ` data-stroke-id="${id}"` : ""}>${body}</g>`;
}
