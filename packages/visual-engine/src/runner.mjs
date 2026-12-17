import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PROJECTS_DIR,
  buildStudioUrls,
  ensureDir,
  readJsonSafe,
  slugify,
  writeJsonAtomic,
} from "../../core/storage.mjs";
import { mergeAgentAssessment } from "../../core/bundles-schema.mjs";
import { importBundle } from "../../core/bundles.mjs";
import {
  captureScenarioEntry,
  loadVisualConfig,
  readPngDimensions,
  resolvePlaywright,
} from "./capture.mjs";

const PRODUCER_NAME = "visual-engine";
const PRODUCER_VERSION = "0.1.2";

async function loadCompareDeps(deps) {
  if (deps?.compareVisualPair && deps?.verifyChromeGroups) {
    return {
      compareVisualPair: deps.compareVisualPair,
      verifyChromeGroups: deps.verifyChromeGroups,
    };
  }
  const mod = await import("./compare.mjs");
  return {
    compareVisualPair: deps?.compareVisualPair || mod.compareVisualPair,
    verifyChromeGroups: deps?.verifyChromeGroups || mod.verifyChromeGroups,
  };
}

function applyScenarioFilter(entries, scenarioFilter) {
  if (!scenarioFilter) return entries;
  if (typeof scenarioFilter === "function") {
    return entries.filter((entry) => scenarioFilter(entry));
  }
  if (scenarioFilter instanceof RegExp) {
    return entries.filter((entry) => scenarioFilter.test(entry.scenarioId) || scenarioFilter.test(entry.id));
  }
  const tokens = Array.isArray(scenarioFilter)
    ? scenarioFilter.map((t) => String(t).trim()).filter(Boolean)
    : String(scenarioFilter)
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
  if (!tokens.length) return entries;
  const set = new Set(tokens);
  return entries.filter(
    (entry) => set.has(entry.scenarioId) || set.has(entry.scenarioSlug) || set.has(entry.id)
  );
}

function readOptionalAria(baselinesDir, id) {
  const jsonPath = path.join(baselinesDir, `${id}.aria.json`);
  if (fs.existsSync(jsonPath)) {
    const parsed = readJsonSafe(jsonPath, null);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.snapshot === "string") return parsed.snapshot;
      if (typeof parsed.ariaSnapshot === "string") return parsed.ariaSnapshot;
    }
    return parsed;
  }
  const txtPath = path.join(baselinesDir, `${id}.aria.txt`);
  if (fs.existsSync(txtPath)) {
    try {
      return fs.readFileSync(txtPath, "utf8");
    } catch {
      return null;
    }
  }
  return null;
}

function readOptionalDom(baselinesDir, id) {
  const domPath = path.join(baselinesDir, `${id}.dom.json`);
  if (!fs.existsSync(domPath)) return null;
  return readJsonSafe(domPath, null);
}

function resolveChromeBand({ chromeBandHeight, headerBox, beforeDom, beforeDims, afterDims, scale = 1 }) {
  if (!beforeDims || !afterDims) return undefined;
  const maxHeight = Math.min(beforeDims.height, afterDims.height);
  const width = beforeDims.width;

  if (typeof chromeBandHeight === "number" && Number.isFinite(chromeBandHeight) && chromeBandHeight > 0) {
    const height = Math.round(chromeBandHeight * scale);
    if (height > 0 && height < maxHeight) {
      return { x: 0, y: 0, width, height };
    }
  }

  const domHeader =
    headerBox ||
    (Array.isArray(beforeDom?.elements)
      ? beforeDom.elements.find((el) => el?.tag === "header" || el?.role === "banner")?.box
      : null);

  if (domHeader && typeof domHeader === "object") {
    const y = Math.round((domHeader.y ?? 0) * scale);
    const height = Math.round((domHeader.height ?? domHeader.h ?? 0) * scale);
    if (y >= 0 && height > 0 && y + height < maxHeight) {
      return { x: 0, y, width, height };
    }
  }

  return undefined;
}

