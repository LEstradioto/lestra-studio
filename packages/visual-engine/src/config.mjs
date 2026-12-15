import fs from "node:fs";
import path from "node:path";

export const ALLOWED_BROWSERS = Object.freeze(["chromium", "webkit", "firefox"]);
const ALLOWED_BROWSER_SET = new Set(ALLOWED_BROWSERS);

const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ name: "desktop", width: 1280, height: 800, scale: 1 }),
]);

function safeSlugSegment(value, label = "segment") {
  const slug = String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug) {
    throw new Error(`Invalid ${label}: "${value}" produces an empty slug segment`);
  }
  return slug;
}

function normalizeBrowsers(raw, fallback = ["chromium"], context = "browsers") {
  if (raw === undefined || raw === null) return [...fallback];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Invalid ${context}: expected a non-empty array of (${ALLOWED_BROWSERS.join(", ")})`);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = String(item || "").trim().toLowerCase();
    if (!ALLOWED_BROWSER_SET.has(name)) {
      throw new Error(`Unsupported browser "${item}" in ${context}. Allowed: ${ALLOWED_BROWSERS.join(", ")}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function normalizeViewport(raw, idx, context = "viewports") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Invalid viewport at ${context}[${idx}]: expected an object { name, width, height }`);
  }
  const name = String(raw.name || "").trim();
  if (!name) {
    throw new Error(`Invalid viewport at ${context}[${idx}]: missing "name"`);
  }
  const width = Number(raw.width ?? raw.w);
  const height = Number(raw.height ?? raw.h);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid viewport "${name}": width and height must be positive integers`);
  }
  const rawScale = raw.scale ?? raw.deviceScaleFactor ?? raw.dpr ?? 1;
  const scale = Number(rawScale);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error(`Invalid viewport "${name}": scale must be a positive number`);
  }
  return { name, slug: safeSlugSegment(name, `viewport "${name}"`), width, height, scale };
}

