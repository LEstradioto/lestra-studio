export function buildRunDiagnostics(items, chromeGroups) {
  const byStatus = {};
  const errorRoutes = [];
  const unstableIds = [];
  const runtimeErrorIds = [];
  const suspectedNoiseIds = [];
  const smartPassIds = [];
  let newBaselinesCount = 0;

  for (const item of items) {
    const ev = item.eval || {};
    if (item.baselineState === "capture_error") {
      const status = String(ev.captureStatus || "capture_error");
      byStatus[status] = (byStatus[status] || 0) + 1;
      errorRoutes.push({
        id: item.id,
        ...(item.path ? { path: item.path } : {}),
        title: item.title || item.id,
        captureStatus: status,
        httpStatus: ev.httpStatus ?? null,
        summary: ev.summary || "",
      });
      continue;
    }
    if (item.baselineState === "new") newBaselinesCount++;
    if (ev.stable === false) unstableIds.push(item.id);
    if ((ev.pageErrorsCount || 0) > 0 || (ev.consoleErrorsCount || 0) > 0) runtimeErrorIds.push(item.id);
    if (ev.smartPass === true) smartPassIds.push(item.id);

    const hasBlockingFindings =
      (Array.isArray(ev.ariaFindings) && ev.ariaFindings.some((f) => !/^(low|info|pass)$/i.test(String(f?.severity ?? "medium")))) ||
      (Array.isArray(ev.domFindings) && ev.domFindings.some((f) => !/^(low|info|pass)$/i.test(String(f?.severity ?? "medium"))));
    const sameDims = Boolean(
      item.dimensions?.before && item.dimensions?.after &&
      item.dimensions.before.w === item.dimensions.after.w &&
      item.dimensions.before.h === item.dimensions.after.h
    );
    if (
      item.baselineState === "existing" &&
      Number.isFinite(ev.rawDiffPct) && ev.rawDiffPct > 0 &&
      sameDims && !hasBlockingFindings &&
      !(ev.pageErrorsCount || 0) && !(ev.consoleErrorsCount || 0) &&
      Number.isFinite(ev.ssim) && ev.ssim >= 0.99
    ) {
      suspectedNoiseIds.push(item.id);
    }
  }

  const calibrationHints = [];
  if (byStatus.blank_page > 0) {
    calibrationHints.push("Review blank_page routes: exclude redirect/empty routes or set allowBlank: true for intentional embed-only pages.");
  }
  if (byStatus.http_error > 0) {
    calibrationHints.push("Review http_error routes: fix failing routes or set expectStatus for intentional non-2xx responses (for example 429 or 404).");
  }
  if (unstableIds.length > 0) {
    calibrationHints.push("Stabilize unstable captures before tuning thresholds: block noisy third-party scripts (blockUrls), hide animations/widgets (hideSelectors), or increase waitMs/fontWaitMs.");
  }
  if (suspectedNoiseIds.length > 0) {
    calibrationHints.push("Inspect suspectedNoiseIds (high SSIM with zero DOM/ARIA changes): fix root causes such as async font loading (fontWaitMs/waitUntil) or dynamic widgets, and keep colorThreshold <= 0.12 and antiAliasTolerance <= 0.15.");
  }
  if (runtimeErrorIds.length > 0) {
    calibrationHints.push("Investigate page/console runtime errors before recommending batch approvals.");
  }

  return {
    captureErrors: {
      total: errorRoutes.length,
      byStatus,
      routes: errorRoutes.slice(0, 50),
      truncated: errorRoutes.length > 50,
    },
    unstableCount: unstableIds.length,
    unstableIds: unstableIds.slice(0, 25),
    runtimeErrorCount: runtimeErrorIds.length,
    runtimeErrorIds: runtimeErrorIds.slice(0, 25),
    suspectedNoiseCount: suspectedNoiseIds.length,
    suspectedNoiseIds: suspectedNoiseIds.slice(0, 25),
    smartPassCount: smartPassIds.length,
    smartPassIds: smartPassIds.slice(0, 25),
    newBaselinesCount,
    verifiedGroupsCount: chromeGroups.length,
    calibrationHints,
  };
}

export function engineAssessment(items) {
  const recommendations = [];
  function add(kind, label, rationale, group) {
    if (group.length) recommendations.push({
      id: kind, kind, label, verdict: "approve", rationale, source: "engine", itemIds: group.map(i => i.id),
    });
  }
  add("new_baselines", "New baselines", "Stable HTTP 2xx captures with no page or console errors.",
    items.filter(({ baselineState, eval: ev }) => baselineState === "new" && ev.stable &&
      ev.httpStatus >= 200 && ev.httpStatus < 300 && !ev.consoleErrorsCount && !ev.pageErrorsCount));
  add("smart_pass", "Smart Pass", "Subtle edge/anti-aliasing drift with high SSIM and no DOM, ARIA, or runtime errors.",
    items.filter(({ eval: ev }) => ev.smartPass === true && ev.stable && !ev.consoleErrorsCount && !ev.pageErrorsCount));
  if (!recommendations.length) return;
  return {
    source: "engine", recommendations,
    summary: recommendations.map(r => r.itemIds.length + " " + r.label).join(", "),
  };
}