function writeSnapshotSidecars(dir, id, ariaSnapshot, domSnapshot) {
  if (ariaSnapshot !== null && ariaSnapshot !== undefined) {
    writeJsonAtomic(path.join(dir, `${id}.aria.json`), { snapshot: ariaSnapshot });
  }
  if (domSnapshot !== null && domSnapshot !== undefined) {
    writeJsonAtomic(path.join(dir, `${id}.dom.json`), domSnapshot);
  }
}

async function launchBrowserInstance(launcher, browserName) {
  if (typeof launcher === "function") {
    return launcher(browserName);
  }
  const browserType = launcher?.[browserName];
  if (!browserType || typeof browserType.launch !== "function") {
    throw new Error(`Browser launcher does not provide "${browserName}.launch()"`);
  }
  return browserType.launch({ headless: true });
}

async function executeCaptures(entries, { loadedConfig, browserLauncher, productDir, playwrightPath, maxStableAttempts, timeoutMs, sampleDelayMs }) {
  const byBrowser = new Map();
  for (const entry of entries) {
    if (!byBrowser.has(entry.browser)) byBrowser.set(entry.browser, []);
    byBrowser.get(entry.browser).push(entry);
  }

  const launcher =
    browserLauncher ||
    (await resolvePlaywright({
      cwd: productDir || loadedConfig.baseDir,
      playwrightPath,
    }));

  const results = new Map();

  for (const [browserName, browserEntries] of byBrowser) {
    let browser;
    try {
      browser = await launchBrowserInstance(launcher, browserName);
    } catch (err) {
      for (const entry of browserEntries) {
        results.set(entry.id, {
          ok: false,
          id: entry.id,
          baselineState: "capture_error",
          captureStatus: "browser_launch_error",
          httpStatus: null,
          error: `Failed to launch ${browserName}: ${err?.message || err}`,
          pageErrors: [],
          consoleErrors: [],
        });
      }
      continue;
    }

    try {
      for (const entry of browserEntries) {
        try {
          const cap = await captureScenarioEntry(entry, {
            browser,
            baseUrl: loadedConfig.baseUrl,
            maxStableAttempts,
            timeoutMs,
            sampleDelayMs,
          });
          results.set(entry.id, cap);
        } catch (err) {
          results.set(entry.id, {
            ok: false,
            id: entry.id,
            baselineState: "capture_error",
            captureStatus: "capture_exception",
            httpStatus: null,
            error: err?.message || String(err),
            pageErrors: [],
            consoleErrors: [],
          });
        }
      }
    } finally {
      await browser?.close?.().catch(() => {});
    }
  }

  return results;
}

function attachVerifiedChromeGroups(items, rawGroups) {
  const groups = Array.isArray(rawGroups)
    ? rawGroups
    : Array.isArray(rawGroups?.chromeGroups)
      ? rawGroups.chromeGroups
      : [];
  const itemById = new Map(items.map((item) => [item.id, item]));
  for (const group of groups) {
    if (group?.verified === true && Array.isArray(group.itemIds)) {
      for (const itemId of group.itemIds) {
        const item = itemById.get(itemId);
        if (item) item.chromeGroupId = String(group.id);
      }
    }
  }
  return groups;
}

function buildCrossBrowserPairs(entries) {
  const byScenarioViewport = new Map();
  for (const entry of entries) {
    const key = `${entry.scenarioSlug}::${entry.viewport.slug}`;
    if (!byScenarioViewport.has(key)) byScenarioViewport.set(key, []);
    byScenarioViewport.get(key).push(entry);
  }

  const pairs = [];
  for (const group of byScenarioViewport.values()) {
    if (group.length < 2) continue;
    const refEntry = group[0];
    for (let i = 1; i < group.length; i++) {
      const secEntry = group[i];
      pairs.push({
        pairId: `${refEntry.scenarioSlug}_${refEntry.browser}-vs-${secEntry.browser}_${refEntry.viewport.slug}`,
        refEntry,
        secEntry,
      });
    }
  }
  return pairs;
}

