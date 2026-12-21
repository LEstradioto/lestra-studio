import { filterByBucket, isInvalidCapture } from "../../core/buckets.mjs";
import { itemScopeKey, arenaHideElimByKey, isBlindVlmHidden, itemArenaState, variantDisplayLabel } from "./arena-state.mjs";
import { formatDecimal, getLang, t as tr } from "../../core/i18n.mjs";
// Design review model: bundles, the filtered queue, the current item, its images and eval signal.
/* ───────── Design Carrossel (<eyeball-inspector> 120fps) ───────── */
import { apiUrl, currentProject, ui } from "../../core/context.mjs";

export { isInvalidCapture };

export function activeViewedVariant(item, proj = currentProject(), bundle = null) {
  if (!item) return null;
  const b = bundle || proj?.bundles?.find((x) => x.id === ui.bundleId) || proj?.bundles?.[0] || null;
  const key = itemScopeKey(proj, b, item);
  const local = ui.viewedVariantByItem[key];
  const vs = Array.isArray(item.variants) ? item.variants : [];
  const arena = vs.length > 1 ? itemArenaState(b, item, proj) : null;
  const hideElim = Boolean(arena && arena.eliminated.size > 0 && arenaHideElimByKey.get(key));
  const firstLive = () => {
    if (!arena || arena.eliminated.size === 0 || arena.eliminated.size >= vs.length) return null;
    if (arena.favorite && !arena.eliminated.has(arena.favorite)) return arena.favorite;
    return vs.find((v) => !arena.eliminated.has(v.id))?.id || null;
  };
  if (local) {
    if (local === "before" && item.beforeImage) return "before";
    if (!vs.length && local === "A") return "A";
    if (vs.some((v) => v.id === local)) {
      if (hideElim && arena.eliminated.has(local)) {
        const live = firstLive();
        if (live) {
          ui.viewedVariantByItem[key] = live;
          return live;
        }
      }
      return local;
    }
    delete ui.viewedVariantByItem[key];
  }
  const fallback = item.selectedVariant && (!vs.length || vs.some((v) => v.id === item.selectedVariant))
    ? item.selectedVariant
    : vs[0]?.id || null;
  if (arena && fallback && arena.eliminated.has(fallback) && (hideElim || item.decision === "pending")) {
    const live = firstLive();
    if (live) return live;
  }
  return fallback;
}

export const PREV_ROUND_SLOT = "__prev_round__";

export function prevRoundLabelFor(item) {
  if (!item?.previousRoundImage) return "";
  const pr = Number(item.previousRound) || Math.max(1, Number(item.round || 2) - 1);
  return `r${pr}`;
}

export function activeAnchorId(item, proj = currentProject(), bundle = null) {
  if (!item) return "before";
  const b = bundle || proj?.bundles?.find((x) => x.id === ui.bundleId) || proj?.bundles?.[0] || null;
  const key = itemScopeKey(proj, b, item);
  const saved = ui.anchorByItem[key];
  const defaultAnchor = item.beforeImage ? "before" : (item.previousRoundImage ? PREV_ROUND_SLOT : "before");
  if (!saved) return defaultAnchor;
  if (saved === "before") return item.beforeImage ? "before" : defaultAnchor;
  if (saved === PREV_ROUND_SLOT) {
    if (item.previousRoundImage) return PREV_ROUND_SLOT;
    delete ui.anchorByItem[key];
    return defaultAnchor;
  }
  const vs = Array.isArray(item.variants) ? item.variants : [];
  if (vs.some((v) => v.id === saved)) return saved;
  delete ui.anchorByItem[key];
  return defaultAnchor;
}

function currentDesignBundle(proj = currentProject()) {
  return proj?.bundles?.find((x) => x.id === ui.bundleId) || proj?.bundles?.[0] || null;
}

export function itemEvalData(item, proj = currentProject(), bundle = null) {
  if (!item) return { evalMeta: null, bands: null };
  const vid = activeViewedVariant(item, proj, bundle);
  const v = item.variants?.find((x) => x.id === vid);
  return {
    evalMeta: v?.eval || item.eval || null,
    bands: v?.bands || item.bands || null,
  };
}

const evalSignalCache = new WeakMap();