function normalizeViewports(raw, fallback = DEFAULT_VIEWPORTS, context = "viewports") {
  if (raw === undefined || raw === null) {
    return fallback.map((v, i) => normalizeViewport(v, i, context));
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Invalid ${context}: expected a non-empty array of viewports`);
  }
  return raw.map((v, i) => normalizeViewport(v, i, context));
}

function resolveScenarioViewports(raw, globalViewports, scenarioId) {
  if (raw === undefined || raw === null) return globalViewports;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`Invalid viewports in scenario "${scenarioId}": expected a non-empty array`);
  }
  const byName = new Map(globalViewports.map((v) => [v.name, v]));
  return raw.map((entry, idx) => {
    if (typeof entry === "string") {
      const match = byName.get(entry);
      if (!match) {
        throw new Error(`Scenario "${scenarioId}" references unknown viewport "${entry}"`);
      }
      return match;
    }
    return normalizeViewport(entry, idx, `scenarios["${scenarioId}"].viewports`);
  });
}

function normalizeStringList(raw, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`Invalid ${label}: expected an array of strings`);
  return raw.map((v) => String(v || "").trim()).filter(Boolean);
}

function mergeUniqueStrings(base, extra) {
  if (!base.length) return [...extra];
  if (!extra.length) return [...base];
  const seen = new Set(base);
  const out = [...base];
  for (const item of extra) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeExpectStatus(raw, context = "config") {
  if (raw === undefined || raw === null) return { min: 200, max: 399 };
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 100 || raw > 599) {
      throw new Error(`Invalid expectStatus in ${context}: ${raw}`);
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    if (!raw.length || raw.some((n) => !Number.isInteger(n) || n < 100 || n > 599)) {
      throw new Error(`Invalid expectStatus array in ${context}`);
    }
    return [...raw];
  }
  if (typeof raw === "object") {
    const min = Number(raw.min ?? 200);
    const max = Number(raw.max ?? 399);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min > max || min < 100 || max > 599) {
      throw new Error(`Invalid expectStatus range in ${context}`);
    }
    return { min, max };
  }
  throw new Error(`Invalid expectStatus in ${context}`);
}

export function resolveTargetUrl(scenario, baseUrl) {
  const rawUrl = typeof scenario.url === "string" ? scenario.url.trim() : "";
  const rawPath = typeof scenario.path === "string" ? scenario.path.trim() : "";
  const base = typeof baseUrl === "string" ? baseUrl.trim() : "";

  if (rawUrl) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) return rawUrl;
    if (base) {
      const normBase = rawUrl.startsWith("/") ? base : base.replace(/\/?$/, "/");
      return new URL(rawUrl, normBase).toString();
    }
    throw new Error(`Scenario "${scenario.id}" has relative url "${rawUrl}" without a baseUrl`);
  }
  if (rawPath) {
    if (!base) {
      throw new Error(`Scenario "${scenario.id}" specifies path "${rawPath}" without a baseUrl`);
    }
    const normBase = rawPath.startsWith("/") ? base : base.replace(/\/?$/, "/");
    return new URL(rawPath, normBase).toString();
  }
  throw new Error(`Scenario "${scenario.id}" must specify either "url" or "path" (with "baseUrl")`);
}

/**
 * Load and validate a visual regression config (file path or plain object),
 * applying top-level defaults + optional runtime overrides (e.g. `baseUrl`),
 * and expand the full scenarios × viewports × browsers matrix.
 */
export function loadVisualConfig(configPathOrObj, baseDir, overrides = {}) {
  let raw;
  let configPath = null;
  let resolvedBaseDir;

  if (typeof configPathOrObj === "string") {
    const startDir = baseDir ? path.resolve(baseDir) : process.cwd();
    configPath = path.isAbsolute(configPathOrObj)
      ? configPathOrObj
      : path.resolve(startDir, configPathOrObj);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Visual config not found: ${configPath}`);
    }
    try {
      raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (err) {
      throw new Error(`Failed to parse visual config ${configPath}: ${err.message}`);
    }
    resolvedBaseDir = baseDir ? path.resolve(baseDir) : path.dirname(configPath);
  } else if (configPathOrObj && typeof configPathOrObj === "object" && !Array.isArray(configPathOrObj)) {
    raw = configPathOrObj;
    resolvedBaseDir = baseDir ? path.resolve(baseDir) : process.cwd();
  } else {
    throw new Error("Expected a config file path or configuration object");
  }

  if (raw.baseUrl !== undefined && raw.baseUrl !== null && typeof raw.baseUrl !== "string") {
    throw new Error("Invalid baseUrl: expected a string");
  }
  const overrideBase = typeof overrides?.baseUrl === "string" && overrides.baseUrl.trim() ? overrides.baseUrl.trim() : "";
  const baseUrl = overrideBase || (typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "");

  const baselinesDir = typeof raw.baselinesDir === "string" && raw.baselinesDir.trim()
    ? raw.baselinesDir.trim()
    : ".visual-baselines";
  const resolvedBaselinesDir = path.isAbsolute(baselinesDir)
    ? baselinesDir
    : path.resolve(resolvedBaseDir, baselinesDir);

  const browsers = normalizeBrowsers(raw.browsers, ["chromium"], "browsers");
  const viewports = normalizeViewports(raw.viewports, DEFAULT_VIEWPORTS, "viewports");

  const colorThreshold = raw.colorThreshold === undefined ? 0.1 : Number(raw.colorThreshold);
  if (!Number.isFinite(colorThreshold) || colorThreshold < 0 || colorThreshold > 1) {
    throw new Error(`Invalid colorThreshold: ${raw.colorThreshold} (expected number between 0 and 1)`);
  }

  let chromeBandHeight = null;
  if (raw.chromeBandHeight !== undefined && raw.chromeBandHeight !== null) {
    const h = Number(raw.chromeBandHeight);
    if (!Number.isFinite(h) || h <= 0) {
      throw new Error(`Invalid chromeBandHeight: ${raw.chromeBandHeight} (expected positive number)`);
    }
    chromeBandHeight = h;
  }

  // Top-level defaults inherited by every scenario (eliminates per-scenario duplication across multi-env suites)
  const defaultWaitMs = raw.waitMs === undefined || raw.waitMs === null ? 0 : Number(raw.waitMs);
  if (!Number.isFinite(defaultWaitMs) || defaultWaitMs < 0) {
    throw new Error(`Invalid waitMs: ${raw.waitMs}`);
  }
  const defaultWaitForSelector = typeof raw.waitForSelector === "string" && raw.waitForSelector.trim() ? raw.waitForSelector.trim() : null;
  const defaultHideSelectors = normalizeStringList(raw.hideSelectors, "hideSelectors");
  const defaultRemoveSelectors = normalizeStringList(raw.removeSelectors, "removeSelectors");
  const defaultBlockUrls = normalizeStringList(raw.blockUrls, "blockUrls");
  const defaultExpectStatus = raw.expectStatus !== undefined && raw.expectStatus !== null
    ? normalizeExpectStatus(raw.expectStatus, "config")
    : null;
  const defaultAriaSelector = typeof raw.ariaSelector === "string" && raw.ariaSelector.trim() ? raw.ariaSelector.trim() : "body";
  const defaultFullPage = raw.fullPage !== false;
  const defaultAllowBlank = Boolean(raw.allowBlank);
  const defaultScrollLazy = raw.scrollLazy !== false;

  if (!Array.isArray(raw.scenarios) || raw.scenarios.length === 0) {
    throw new Error("Visual config requires a non-empty \"scenarios\" array");
  }

  const scenarios = [];
  const entries = [];
  const seenIds = new Set();

  for (let i = 0; i < raw.scenarios.length; i++) {
    const s = raw.scenarios[i];
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      throw new Error(`Invalid scenario at scenarios[${i}]: expected an object`);
    }
    const rawId = String(s.id || "").trim();
    if (!rawId) {
      throw new Error(`Scenario at scenarios[${i}] is missing a non-empty "id"`);
    }
    const scenarioSlug = safeSlugSegment(rawId, `scenario "${rawId}"`);
    const scenarioBrowsers = normalizeBrowsers(s.browsers, browsers, `scenarios["${rawId}"].browsers`);
    const scenarioViewports = resolveScenarioViewports(s.viewports, viewports, rawId);
    const resolvedUrl = resolveTargetUrl(s, baseUrl);
    const expectStatus = s.expectStatus !== undefined && s.expectStatus !== null
      ? normalizeExpectStatus(s.expectStatus, `scenario "${rawId}"`)
      : (defaultExpectStatus ?? { min: 200, max: 399 });

    let scenarioChromeBandHeight = chromeBandHeight;
    if (s.chromeBandHeight !== undefined && s.chromeBandHeight !== null) {
      const h = Number(s.chromeBandHeight);
      if (!Number.isFinite(h) || h <= 0) {
        throw new Error(`Invalid chromeBandHeight in scenario "${rawId}": ${s.chromeBandHeight}`);
      }
      scenarioChromeBandHeight = h;
    }

    const waitMs = s.waitMs === undefined || s.waitMs === null ? defaultWaitMs : Number(s.waitMs);
    if (!Number.isFinite(waitMs) || waitMs < 0) {
      throw new Error(`Invalid waitMs in scenario "${rawId}": ${s.waitMs}`);
    }

    const normalizedScenario = {
      id: rawId,
      slug: scenarioSlug,
      title: typeof s.title === "string" && s.title.trim() ? s.title.trim() : rawId,
      url: resolvedUrl,
      path: typeof s.path === "string" ? s.path.trim() : undefined,
      surface: typeof s.surface === "string" && s.surface.trim() ? s.surface.trim() : "Geral",
      browsers: scenarioBrowsers,
      viewports: scenarioViewports,
      fullPage: s.fullPage === undefined ? defaultFullPage : Boolean(s.fullPage),
      scrollLazy: s.scrollLazy === undefined ? defaultScrollLazy : Boolean(s.scrollLazy),
      waitForSelector: typeof s.waitForSelector === "string" && s.waitForSelector.trim()
        ? s.waitForSelector.trim()
        : defaultWaitForSelector,
      waitMs,
      hideSelectors: mergeUniqueStrings(defaultHideSelectors, normalizeStringList(s.hideSelectors, `scenarios["${rawId}"].hideSelectors`)),
      removeSelectors: mergeUniqueStrings(defaultRemoveSelectors, normalizeStringList(s.removeSelectors, `scenarios["${rawId}"].removeSelectors`)),
      blockUrls: mergeUniqueStrings(defaultBlockUrls, normalizeStringList(s.blockUrls, `scenarios["${rawId}"].blockUrls`)),
      expectStatus,
      ariaSelector: typeof s.ariaSelector === "string" && s.ariaSelector.trim() ? s.ariaSelector.trim() : defaultAriaSelector,
      chromeBandHeight: scenarioChromeBandHeight,
      allowBlank: s.allowBlank === undefined ? defaultAllowBlank : Boolean(s.allowBlank),
      scale: s.scale !== undefined
        ? (() => {
            const n = Number(s.scale);
            if (!Number.isFinite(n) || n <= 0 || n > 4) {
              throw new Error(`Invalid scenario scale for "${rawId}": ${s.scale} (expected 0 < scale <= 4)`);
            }
            return n;
          })()
        : undefined,
    };
    scenarios.push(normalizedScenario);

    for (const vp of scenarioViewports) {
      for (const browser of scenarioBrowsers) {
        const entryId = `${scenarioSlug}_${browser}_${vp.slug}`;
        if (seenIds.has(entryId)) {
          throw new Error(`Duplicate expanded scenario matrix ID: "${entryId}"`);
        }
        seenIds.add(entryId);
        entries.push({
          id: entryId,
          scenarioId: rawId,
          scenarioSlug,
          title: normalizedScenario.title,
          surface: normalizedScenario.surface,
          url: resolvedUrl,
          path: normalizedScenario.path,
          browser,
          viewport: vp,
          scale: normalizedScenario.scale ?? vp.scale ?? 1,
          fullPage: normalizedScenario.fullPage,
          scrollLazy: normalizedScenario.scrollLazy,
          waitForSelector: normalizedScenario.waitForSelector,
          waitMs: normalizedScenario.waitMs,
          hideSelectors: normalizedScenario.hideSelectors,
          removeSelectors: normalizedScenario.removeSelectors,
          blockUrls: normalizedScenario.blockUrls,
          expectStatus: normalizedScenario.expectStatus,
          ariaSelector: normalizedScenario.ariaSelector,
          chromeBandHeight: normalizedScenario.chromeBandHeight,
          allowBlank: normalizedScenario.allowBlank,
        });
      }
    }
  }

  return {
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "",
    baseUrl,
    baselinesDir,
    resolvedBaselinesDir,
    browsers,
    viewports,
    colorThreshold,
    chromeBandHeight,
    scenarios,
    entries,
    expectedCount: entries.length,
    baseDir: resolvedBaseDir,
    configPath,
  };
}
