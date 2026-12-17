import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { alignBands, computeBandDiffRatio } from "../../band-align/src/band-align.mjs";
import { computeSsim, computePerceptualHash, comparePerceptualHash, evaluateSmartPass } from "./metrics.mjs";
import { decodePng, encodePng } from "./png.mjs";

const roles = new Set(["button", "link", "textbox", "checkbox", "radio", "combobox", "tab", "menuitem", "dialog", "heading"]);
const states = ["disabled", "expanded", "checked"];
const rank = { high: 3, medium: 2, low: 1 };

function ariaNodes(snapshot) {
  if (!snapshot) return [];
  if (Array.isArray(snapshot)) return snapshot.flatMap(ariaNodes);
  if (typeof snapshot === "object") {
    return [...(snapshot.role ? [snapshot] : []), ...ariaNodes(snapshot.children ?? snapshot.nodes)];
  }
  const nodes = [];
  for (const rawLine of String(snapshot).split(/\r?\n/)) {
    const bullet = rawLine.match(/^\s*-\s+(.*)$/);
    if (!bullet) continue;
    let body = bullet[1].trim();
    const singleQuoted = body.match(/^'((?:[^']|'')*)'(?:\s*:.*)?$/);
    if (singleQuoted) {
      body = singleQuoted[1].replaceAll("''", "'");
    } else {
      const doubleQuoted = body.match(/^"((?:[^"\\]|\\.)*)"(?:\s*:.*)?$/);
      if (doubleQuoted) body = doubleQuoted[1].replace(/\\(["\\])/g, "$1");
    }
    const match = body.match(/^([\w-]+)(?:\s+"((?:[^"\\]|\\.)*)")?/);
    if (!match || match[1] === "text") continue;
    const node = { role: match[1], name: match[2]?.replace(/\\(["\\])/g, "$1") || "" };
    for (const [, key, value] of body.slice(match[0].length).matchAll(/\[(disabled|expanded|checked)(?:=(true|false|mixed))?\]/g)) {
      node[key] = value === "mixed" ? value : value !== "false";
    }
    nodes.push(node);
  }
  return nodes;
}

function ariaFinding(prev, next, detail, severity, before = prev, after = next) {
  const role = prev?.role || next?.role || "";
  return {
    severity, selector: prev?.selector || next?.selector || role, role, name: prev?.name || next?.name || "",
    before: before ?? null, after: after ?? null, detail, bbox: next?.bbox ?? prev?.bbox ?? null,
  };
}

function suppliedFinding(f) {
  const { before, after } = f;
  const old = typeof before === "string" ? ariaNodes(before)[0] : before;
  const current = typeof after === "string" ? ariaNodes(after)[0] : after;
  const detail = f.detail || f.description || f.type || "Accessibility snapshot changed";
  const lost = (old?.name && !current?.name) || (roles.has(old?.role) && !current?.role) ||
    (typeof before === "string" && before && !after) || /(?:lost|missing|removed).*(?:name|role|control)/i.test(detail);
  const severity = lost ? "high" : Object.hasOwn(rank, f.severity) ? f.severity : "medium";
  const result = ariaFinding(old, current, detail, severity, before, after);
  for (const key of ["selector", "role", "name", "bbox"]) if (f[key] != null) result[key] = f[key];
  return result;
}

export function compareAriaSnapshots(beforeAria, afterAria) {
  const supplied = afterAria?.findings ?? afterAria ?? beforeAria;
  if (Array.isArray(supplied) && supplied.some(f => f && (f.severity || f.before !== undefined || f.after !== undefined))) {
    return supplied.filter(Boolean).map(suppliedFinding);
  }
  const before = ariaNodes(beforeAria), after = ariaNodes(afterAria);
  const remaining = new Set(after);
  const pairs = new Map();
  // Reserve exact matches first so removing a sibling cannot rename the rest of the tree.
  for (const key of [n => n.selector, n => !n.selector && JSON.stringify([n.role, n.name || ""]), n => !n.selector && n.role]) {
    const buckets = new Map();
    for (const node of remaining) {
      const id = key(node);
      if (!id) continue;
      if (!buckets.has(id)) buckets.set(id, []);
      buckets.get(id).push(node);
    }
    for (const node of before) {
      if (pairs.has(node)) continue;
      const match = buckets.get(key(node))?.shift();
      if (match) {
        remaining.delete(match);
        pairs.set(node, match);
      }
    }
  }
  const findings = [];
  for (const [index, prev] of before.entries()) {
    const candidate = after[index];
    const next = pairs.get(prev) || (!prev.selector && !candidate?.selector && remaining.has(candidate) ? candidate : null);
    remaining.delete(next);
    if (!next) {
      if (roles.has(prev.role)) findings.push(ariaFinding(prev, null, "Accessible role removed", "high"));
      continue;
    }
    if (prev.role !== next.role) findings.push(ariaFinding(prev, next, "Role changed", roles.has(prev.role) ? "high" : "medium", prev.role, next.role));
    const prevName = (prev.name || "").trim();
    const nextName = (next.name || "").trim();
    if (prevName && !nextName) {
      findings.push(ariaFinding(prev, next, "Lost accessible name", "high", prevName, ""));
    } else if (prevName && nextName && prevName !== nextName && roles.has(prev.role)) {
      const iconOnly = !/[\p{L}\p{N}]/u.test(nextName);
      findings.push(ariaFinding(prev, next, iconOnly ? "Lost descriptive accessible name" : "Accessible name changed", iconOnly ? "high" : "medium", prevName, nextName));
    }
    for (const key of states) {
      const old = prev[key] ?? false, current = next[key] ?? false;
      if (old !== current) findings.push(ariaFinding(prev, next, `State changed: ${key}`, "medium", old, current));
    }
  }
  return findings;
}

function bounds(boxes) {
  if (boxes.some(b => !Number.isFinite(b?.y) || !Number.isFinite(b.height) || b.height < 0)) return null;
  let y = Infinity, bottom = -Infinity, x = Infinity, right = -Infinity;
  for (const box of boxes) {
    y = Math.min(y, box.y);
    bottom = Math.max(bottom, box.y + box.height);
    x = Math.min(x, box.x ?? 0);
    right = Math.max(right, (box.x ?? 0) + (box.width ?? 0));
  }
  return { x, y, width: right - x, height: bottom - y };
}

function summarizeDom(findings) {
  if (findings.length <= 12) return findings;
  const groups = new Map();
  for (const finding of findings) {
    const prefix = finding.region || finding.selector.split(/[ >:[#]/, 1)[0].replace(/[-_]?\d+$/, "");
    const key = JSON.stringify([finding.type, prefix]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(finding);
  }
  return [...groups.values()].map(group => {
    group.sort((a, b) => rank[b.severity] - rank[a.severity]);
    // A body change outside the three examples must still block a verified group.
    return { ...group[0], count: group.length, examples: group.slice(0, 3), bbox: bounds(group.map(f => f.bbox)) };
  });
}

export function compareDomSnapshots(beforeDom, afterDom) {
  const index = dom => new Map((Array.isArray(dom?.elements) ? dom.elements : []).filter(el => el?.path).map(el => [el.path, el]));
  const a = index(beforeDom), b = index(afterDom);
  const findings = [];
  for (const selector of new Set([...a.keys(), ...b.keys()])) {
    const prev = a.get(selector), next = b.get(selector);
    const bbox = bounds([prev, next].filter(Boolean).map(el => el.box));
    const region = next?.region || prev?.region;
    const add = (type, property, before, after, severity = "medium") => {
      findings.push({ type, property, selector, region, severity, before: before ?? null, after: after ?? null, bbox });
    };
    if (!prev || !next) {
      add(prev ? "removed" : "added", "element", prev, next, roles.has(prev?.role) ? "high" : "medium");
      continue;
    }
    for (const key of ["tag", "role", "text", "box"]) {
      if (!isDeepStrictEqual(prev[key], next[key])) add(key === "box" ? "layout_shift" : key + "_changed", key, prev[key], next[key]);
    }
    for (const key of ["color", "backgroundColor", "fontSize", "fontWeight", "opacity"]) {
      const old = prev.styles?.[key], current = next.styles?.[key];
      if (old !== current) add("style_changed", key, old, current);
    }
  }
  return summarizeDom(findings);
}

function regionOf(band) {
  const { y, height } = Array.isArray(band) ? { y: band[0], height: band[1] - band[0] } : band || {};
  if (!Number.isSafeInteger(y) || y < 0 || !Number.isSafeInteger(height) || height <= 0) return null;
  return Array.isArray(band) ? { y, height } : band;
}

function bandHash(a, b, band) {
  const region = regionOf(band);
  if (!region || region.y + region.height > a.height) return null;
  const start = region.y * a.width * 4, end = start + region.height * a.width * 4;
  const before = a.data, after = b.data;
  if (!before.subarray(0, start).equals(after.subarray(0, start)) ||
      !before.subarray(end).equals(after.subarray(end)) ||
      before.subarray(start, end).equals(after.subarray(start, end))) return null;
  return createHash("sha256").update(before.subarray(start, end)).update(after.subarray(start, end)).digest("hex");
}

function insideBand(finding, region, scale = 1) {
  const box = finding.bbox ?? finding.box;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Number.isFinite(box?.y) && Number.isFinite(box.height) && box.height >= 0 &&
    box.y * s >= region.y && (box.y + box.height) * s <= region.y + region.height;
}

export function verifyChromeGroups(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const { id, viewport, browser, policyKey, chromeBandHash: pairHash, ariaFindings, domFindings, scale = 1 } = entry;
    const region = regionOf(entry.chromeBand);
    if (!id || !region || entry.baselineState !== "existing" || entry.unchanged || !pairHash ||
        ariaFindings?.some(f => f.severity !== "low") ||
        domFindings?.some(f => f.severity !== "low" && !insideBand(f, region, scale))) continue;
    const key = JSON.stringify([viewport, browser, policyKey, region.y, region.height, pairHash]);
    if (!groups.has(key)) {
      groups.set(key, {
        id: "chrome-" + createHash("sha256").update(key).digest("hex").slice(0, 16),
        label: "Chrome · " + (viewport?.name || viewport?.width || viewport), viewport, browser, region,
        pairHash, itemIds: [], verified: true,
      });
    }
    const group = groups.get(key);
    if (!group.itemIds.includes(id)) group.itemIds.push(id);
  }
  return [...groups.values()].filter(g => g.itemIds.length >= 2);
}

function image(input) {
  const decoded = typeof input === "string" ? decodePng(readFileSync(input)) :
    input instanceof Uint8Array ? decodePng(input) : input;
  const { width, height, rgba } = decoded || {};
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) ||
      (rgba !== null && (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) || rgba.length !== width * height * 4))) {
    throw new Error("Invalid PNG capture or RGBA dimensions");
  }
  return { width, height, data: rgba && Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength) };
}

function colorDistance(a, i, b, j) {
  if (a[i] === b[j] && a[i + 1] === b[j + 1] && a[i + 2] === b[j + 2] && a[i + 3] === b[j + 3]) return 0;
  const alphaA = a[i + 3] / 255, alphaB = b[j + 3] / 255;
  const r = (a[i] - 255) * alphaA - (b[j] - 255) * alphaB;
  const g = (a[i + 1] - 255) * alphaA - (b[j + 1] - 255) * alphaB;
  const blue = (a[i + 2] - 255) * alphaA - (b[j + 2] - 255) * alphaB;
  const y = 0.29889531 * r + 0.58662247 * g + 0.11448223 * blue;
  const chromaI = 0.59597799 * r - 0.2741761 * g - 0.32180189 * blue;
  const q = 0.21147017 * r - 0.52261711 * g + 0.31114694 * blue;
  return 0.5053 * y * y + 0.299 * chromaI * chromaI + 0.1957 * q * q;
}

function luma(data, i) {
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
}

// Only soften small differences on intermediate tones along a contrasting edge.
function edgeTone(img, x, y) {
  const { width, height, data } = img;
  const center = luma(data, (y * width + x) * 4);
  let dark = false, light = false;
  for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
    for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
      const delta = luma(data, (row * width + col) * 4) - center;
      if (delta < -8) dark = true;
      if (delta > 8) light = true;
    }
  }
  return dark && light;
}