export function invalidateEvalSignalCache(item) {
  if (item && typeof item === "object") evalSignalCache.delete(item);
}

export function buildEvalSignal(item, proj = currentProject(), bundle = null) {
  if (!item) return { severity: "ok", alertsCount: 0, evaluating: false, parts: [], findings: [], fullText: "" };
  const activeBundle = bundle || currentDesignBundle(proj);
  const viewedId = activeViewedVariant(item, proj, activeBundle) || "";
  const hideVlmForBlind = isBlindVlmHidden(activeBundle, item, proj);
  const cacheKey = `${activeBundle?.id || ""}|${activeBundle?.kind || ""}|${getLang()}|${viewedId}|${hideVlmForBlind ? 1 : 0}`;
  let byKey = evalSignalCache.get(item);
  if (byKey?.has(cacheKey)) return byKey.get(cacheKey);
  const isRegression = activeBundle?.kind === "regression";
  const { evalMeta, bands } = itemEvalData(item, proj, activeBundle);
  const findings = [];
  let alertsCount = 0;
  let severity = "ok";

  const bump = (lvl) => {
    alertsCount += 1;
    if (lvl === "fail") severity = "fail";
    else if (severity !== "fail") severity = "warn";
  };

  const mapSeverity = (raw) => {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "high" || s === "critical" || s === "fail" || s === "error") return "fail";
    if (s === "medium" || s === "warn" || s === "warning") return "warn";
    return "pass";
  };

  const scores = evalMeta?.scores || null;
  const rawRubrics = evalMeta?.rubrics;
  const rubricList = [];
  if (Array.isArray(rawRubrics)) {
    for (const r of rawRubrics) {
      if (!r || typeof r !== "object") continue;
      const name = String(r.name || r.label || r.id || tr("criterion"));
      const score = r.score !== undefined && r.score !== null && Number.isFinite(Number(r.score))
        ? Number(r.score)
        : typeof r.pass === "boolean"
          ? (r.pass ? 1 : 0)
          : 1;
      const note = typeof r.detail === "string" ? r.detail : typeof r.note === "string" ? r.note : "";
      const bbox = r.bbox || null;
      rubricList.push({ name, score, pass: typeof r.pass === "boolean" ? r.pass : score >= 0.7, note, bbox });
    }
  } else if (rawRubrics && typeof rawRubrics === "object") {
    for (const [k, r] of Object.entries(rawRubrics)) {
      if (r === null || r === undefined) continue;
      if (typeof r === "object") {
        const score = r.score !== undefined && r.score !== null && Number.isFinite(Number(r.score))
          ? Number(r.score)
          : typeof r.pass === "boolean"
            ? (r.pass ? 1 : 0)
            : 1;
        rubricList.push({
          name: String(r.name || k),
          score,
          pass: typeof r.pass === "boolean" ? r.pass : score >= 0.7,
          note: typeof r.detail === "string" ? r.detail : typeof r.note === "string" ? r.note : "",
          bbox: r.bbox || null,
        });
      } else if (typeof r === "boolean") {
        rubricList.push({ name: k, score: r ? 1 : 0, pass: r, note: "", bbox: null });
      } else if (Number.isFinite(Number(r))) {
        const score = Number(r);
        rubricList.push({ name: k, score, pass: score >= 0.7, note: "", bbox: null });
      }
    }
  }

  const vlm = evalMeta?.vlmSummary || null;
  const domFindings = Array.isArray(evalMeta?.domFindings) ? evalMeta.domFindings : [];
  const ariaFindings = Array.isArray(evalMeta?.ariaFindings) ? evalMeta.ariaFindings : [];
  const evalBoxes = Array.isArray(evalMeta?.boxes) ? evalMeta.boxes : [];
  const evalStatus = String(evalMeta?.status || scores?.verdict || "").toLowerCase();
  const evaluating = evalStatus === "pending" || evalStatus === "running";

  const monoSegments = [];
  const journey = item.journey && typeof item.journey === "object" ? item.journey : null;
  const journeyStepError = typeof journey?.stepError === "string" ? journey.stepError.trim() : "";
  if (journey && journeyStepError) {
    const stepIdx = Number.isFinite(Number(journey.stepIndex)) ? Number(journey.stepIndex) : 1;
    const stepCnt = Number.isFinite(Number(journey.stepCount)) ? Number(journey.stepCount) : stepIdx;
    bump("fail");
    findings.push({
      glyph: "✕",
      kind: "fail",
      criterion: tr("step", { stepIdx, stepCnt }),
      evidence: journeyStepError,
      bbox: null,
      isVlm: false,
    });
  }
  const baselineState = String(item.baselineState || "").trim().toLowerCase();
  if (baselineState === "capture_error" || baselineState === "missing") {
    bump("fail");
    findings.push({
      glyph: "✕",
      kind: "fail",
      criterion: baselineState === "missing" ? tr("missingCapture") : tr("captureFailed"),
      evidence: String(item.captureError || tr("recaptureBeforeApproval")),
      bbox: null,
      isVlm: false,
    });
  } else if (baselineState === "new") {
    monoSegments.push(tr("firstReference"));
  }

  const rawDiffPct = evalMeta?.diffPct ?? scores?.pixelDiffPct;
  if (rawDiffPct !== undefined && rawDiffPct !== null && Number.isFinite(Number(rawDiffPct))) {
    const pct = Number(rawDiffPct);
    if (pct === 0) {
      if (isRegression) {
        monoSegments.push(tr("unchanged"));
      } else {
        monoSegments.push(tr("noVisibleDifference"));
        bump("warn");
        findings.push({ glyph: "!", kind: "warn", criterion: "Δ 0%", evidence: tr("noVisibleDifferenceBetweenBeforeAndAfter"), bbox: null, isVlm: false });
      }
    } else if (pct > 0 && pct < 0.1) {
      monoSegments.push(`Δ <${formatDecimal(0.1)}%`);
    } else {
      const formatted = formatDecimal(pct);
      monoSegments.push(`Δ ${formatted}%`);
    }
  }

  const bandDelta = Number(bands?.totalDeltaY ?? bands?.netDeltaHeight ?? 0) || 0;
  if (bands && Math.abs(bandDelta) >= 4) {
    const d = Math.round(bandDelta);
    monoSegments.push(tr("aligned", { value: d > 0 ? `+${d}px` : `−${Math.abs(d)}px` }));
  }

  if (rubricList.length && !hideVlmForBlind) {
    const passed = rubricList.filter((r) => r.pass).length;
    monoSegments.push(`${passed}/${rubricList.length}`);
    for (const r of rubricList) {
      const ok = r.pass;
      if (!ok) bump(r.score < 0.4 ? "fail" : "warn");
      findings.push({
        glyph: ok ? "✓" : r.score < 0.4 ? "✕" : "!",
        kind: ok ? "pass" : r.score < 0.4 ? "fail" : "warn",
        criterion: r.name,
        evidence: r.note || `${Math.round(r.score * 100)}%`,
        bbox: r.bbox,
        isVlm: false,
      });
    }
  }

  for (const df of domFindings) {
    if (!df || typeof df !== "object") continue;
    const kind = mapSeverity(df.severity);
    if (kind !== "pass") bump(kind);
    findings.push({
      glyph: kind === "fail" ? "✕" : kind === "warn" ? "!" : "·",
      kind,
      criterion: df.selector || df.type || "DOM",
      evidence: df.property ? `${df.property}: ${df.before ?? ""} → ${df.after ?? ""}` : String(df.type || ""),
      bbox: df.bbox || null,
      isVlm: false,
    });
  }

  for (const f of ariaFindings) {
    if (!f || typeof f !== "object") continue;
    const kind = mapSeverity(f.severity);
    if (kind !== "pass") bump(kind);
    findings.push({
      glyph: kind === "fail" ? "✕" : kind === "warn" ? "!" : "·",
      kind,
      criterion: String(f.name || f.role || f.selector || tr("accessibilityAria")),
      evidence: String(f.detail || (f.before || f.after ? `${f.before ?? "·"} → ${f.after ?? "·"}` : tr("ariaRegression"))),
      bbox: f.bbox || null,
      isVlm: false,
    });
  }

  for (let i = 0; i < evalBoxes.length; i++) {
    const bx = evalBoxes[i];
    if (!bx || typeof bx !== "object") continue;
    const bw = Number(bx.width ?? bx.w ?? 0);
    const bh = Number(bx.height ?? bx.h ?? 0);
    if (bw <= 0 || bh <= 0) continue;
    const normBbox = { x: Number(bx.x || 0), y: Number(bx.y || 0), width: bw, height: bh };
    const sev = String(bx.severity || "").toLowerCase();
    const kind = sev === "high" || sev === "critical" || sev === "fail" || sev === "error" ? "fail" : sev === "low" || sev === "pass" ? "pass" : "warn";
    if (kind !== "pass") bump(kind);
    findings.push({
      glyph: kind === "fail" ? "✕" : kind === "warn" ? "!" : "·",
      kind,
      criterion: String(bx.label || bx.selector || tr("region", { value: i + 1 })),
      evidence: String(bx.detail || bx.note || `${Math.round(bw)}×${Math.round(bh)}`),
      bbox: normBbox,
      isVlm: false,
    });
  }

  let vlmNote = "";
  const evalSummaryText = typeof evalMeta?.summary === "string" ? evalMeta.summary.trim() : "";
  const vlmCritiqueText = typeof vlm?.critique === "string" ? vlm.critique.trim() : "";
  const captureSt = String(evalMeta?.captureStatus || "").toLowerCase();
  const isDeterministicSummary = Boolean(
    evalSummaryText &&
    !vlmCritiqueText &&
    (evalSummaryText === journeyStepError || captureSt === "capture_error" || captureSt === "corrupt_png" || captureSt === "step_error")
  );
  const rawSummary = !hideVlmForBlind
    ? (vlmCritiqueText || (!isDeterministicSummary ? evalSummaryText : ""))
    : "";
  if (rawSummary) {
    vlmNote = rawSummary;
    const rec = String(vlm?.recommendation || evalStatus || "").toLowerCase();
    const isFail = rec === "reject" || rec === "fail" || rec === "error";
    const isWarn = rec === "review" || rec === "warn" || rec === "warning";
    if (isFail) bump("fail");
    else if (isWarn) bump("warn");
    findings.push({
      glyph: isFail ? "✕" : isWarn ? "!" : "✓",
      kind: isFail ? "fail" : isWarn ? "warn" : "pass",
      criterion: tr("aiReview"),
      evidence: vlmNote,
      bbox: null,
      isVlm: true,
    });
  }

  if (!hideVlmForBlind) {
    if ((evalStatus === "fail" || evalStatus === "error" || evalStatus === "rejected") && severity !== "fail") bump("fail");
    else if ((evalStatus === "warn" || evalStatus === "warning" || evalStatus === "review") && alertsCount === 0) bump("warn");
  }

  const lead = [item.id, item.surface].filter(Boolean).join(" · ");
  const monoText = monoSegments.join(" · ");
  const shortVlm = vlmNote ? tr("aiSummary", { first: vlmNote.slice(0, 44), second: vlmNote.length > 44 ? "…" : "" }) : "";
  const fullText = [lead, evaluating ? tr("evaluating") : monoText, shortVlm].filter(Boolean).join(" · ");

  const result = { severity, alertsCount, evaluating, lead, monoText, shortVlm, findings, fullText };
  if (!byKey) {
    byKey = new Map();
    evalSignalCache.set(item, byKey);
  }
  byKey.set(cacheKey, result);
  return result;
}