function captureMetrics(config, entry, cap, reference) {
  const captures = reference ? [reference, cap] : [cap];
  return {
    rawDiffPct: null, alignedDiffPct: null, rawDiffPixels: null, totalPixels: null,
    ssim: null, phashSimilarity: null, confidence: null, smartPass: false, smartPassReason: null,
    colorThreshold: config.colorThreshold, antiAliasTolerance: entry.antiAliasTolerance,
    stable: captures.every(c => c?.stable === true), httpStatus: cap?.httpStatus ?? null,
    attempts: Math.max(...captures.map(c => c?.attempts ?? 0)),
    consoleErrorsCount: captures.reduce((n, c) => n + (c?.consoleErrors?.length || 0), 0),
    pageErrorsCount: captures.reduce((n, c) => n + (c?.pageErrors?.length || 0), 0),
  };
}

function comparisonMetrics(cmp, diffPct) {
  const { rawDiffPixels, totalPixels, alignedDiffPct, ssim, phashSimilarity, beforeHash, afterHash,
    confidence, smartPass, smartPassReason } = cmp;
  return {
    diffPct, rawDiffPct: diffPct, rawDiffPixels, totalPixels, alignedDiffPct, ssim, phashSimilarity,
    beforeHash, afterHash, confidence, smartPass: smartPass === true, smartPassReason,
  };
}

