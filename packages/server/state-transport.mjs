import crypto from "node:crypto";

// Compact HTTP transport projection for large bundles (defers bulky band slices & nested DOM style dumps)
// while keeping small bundles and all core/CLI contracts unchanged.

const DEFER_BUNDLE_ITEM_THRESHOLD = 16;
const DEFER_BANDS_SLICE_THRESHOLD = 48;

function summarizeDomValue(val) {
  if (val === null || val === undefined) return val ?? null;
  if (typeof val !== "object") {
    const s = String(val);
    return s.length > 180 ? s.slice(0, 177) + "..." : s;
  }
  if (Array.isArray(val)) return `[${val.length}]`;
  const parts = [];
  if (typeof val.tag === "string" && val.tag) parts.push(`<${val.tag}>`);
  if (typeof val.name === "string" && val.name.trim()) parts.push(val.name.trim().slice(0, 80));
  else if (typeof val.text === "string" && val.text.trim()) parts.push(val.text.trim().slice(0, 80));
  else if (typeof val.path === "string" && val.path.trim()) parts.push(val.path.trim().slice(0, 100));
  return parts.length ? parts.join(" ") : "{...}";
}

function compactDomFinding(df) {
  if (!df || typeof df !== "object") return df;
  const hasHeavy = Array.isArray(df.examples) ||
    (df.before && typeof df.before === "object") ||
    (df.after && typeof df.after === "object");
  if (!hasHeavy) return df;
  const out = {};
  for (const key of ["type", "property", "selector", "severity", "bbox", "count"]) {
    if (df[key] !== undefined) out[key] = df[key];
  }
  if (df.before !== undefined) out.before = summarizeDomValue(df.before);
  if (df.after !== undefined) out.after = summarizeDomValue(df.after);
  return out;
}

function compactEval(ev, deferLarge) {
  if (!ev || typeof ev !== "object") return ev;
  if (!deferLarge) return ev;
  const domFindings = Array.isArray(ev.domFindings) ? ev.domFindings : null;
  if (!domFindings || !domFindings.length) return ev;
  let changed = false;
  const nextDom = domFindings.map((df) => {
    const c = compactDomFinding(df);
    if (c !== df) changed = true;
    return c;
  });
  if (!changed) return ev;
  return { ...ev, domFindings: nextDom, detailDeferred: true };
}

function compactBands(bands, deferLarge) {
  if (!bands || typeof bands !== "object" || !Array.isArray(bands.bands) || !bands.bands.length) {
    return bands;
  }
  if (!deferLarge && bands.bands.length <= DEFER_BANDS_SLICE_THRESHOLD) return bands;
  const anchoredCount = bands.bands.filter((b) => ["matched", "anchored"].includes(String(b?.type ?? b?.kind))).length;
  const detailHash = crypto.createHash("sha256").update(JSON.stringify(bands)).digest("hex").slice(0, 12);
  const out = {
    version: bands.version,
    bandCount: bands.bands.length,
    anchoredCount,
    detailHash,
    deferred: true,
  };
  for (const key of [
    "heightA", "heightB", "beforeHeight", "afterHeight",
    "virtualCanvasHeight", "netDeltaHeight", "totalDeltaY",
    "matchedRatio", "eliminatedFalseDiffRatio",
  ]) {
    if (bands[key] !== undefined) out[key] = bands[key];
  }
  return out;
}

function compactItem(item, deferLarge) {
  let next = item;
  const ensureCopy = () => {
    if (next === item) next = { ...item };
    return next;
  };
  if (item.bands) {
    const b = compactBands(item.bands, deferLarge);
    if (b !== item.bands) ensureCopy().bands = b;
  }
  if (item.eval) {
    const e = compactEval(item.eval, deferLarge);
    if (e !== item.eval) ensureCopy().eval = e;
  }
  if (Array.isArray(item.variants) && item.variants.length) {
    let vChanged = false;
    const nextVars = item.variants.map((v) => {
      if (!v || typeof v !== "object") return v;
      const b = v.bands ? compactBands(v.bands, deferLarge) : v.bands;
      const e = v.eval ? compactEval(v.eval, deferLarge) : v.eval;
      if (b === v.bands && e === v.eval) return v;
      vChanged = true;
      return { ...v, ...(b !== undefined ? { bands: b } : {}), ...(e !== undefined ? { eval: e } : {}) };
    });
    if (vChanged) ensureCopy().variants = nextVars;
  }
  return next;
}

export function compactBundleForTransport(bundle) {
  if (!bundle || !Array.isArray(bundle.items) || !bundle.items.length) return bundle;
  const deferLarge = bundle.items.length > DEFER_BUNDLE_ITEM_THRESHOLD;
  let changed = false;
  const items = bundle.items.map((item) => {
    const c = compactItem(item, deferLarge);
    if (c !== item) changed = true;
    return c;
  });
  return changed ? { ...bundle, items } : bundle;
}