export function itemHasAlerts(item, proj = currentProject(), bundle = null) {
  return buildEvalSignal(item, proj, bundle).alertsCount > 0;
}

export function formatBundleDisplay(bundle, proj = currentProject()) {
  const raw = String(bundle?.title || bundle?.id || tr("review")).trim();
  let cleaned = raw;
  if (proj?.name) {
    const escaped = proj.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const compact = proj.name.replace(/\s+/g, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    cleaned = cleaned.replace(new RegExp(`^(?:${escaped}|${compact})\\s*[·:\\p{Dash_Punctuation}]\\s*`, "iu"), "").trim();
  }
  const prMatch = cleaned.match(/\bPR\s*#\d+\b/i);
  const prTag = prMatch ? prMatch[0].toUpperCase().replace(/\s+/, " ") : "";
  cleaned = cleaned
    .replace(/\(\s*PR\s*#\d+\s*\)/gi, "")
    .replace(/\(\s*Antes\s+vs\s+Depois\s*\)/gi, "")
    .replace(/\(\s*para aprovação ANTES de gravar\s*\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  const displayTitle = cleaned || raw;
  const shortTitle = displayTitle.split(/\s*[·\p{Dash_Punctuation}]\s*/u)[0].trim() || displayTitle;
  return { raw, displayTitle, shortTitle, prTag };
}

export function sortedBundles(proj) {
  const bundles = proj?.bundles || [];
  const pending = [];
  const done = [];
  for (const b of bundles) {
    const pCount = (b.counts?.pending || 0) + (b.technicalPolish?.length && !b.technicalPolishApproved ? 1 : 0);
    if (pCount > 0) pending.push(b);
    else done.push(b);
  }
  return [...pending, ...done];
}

export function usefulSurfacesForBundle(bundle) {
  const surfaces = bundle?.surfaces || [];
  const itemCount = bundle?.items?.length || 0;
  if (surfaces.length <= 1 || surfaces.length > 8) return [];
  if (itemCount > 0 && surfaces.length >= Math.ceil(itemCount / 2)) return [];
  return surfaces;
}

export function buildTechPolishItem(bundle) {
  if (!bundle?.technicalPolish?.length) return null;
  const n = bundle.technicalPolish.length;
  return {
    id: "__technical_polish__",
    isTechnicalPolish: true,
    title: tr("technicalPolishNonvisualChange", { first: n, second: n > 1 ? "s" : "" }),
    surface: tr("technicalPolish"),
    rationale: tr("technicalPolishDescription"),
    decision: bundle.technicalPolishApproved ? "approved" : "pending",
    technicalPolish: bundle.technicalPolish,
    technicalPolishApproved: Boolean(bundle.technicalPolishApproved),
  };
}

export function allQueueItems(bundle) {
  const base = [...(bundle?.items || [])];
  const tech = buildTechPolishItem(bundle);
  if (tech) base.push(tech);
  return base;
}

export function filteredItems(bundle, proj = currentProject()) {
  let scoped = allQueueItems(bundle);
  if (ui.filter.surface !== "all") scoped = scoped.filter((i) => i.surface === ui.filter.surface);
  const filtered = filterByBucket("design", scoped, ui.bucketFilter.design, { proj, bundle, hasAlerts: itemHasAlerts });
  const pin = ui.pinnedInFilter.design;
  if (pin && pin.projId === proj?.id && pin.bundleId === bundle?.id && !filtered.some((i) => i.id === pin.itemId)) {
    const kept = scoped.find((i) => i.id === pin.itemId);
    if (kept) {
      const keptSet = new Set(filtered.map((i) => i.id));
      keptSet.add(kept.id);
      return scoped.filter((i) => keptSet.has(i.id));
    }
  }
  return filtered;
}

export function itemVersionToken(item) {
  const raw = item?.pairHash;
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "");
  return cleaned.length >= 4 ? cleaned.slice(0, 16) : "";
}

export function assetUrl(proj, bundle, rel, { v = "", thumb = 0 } = {}) {
  if (!rel) return "";
  const base = apiUrl(`/media/${encodeURIComponent(proj.id)}/bundles/${encodeURIComponent(bundle.id)}/${rel.split("/").map(encodeURIComponent).join("/")}`);
  const params = new URLSearchParams();
  if (v) params.set("v", v);
  if (thumb && Number.isFinite(Number(thumb)) && Number(thumb) > 0) params.set("thumb", String(Math.round(Number(thumb))));
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function resolvePreviewUrl(proj, bundle, rawHtml, rawUrl) {
  if (rawHtml) return assetUrl(proj, bundle, rawHtml);
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (s.startsWith("/")) return apiUrl(s);
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {}
  return "";
}

export function itemImages(proj, bundle, item) {
  const viewed = activeViewedVariant(item, proj, bundle);
  const variant = item?.variants?.find((v) => v.id === viewed) || item?.variants?.[0] || null;
  const v = itemVersionToken(item);
  const before = assetUrl(proj, bundle, item?.beforeImage, { v });
  const previousRoundImage = assetUrl(proj, bundle, item?.previousRoundImage, { v });
  const previousRoundLabel = prevRoundLabelFor(item);
  const anchorId = activeAnchorId(item, proj, bundle);
  const activeRef = anchorId === PREV_ROUND_SLOT && previousRoundImage ? previousRoundImage : before;
  const after = assetUrl(proj, bundle, variant?.afterImage || item?.afterImage, { v });
  const diff = assetUrl(proj, bundle, variant?.diffImage || item?.diffImage, { v });
  const previewUrl = resolvePreviewUrl(
    proj,
    bundle,
    variant?.previewHtml || item?.previewHtml,
    variant?.previewUrl || item?.previewUrl
  );
  const rawVp = String(variant?.previewViewport || item?.previewViewport || "").trim().toLowerCase();
  const previewViewport = ["fit", "desktop", "tablet", "mobile"].includes(rawVp) ? rawVp : "fit";
  return {
    variant,
    before,
    previousRoundImage,
    previousRoundLabel,
    activeRef,
    after,
    diff,
    previewUrl,
    previewViewport,
    hasImage: Boolean(before || after || previousRoundImage),
    hasPreview: Boolean(previewUrl),
  };
}

export function designModel(proj) {
  const bundles = proj.bundles || [];
  const bundle = bundles.find((b) => b.id === ui.bundleId) || bundles[0] || null;
  if (!bundle) return { bundles };
  ui.bundleId = bundle.id;
  const items = filteredItems(bundle, proj);
  if (ui.designIdx >= items.length) ui.designIdx = Math.max(0, items.length - 1);
  const item = items[ui.designIdx] || null;
  const imgs = itemImages(proj, bundle, item);
  const anns = item ? (proj.annotations || []).filter((a) => a.targetType === "bundle_item" && a.targetId === item.id && a.bundleId === bundle.id) : [];
  const evalSignal = buildEvalSignal(item, proj, bundle);
  const hasRef = Boolean(imgs.before || imgs.previousRoundImage || (item && activeAnchorId(item, proj, bundle) !== "before"));
  const effectiveShow = hasRef && ui.show === "before" ? "before" : "after";
  const hasPair = Boolean((imgs.before || imgs.previousRoundImage) && imgs.after);
  return { bundles, bundle, items, item, anns, evalSignal, ...imgs, hasPair, effectiveShow };
}

export function buildInspectorItemPayload(proj, m) {
  const { bundle, item, anns } = m;
  if (!item) return null;
  const pins = anns.filter((a) => a.pin).map((a) => ({ id: a.id, x: a.pin.x, y: a.pin.y, text: a.text }));
  const arena = itemArenaState(bundle, item, proj);
  const blind = Boolean(arena?.blind);
  const scopeKey = itemScopeKey(proj, bundle, item);
  const hideEliminated = Boolean(arena && arena.eliminated.size > 0 && arenaHideElimByKey.get(scopeKey));
  const ver = itemVersionToken(item);
  return {
    id: scopeKey,
    itemId: item.id,
    title: item.title,
    beforeUrl: assetUrl(proj, bundle, item.beforeImage, { v: ver }),
    previousRoundUrl: assetUrl(proj, bundle, item.previousRoundImage, { v: ver }),
    previousRoundLabel: prevRoundLabelFor(item),
    afterUrl: assetUrl(proj, bundle, item.afterImage || item.variants?.[0]?.afterImage, { v: ver }),
    diffUrl: assetUrl(proj, bundle, item.diffImage, { v: ver }),
    variants: (item.variants || []).map((v, idx) => ({
      id: v.id,
      label: blind ? tr("proposal", { value: idx + 1 }) : (v.label || v.id),
      ...(arena ? {
        displayLabel: variantDisplayLabel(item, v, idx, blind),
        favorite: arena.favorite === v.id,
        eliminated: arena.eliminated.has(v.id),
      } : {}),
      url: assetUrl(proj, bundle, v.afterImage, { v: ver }),
      diffUrl: assetUrl(proj, bundle, v.diffImage, { v: ver }),
      bands: v.bands || null,
      eval: v.eval || null,
    })),
    ...(arena ? { arenaHideEliminated: hideEliminated } : {}),
    dimensions: item.dimensions || null,
    bands: item.bands || null,
    cuts: item.cuts || null,
    pins,
    pendingPin: ui.pendingPin,
    selectedVariant: activeViewedVariant(item, proj, bundle),
    anchorId: activeAnchorId(item, proj, bundle),
    eval: item.eval || null,
  };
}