function buildRunDiagnostics(items, chromeGroups) {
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

function engineAssessment(items) {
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

/**
 * Execute a visual regression suite (standard temporal baseline mode or
 * same-build cross-browser comparison mode), write a portable review-bundle.json,
 * and optionally import it into Lestra Studio.
 */
export async function runVisualSuite({
  config,
  configPath,
  baseUrl = null,
  productDir,
  baselinesDir,
  outDir,
  projectId,
  bundleId,
  crossBrowser = false,
  importToStudio = false,
  note = "",
  agentAssessment,
  scenarioFilter = null,
  browserLauncher = null,
  playwrightPath = null,
  rootDir = PROJECTS_DIR,
  deps = null,
  maxStableAttempts = 3,
  timeoutMs = 30000,
  sampleDelayMs = 80,
} = {}) {
  const configSource = config ?? configPath;
  if (!configSource) {
    throw new Error("runVisualSuite requires either `config` or `configPath`");
  }
  if (agentAssessment !== undefined) {
    mergeAgentAssessment(null, agentAssessment);
  }

  const baseDir = productDir || (configPath ? path.dirname(path.resolve(configPath)) : process.cwd());
  const loadedConfig = loadVisualConfig(configSource, baseDir, baseUrl ? { baseUrl } : undefined);
  const targetEntries = applyScenarioFilter(loadedConfig.entries, scenarioFilter);
  if (!targetEntries.length) {
    throw new Error("No visual scenarios matched the provided filter");
  }

  const crossPairs = crossBrowser ? buildCrossBrowserPairs(targetEntries) : null;
  if (crossBrowser && (!crossPairs || crossPairs.length === 0)) {
    throw new Error(
      "Cross-browser mode requires at least 2 configured browsers for a scenario (e.g. [\"chromium\", \"webkit\"])"
    );
  }

  const effectiveBaselinesDir = baselinesDir
    ? path.isAbsolute(baselinesDir)
      ? baselinesDir
      : path.resolve(baseDir, baselinesDir)
    : loadedConfig.resolvedBaselinesDir;

  const autoTempOutDir = !outDir;
  const effectiveOutDir = outDir
    ? path.resolve(outDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-"));
  const keepTempOnSuccess = !autoTempOutDir || !(importToStudio && projectId);
  let failed = false;
  try {
  const antesDir = ensureDir(path.join(effectiveOutDir, "antes"));
  const depoisDir = ensureDir(path.join(effectiveOutDir, "depois"));
  const diffsDir = ensureDir(path.join(effectiveOutDir, "diffs"));

  const captures = await executeCaptures(targetEntries, {
    loadedConfig,
    browserLauncher,
    productDir: baseDir,
    playwrightPath,
    maxStableAttempts,
    timeoutMs,
    sampleDelayMs,
  });

  const items = [];
  const chromeCandidates = [];
  let compareDeps = null;

  async function ensureCompareDeps() {
    if (!compareDeps) compareDeps = await loadCompareDeps(deps);
    return compareDeps;
  }

  if (crossBrowser) {
    for (const { pairId, refEntry, secEntry } of crossPairs) {
      const refCap = captures.get(refEntry.id);
      const secCap = captures.get(secEntry.id);
      const refLabel = refEntry.browser;
      const secLabel = secEntry.browser;
      const sideLabels = { before: refLabel, after: secLabel };
      const pairTitle = `${refEntry.title} (${refLabel} vs ${secLabel})`;

      if (!refCap?.ok || !secCap?.ok) {
        let beforeImage;
        let afterImage;
        if (refCap?.ok && Buffer.isBuffer(refCap.pngBuffer)) {
          fs.writeFileSync(path.join(antesDir, `${pairId}.png`), refCap.pngBuffer);
          beforeImage = `antes/${pairId}.png`;
        }
        if (secCap?.ok && Buffer.isBuffer(secCap.pngBuffer)) {
          fs.writeFileSync(path.join(depoisDir, `${pairId}.png`), secCap.pngBuffer);
          afterImage = `depois/${pairId}.png`;
        }
        const errors = [
          !refCap?.ok ? `${refLabel}: ${refCap?.error || "capture failed"}` : null,
          !secCap?.ok ? `${secLabel}: ${secCap?.error || "capture failed"}` : null,
        ].filter(Boolean);

        items.push({
          id: pairId,
          title: pairTitle,
          ...(refEntry.path ? { path: refEntry.path } : {}),
          surface: refEntry.surface,
          viewport: refEntry.viewport.name,
          browser: `${refLabel} vs ${secLabel}`,
          referenceBrowser: refLabel,
          targetBrowser: secLabel,
          beforeLabel: refLabel,
          afterLabel: secLabel,
          sideLabels,
          baselineState: "capture_error",
          ...(beforeImage ? { beforeImage } : {}),
          ...(afterImage ? { afterImage } : {}),
          eval: {
            ...captureMetrics(loadedConfig, refEntry, secCap, refCap),
            diffPct: null,
            captureStatus: (!refCap?.ok ? refCap?.captureStatus : secCap?.captureStatus) || "capture_error",
            status: "error",
            summary: errors.join("; "),
            ariaFindings: [],
            domFindings: [],
            pageErrors: [...(refCap?.pageErrors || []), ...(secCap?.pageErrors || [])],
            consoleErrors: [...(refCap?.consoleErrors || []), ...(secCap?.consoleErrors || [])],
          },
        });
        continue;
      }

      fs.writeFileSync(path.join(antesDir, `${pairId}.png`), refCap.pngBuffer);
      fs.writeFileSync(path.join(depoisDir, `${pairId}.png`), secCap.pngBuffer);
      writeSnapshotSidecars(antesDir, pairId, refCap.ariaSnapshot, refCap.domSnapshot);
      writeSnapshotSidecars(depoisDir, pairId, secCap.ariaSnapshot, secCap.domSnapshot);

      const beforeDims = readPngDimensions(refCap.pngBuffer) || { width: refCap.width, height: refCap.height };
      const afterDims = readPngDimensions(secCap.pngBuffer) || { width: secCap.width, height: secCap.height };
      const chromeBand = resolveChromeBand({
        chromeBandHeight: refEntry.chromeBandHeight,
        headerBox: refCap.headerBox || secCap.headerBox,
        beforeDom: refCap.domSnapshot,
        beforeDims,
        afterDims,
        scale: refEntry.scale,
      });

      const crossCapStats = captureMetrics(loadedConfig, refEntry, secCap, refCap);
      const { compareVisualPair } = await ensureCompareDeps();
      let cmp;
      try {
        cmp = (await compareVisualPair({
          beforePng: refCap.pngBuffer,
          afterPng: secCap.pngBuffer,
          beforeAria: refCap.ariaSnapshot,
          afterAria: secCap.ariaSnapshot,
          beforeDom: refCap.domSnapshot,
          afterDom: secCap.domSnapshot,
          colorThreshold: loadedConfig.colorThreshold,
          antiAliasTolerance: refEntry.antiAliasTolerance,
          chromeBand,
          generateDiffPng: true,
          pageErrorsCount: crossCapStats.pageErrorsCount,
          consoleErrorsCount: crossCapStats.consoleErrorsCount,
          stable: crossCapStats.stable,
        })) || {};
      } catch (err) {
        items.push({
          id: pairId,
          title: pairTitle,
          ...(refEntry.path ? { path: refEntry.path } : {}),
          surface: refEntry.surface,
          viewport: refEntry.viewport.name,
          browser: `${refLabel} vs ${secLabel}`,
          referenceBrowser: refLabel,
          targetBrowser: secLabel,
          beforeLabel: refLabel,
          afterLabel: secLabel,
          sideLabels,
          baselineState: "capture_error",
          beforeImage: `antes/${pairId}.png`,
          afterImage: `depois/${pairId}.png`,
          eval: {
            ...crossCapStats,
            diffPct: null,
            captureStatus: "corrupt_png",
            status: "error",
            summary: err?.message || "Invalid PNG capture",
            ariaFindings: [],
            domFindings: [],
          },
        });
        continue;
      }

      const diffBuf = cmp.diffPng || cmp.diffPngBuffer || cmp.diffBuffer || null;
      let diffImage;
      if (Buffer.isBuffer(diffBuf) && diffBuf.length > 0) {
        fs.writeFileSync(path.join(diffsDir, `${pairId}.png`), diffBuf);
        diffImage = `diffs/${pairId}.png`;
      }

      const diffPct = cmp.rawDiffPct ?? cmp.diffPct ?? null;
      const ariaFindings = Array.isArray(cmp.ariaFindings) ? cmp.ariaFindings : [];
      const domFindings = Array.isArray(cmp.domFindings) ? cmp.domFindings : [];
      const unchanged = typeof cmp.unchanged === "boolean"
        ? cmp.unchanged
        : Boolean(diffPct === 0 && !cmp.sizeMismatch && ariaFindings.every((f) => f.severity === "low") && domFindings.every((f) => f.severity === "low"));

      const item = {
        id: pairId,
        title: pairTitle,
        ...(refEntry.path ? { path: refEntry.path } : {}),
        surface: refEntry.surface,
        viewport: refEntry.viewport.name,
        browser: `${refLabel} vs ${secLabel}`,
        referenceBrowser: refLabel,
        targetBrowser: secLabel,
        beforeLabel: refLabel,
        afterLabel: secLabel,
        sideLabels,
        baselineState: "existing",
        beforeImage: `antes/${pairId}.png`,
        afterImage: `depois/${pairId}.png`,
        ...(diffImage ? { diffImage } : {}),
        dimensions: {
          before: { w: beforeDims.width, h: beforeDims.height, dpr: refEntry.scale || 1 },
          after: { w: afterDims.width, h: afterDims.height, dpr: secEntry.scale || 1 },
        },
        ...(cmp.bands ? { bands: cmp.bands } : {}),
        eval: {
          ...crossCapStats,
          ...comparisonMetrics(cmp, diffPct),
          ariaFindings,
          domFindings,
          captureStatus: refCap.stable && secCap.stable ? "stable" : "unstable",
          ...(cmp.status ? { status: cmp.status } : {}),
        },
      };
      items.push(item);

      chromeCandidates.push({
        id: pairId,
        viewport: refEntry.viewport.name,
        browser: `${refLabel} vs ${secLabel}`,
        scale: refEntry.scale || 1,
        policyKey: JSON.stringify([loadedConfig.colorThreshold, refEntry.antiAliasTolerance, refEntry.scale || 1, "cross_browser"]),
        baselineState: item.baselineState,
        unchanged,
        beforePng: refCap.pngBuffer,
        afterPng: secCap.pngBuffer,
        chromeBand,
        region: chromeBand,
        diffPct,
        alignedDiffPct: cmp.alignedDiffPct,
        ariaFindings,
        domFindings,
        pairHash: cmp.chromeBandHash ?? cmp.pairHash ?? cmp.chromePairHash ?? null,
        chromeBandHash: cmp.chromeBandHash ?? cmp.pairHash ?? cmp.chromePairHash ?? null,
        comparison: cmp,
        item,
      });
    }
  } else {
    for (const entry of targetEntries) {
      const cap = captures.get(entry.id);
      const baselinePngPath = path.join(effectiveBaselinesDir, `${entry.id}.png`);
      const hasBaseline = fs.existsSync(baselinePngPath);

      if (!cap || !cap.ok) {
        let beforeImage;
        if (hasBaseline) {
          fs.copyFileSync(baselinePngPath, path.join(antesDir, `${entry.id}.png`));
          beforeImage = `antes/${entry.id}.png`;
        }
        items.push({
          id: entry.id,
          title: entry.title,
          ...(entry.path ? { path: entry.path } : {}),
          surface: entry.surface,
          viewport: entry.viewport.name,
          browser: entry.browser,
          baselineState: "capture_error",
          ...(beforeImage ? { beforeImage } : {}),
          eval: {
            ...captureMetrics(loadedConfig, entry, cap),
            diffPct: null,
            captureStatus: cap?.captureStatus || "capture_error",
            status: "error",
            summary: cap?.error || "Capture failed",
            ariaFindings: [],
            domFindings: [],
            pageErrors: cap?.pageErrors || [],
            consoleErrors: cap?.consoleErrors || [],
          },
        });
        continue;
      }

      fs.writeFileSync(path.join(depoisDir, `${entry.id}.png`), cap.pngBuffer);
      writeSnapshotSidecars(depoisDir, entry.id, cap.ariaSnapshot, cap.domSnapshot);

      const afterDims = readPngDimensions(cap.pngBuffer) || { width: cap.width, height: cap.height };

      if (!hasBaseline) {
        items.push({
          id: entry.id,
          title: entry.title,
          ...(entry.path ? { path: entry.path } : {}),
          surface: entry.surface,
          viewport: entry.viewport.name,
          browser: entry.browser,
          baselineState: "new",
          afterImage: `depois/${entry.id}.png`,
          dimensions: {
            after: { w: afterDims.width, h: afterDims.height, dpr: entry.scale || 1 },
          },
          eval: {
            ...captureMetrics(loadedConfig, entry, cap),
            diffPct: null,
            captureStatus: cap.stable ? "stable" : "unstable",
            status: "new",
            ariaFindings: [],
            domFindings: [],
          },
        });
        continue;
      }

      const beforePng = fs.readFileSync(baselinePngPath);
      fs.writeFileSync(path.join(antesDir, `${entry.id}.png`), beforePng);
      // Compare and approve the exact original bytes, including alternate ARIA formats.
      for (const suffix of [".aria.json", ".dom.json", ".aria.txt"]) {
        const file = path.join(effectiveBaselinesDir, entry.id + suffix);
        if (fs.existsSync(file)) fs.copyFileSync(file, path.join(antesDir, entry.id + suffix));
      }
      const beforeAria = readOptionalAria(antesDir, entry.id);
      const beforeDom = readOptionalDom(antesDir, entry.id);

      const beforeDims = readPngDimensions(beforePng);
      const chromeBand = resolveChromeBand({
        chromeBandHeight: entry.chromeBandHeight,
        headerBox: cap.headerBox,
        beforeDom,
        beforeDims,
        afterDims,
        scale: entry.scale,
      });

      const capStats = captureMetrics(loadedConfig, entry, cap);
      const { compareVisualPair } = await ensureCompareDeps();
      let cmp;
      try {
        cmp = (await compareVisualPair({
          beforePng,
          afterPng: cap.pngBuffer,
          beforeAria,
          afterAria: cap.ariaSnapshot,
          beforeDom,
          afterDom: cap.domSnapshot,
          colorThreshold: loadedConfig.colorThreshold,
          antiAliasTolerance: entry.antiAliasTolerance,
          chromeBand,
          generateDiffPng: true,
          pageErrorsCount: capStats.pageErrorsCount,
          consoleErrorsCount: capStats.consoleErrorsCount,
          stable: capStats.stable,
        })) || {};
      } catch (err) {
        items.push({
          id: entry.id,
          title: entry.title,
          ...(entry.path ? { path: entry.path } : {}),
          surface: entry.surface,
          viewport: entry.viewport.name,
          browser: entry.browser,
          baselineState: "capture_error",
          beforeImage: `antes/${entry.id}.png`,
          afterImage: `depois/${entry.id}.png`,
          eval: {
            ...capStats,
            diffPct: null,
            captureStatus: "corrupt_png",
            status: "error",
            summary: err?.message || "Invalid PNG capture",
            ariaFindings: [],
            domFindings: [],
          },
        });
        continue;
      }

      const diffBuf = cmp.diffPng || cmp.diffPngBuffer || cmp.diffBuffer || null;
      let diffImage;
      if (Buffer.isBuffer(diffBuf) && diffBuf.length > 0) {
        fs.writeFileSync(path.join(diffsDir, `${entry.id}.png`), diffBuf);
        diffImage = `diffs/${entry.id}.png`;
      }

      const diffPct = cmp.rawDiffPct ?? cmp.diffPct ?? null;
      const ariaFindings = Array.isArray(cmp.ariaFindings) ? cmp.ariaFindings : [];
      const domFindings = Array.isArray(cmp.domFindings) ? cmp.domFindings : [];
      const unchanged = typeof cmp.unchanged === "boolean"
        ? cmp.unchanged
        : Boolean(diffPct === 0 && !cmp.sizeMismatch && ariaFindings.every((f) => f.severity === "low") && domFindings.every((f) => f.severity === "low"));

      const item = {
        id: entry.id,
        title: entry.title,
        ...(entry.path ? { path: entry.path } : {}),
        surface: entry.surface,
        viewport: entry.viewport.name,
        browser: entry.browser,
        baselineState: "existing",
        beforeImage: `antes/${entry.id}.png`,
        afterImage: `depois/${entry.id}.png`,
        ...(diffImage ? { diffImage } : {}),
        dimensions: {
          ...(beforeDims ? { before: { w: beforeDims.width, h: beforeDims.height, dpr: entry.scale || 1 } } : {}),
          after: { w: afterDims.width, h: afterDims.height, dpr: entry.scale || 1 },
        },
        ...(cmp.bands ? { bands: cmp.bands } : {}),
        eval: {
          ...capStats,
          ...comparisonMetrics(cmp, diffPct),
          ariaFindings,
          domFindings,
          captureStatus: cap.stable ? "stable" : "unstable",
          ...(cmp.status ? { status: cmp.status } : {}),
        },
      };
      items.push(item);

      chromeCandidates.push({
        id: entry.id,
        viewport: entry.viewport.name,
        browser: entry.browser,
        scale: entry.scale || 1,
        policyKey: JSON.stringify([loadedConfig.colorThreshold, entry.antiAliasTolerance, entry.scale || 1, "temporal"]),
        baselineState: item.baselineState,
        unchanged,
        beforePng,
        afterPng: cap.pngBuffer,
        chromeBand,
        region: chromeBand,
        diffPct,
        alignedDiffPct: cmp.alignedDiffPct,
        ariaFindings,
        domFindings,
        pairHash: cmp.chromeBandHash ?? cmp.pairHash ?? cmp.chromePairHash ?? null,
        chromeBandHash: cmp.chromeBandHash ?? cmp.pairHash ?? cmp.chromePairHash ?? null,
        comparison: cmp,
        item,
      });
    }
  }

  let chromeGroups = [];
  if (chromeCandidates.length > 0) {
    const { verifyChromeGroups } = await ensureCompareDeps();
    const rawGroups = await verifyChromeGroups(chromeCandidates);
    chromeGroups = attachVerifiedChromeGroups(items, rawGroups);
  }

  const expectedCount = crossBrowser ? crossPairs.length : targetEntries.length;
  const executedCount = items.length;
  const failedCaptureCount = items.filter((i) => i.baselineState === "capture_error").length;

  const generatedRunId = bundleId || `vrt-${Date.now().toString(36)}`;
  const resolvedBundleId = bundleId || slugify(loadedConfig.title || generatedRunId) || generatedRunId;

  const assessment = mergeAgentAssessment(engineAssessment(items), agentAssessment);
  const bundleSpec = {
    ...(assessment && { agentAssessment: assessment }),
    schemaVersion: 2,
    id: resolvedBundleId,
    title: loadedConfig.title || (crossBrowser ? "Cross-Browser Visual Regression" : "Visual Regression"),
    kind: "regression",
    source: PRODUCER_NAME,
    runId: generatedRunId,
    createdAt: new Date().toISOString(),
    viewports: loadedConfig.viewports.map((v) => ({
      label: v.name,
      w: v.width,
      h: v.height,
      dpr: v.scale || 1,
    })),
    run: {
      runId: generatedRunId,
      producer: PRODUCER_NAME,
      producerVersion: PRODUCER_VERSION,
      axis: crossBrowser ? "cross_browser" : "baseline",
      expectedCount,
      executedCount,
      failedCaptureCount,
    },
    chromeGroups,
    items,
  };

  writeJsonAtomic(path.join(effectiveOutDir, "review-bundle.json"), bundleSpec);

  const summaryCounts = {
    total: items.length,
    changed: chromeCandidates.filter(c => !c.unchanged).length,
    unchanged: chromeCandidates.filter(c => c.unchanged).length,
    new: items.filter((i) => i.baselineState === "new").length,
    captureError: failedCaptureCount,
    chromeGroups: chromeGroups.length,
  };
  const diagnostics = buildRunDiagnostics(items, chromeGroups);

  if (importToStudio && projectId) {
    const imported = importBundle(
      projectId,
      effectiveOutDir,
      { bundleId: resolvedBundleId, note, kind: "regression" },
      rootDir
    );
    const urls = buildStudioUrls({
      project: projectId,
      mode: "design",
      review: imported.id,
      item: imported.items.find((i) => !i.unchanged)?.id || imported.items?.[0]?.id || "",
    });
    return {
      ok: true,
      bundle: imported,
      outDir: autoTempOutDir ? imported.dir : effectiveOutDir,
      counts: imported.counts,
      summary: summaryCounts,
      diagnostics,
      urls,
    };
  }

  return {
    ok: true,
    bundle: bundleSpec,
    outDir: effectiveOutDir,
    counts: summaryCounts,
    diagnostics,
    urls: null,
  };
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (autoTempOutDir && (!keepTempOnSuccess || failed)) {
      fs.rmSync(effectiveOutDir, { recursive: true, force: true });
    }
  }
}