function rawDiff(a, b, width, height, threshold, aaTolerance, generateDiffPng) {
  const overlap = Math.min(a.width, b.width) * Math.min(a.height, b.height);
  const area = a.width * a.height + b.width * b.height - overlap;
  const limit = 35215 * threshold ** 2, edgeLimit = 35215 * Math.min(1, threshold + aaTolerance) ** 2;
  const strongLimit = 35215 * 0.22 * 0.22;
  // Two thin, perpendicular captures can have a disproportionately large bounding rectangle.
  const canvas = generateDiffPng && width * height <= 64_000_000 ? new Uint8Array(width * height * 4) : null;
  const tilesX = Math.ceil(width / 16);
  const strongByTile = new Map();
  let pixels = 0, nonEdgeDiffPixels = 0, strongDiffPixels = 0, strongNonEdgeDiffPixels = 0, maxTileStrongPixels = 0;
  for (let y = 0; y < height; y++) {
    const wa = y < a.height ? a.width : 0, wb = y < b.height ? b.width : 0;
    const rowWidth = Math.max(wa, wb);
    const tileRow = (y >> 4) * tilesX;
    for (let x = 0; x < rowWidth; x++) {
      const i = (y * a.width + x) * 4, j = (y * b.width + x) * 4;
      let changed = x >= wa || x >= wb;
      let isEdge = false;
      let isStrong = changed;
      if (!changed) {
        const distance = colorDistance(a.data, i, b.data, j);
        if (distance > limit) {
          isEdge = edgeTone(a, x, y) && edgeTone(b, x, y);
          changed = distance > edgeLimit || !isEdge;
          isStrong = changed && distance > strongLimit;
        }
      }
      if (changed) {
        pixels++;
        if (!isEdge) nonEdgeDiffPixels++;
        if (isStrong) {
          strongDiffPixels++;
          if (!isEdge) strongNonEdgeDiffPixels++;
          const tileKey = tileRow + (x >> 4);
          const count = (strongByTile.get(tileKey) || 0) + 1;
          strongByTile.set(tileKey, count);
          if (count > maxTileStrongPixels) maxTileStrongPixels = count;
        }
      }
      if (!canvas) continue;
      const k = (y * width + x) * 4;
      if (changed) {
        canvas[k] = 255;
        canvas[k + 1] = 46;
        canvas[k + 2] = 147;
        canvas[k + 3] = 255;
      } else {
        canvas[k] = canvas[k + 1] = canvas[k + 2] = canvas[k + 3] = 0;
      }
    }
  }
  return {
    rawDiffPixels: pixels, rawDiffPct: 100 * pixels / area,
    nonEdgeDiffPixels, strongDiffPixels, strongNonEdgeDiffPixels, maxTileStrongPixels,
    diffPngBuffer: pixels && canvas ? encodePng(width, height, canvas) : null,
  };
}

export function compareVisualPair({
  beforePng, afterPng, beforeAria = null, afterAria = null, beforeDom = null, afterDom = null,
  colorThreshold = 0.1, antiAliasTolerance = 0.12, chromeBand = null, generateDiffPng = true,
  pageErrorsCount = 0, consoleErrorsCount = 0, stable = true,
}) {
  if (![colorThreshold, antiAliasTolerance].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw new RangeError("Color threshold and anti-alias tolerance must be between 0 and 1");
  }
  const a = image(beforePng), b = image(afterPng);
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const sizeMismatch = a.width !== b.width || a.height !== b.height;
  const ariaFindings = compareAriaSnapshots(beforeAria, afterAria);
  const domFindings = compareDomSnapshots(beforeDom, afterDom);
  const result = {
    width, height, beforeWidth: a.width, beforeHeight: a.height, sizeMismatch,
    rawDiffPixels: null, rawDiffPct: null, alignedDiffPct: null, bands: null, diffPngBuffer: null,
    colorThreshold, antiAliasTolerance, totalPixels: a.width * a.height + b.width * b.height -
      Math.min(a.width, b.width) * Math.min(a.height, b.height),
    ssim: null, phashSimilarity: null, beforeHash: null, afterHash: null,
    confidence: null, smartPass: false, smartPassReason: "Unavailable pixels",
    ariaFindings, domFindings, chromeBandHash: null, unchanged: false,
  };
  if (!a.data || !b.data) return result;
  Object.assign(result, rawDiff(a, b, width, height, colorThreshold, antiAliasTolerance, generateDiffPng));
  result.bands = alignBands(a, b);
  const aligned = computeBandDiffRatio(a, b, result.bands);
  result.alignedDiffPct = 100 * aligned.overallDiffRatio;
  result.ssim = computeSsim(a, b);
  result.beforeHash = computePerceptualHash(a);
  result.afterHash = computePerceptualHash(b);
  result.phashSimilarity = comparePerceptualHash(result.beforeHash, result.afterHash).similarity;
  const assessment = evaluateSmartPass({
    ...result, sameDimensions: !sizeMismatch, pageErrorsCount, consoleErrorsCount, stable,
  });
  result.confidence = assessment.score;
  result.smartPass = assessment.smartPass;
  result.smartPassReason = assessment.reason;
  result.status = assessment.verdict;
  if (!sizeMismatch && chromeBand) result.chromeBandHash = bandHash(a, b, chromeBand);
  result.unchanged = !sizeMismatch && result.rawDiffPixels === 0 &&
    ariaFindings.every(f => f.severity === "low") && domFindings.every(f => f.severity === "low");
  return result;
}
