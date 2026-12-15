import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = path.resolve(__dirname, "..", "..", "..");

export const ALLOWED_BROWSERS = Object.freeze(["chromium", "webkit", "firefox"]);
const ALLOWED_BROWSER_SET = new Set(ALLOWED_BROWSERS);

const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ name: "desktop", width: 1280, height: 800, scale: 1 }),
]);

const STABILIZATION_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
  caret-color: transparent !important;
}
html {
  scroll-behavior: auto !important;
}
`.trim();

/**
 * Read width and height directly from a PNG buffer's IHDR chunk.
 * Returns null if the buffer is not a valid PNG with an IHDR header.
 */
export function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf.readBigUInt64BE(0) !== 0x89504e470d0a1a0an) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height) return null;
  return { width, height };
}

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

function isPlaywrightModule(mod) {
  const candidate = mod?.default && typeof mod.default === "object" ? mod.default : mod;
  if (!candidate || typeof candidate !== "object") return false;
  return Boolean(
    candidate.chromium?.launch ||
    candidate.webkit?.launch ||
    candidate.firefox?.launch
  );
}

function unwrapPlaywright(mod) {
  if (mod?.default && isPlaywrightModule(mod.default)) return mod.default;
  return mod;
}

async function loadModuleFromPath(resolvedPath, req) {
  try {
    const loaded = req(resolvedPath);
    if (isPlaywrightModule(loaded)) return unwrapPlaywright(loaded);
  } catch (err) {
    if (err?.code !== "ERR_REQUIRE_ESM" && !String(err?.message || "").includes("import()")) {
      throw err;
    }
  }
  const esm = await import(pathToFileURL(resolvedPath).href);
  if (isPlaywrightModule(esm)) return unwrapPlaywright(esm);
  return null;
}

async function tryResolveFromDir(dir, packageNames) {
  if (!dir) return null;
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) return null;
  const req = createRequire(path.join(absDir, "__lestra_resolve__.cjs"));
  for (const pkg of packageNames) {
    let resolved;
    try {
      resolved = req.resolve(pkg);
    } catch {
      continue;
    }
    const loaded = await loadModuleFromPath(resolved, req);
    if (loaded) return loaded;
  }
  return null;
}

/**
 * Dynamically resolve Playwright or playwright-core without any hard npm
 * dependency in lestra-studio.
 *
 * Resolution order:
 * 1. Explicit `playwrightPath` argument or `process.env.LESTRA_PLAYWRIGHT_PATH`
 * 2. `cwd/node_modules/playwright` or `playwright-core`
 * 3. Studio root `node_modules`
 */
export async function resolvePlaywright({ cwd = process.cwd(), playwrightPath } = {}) {
  const explicit = playwrightPath || process.env.LESTRA_PLAYWRIGHT_PATH || "";
  if (explicit) {
    const candidatePath = path.isAbsolute(explicit)
      ? explicit
      : path.resolve(cwd || process.cwd(), explicit);

    if (fs.existsSync(candidatePath)) {
      const stat = fs.statSync(candidatePath);
      if (stat.isFile()) {
        const req = createRequire(path.join(path.dirname(candidatePath), "__lestra_resolve__.cjs"));
        const loaded = await loadModuleFromPath(candidatePath, req);
        if (loaded) return loaded;
      } else if (stat.isDirectory()) {
        const directReq = createRequire(path.join(candidatePath, "__lestra_resolve__.cjs"));
        try {
          const entry = directReq.resolve(candidatePath);
          const loaded = await loadModuleFromPath(entry, directReq);
          if (loaded) return loaded;
        } catch {}
        const nested = await tryResolveFromDir(candidatePath, ["playwright", "playwright-core"]);
        if (nested) return nested;
      }
    } else {
      const resolvedExplicit = await tryResolveFromDir(cwd || process.cwd(), [explicit]);
      if (resolvedExplicit) return resolvedExplicit;
    }

    throw new Error(
      `Failed to load Playwright from explicit path "${explicit}". ` +
      `Ensure it points to a valid playwright or playwright-core package/module.`
    );
  }

  const fromCwd = await tryResolveFromDir(cwd || process.cwd(), ["playwright", "playwright-core"]);
  if (fromCwd) return fromCwd;

  const fromStudio = await tryResolveFromDir(STUDIO_ROOT, ["playwright", "playwright-core"]);
  if (fromStudio) return fromStudio;

  throw new Error(
    "Playwright is not installed or could not be resolved. " +
    "Install `playwright` or `playwright-core` in your product repository " +
    "(`npm install -D playwright`), or pass `playwrightPath` / set `LESTRA_PLAYWRIGHT_PATH`."
  );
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

function normalizeExpectStatus(raw, scenarioId) {
  if (raw === undefined || raw === null) return { min: 200, max: 399 };
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 100 || raw > 599) {
      throw new Error(`Invalid expectStatus in scenario "${scenarioId}": ${raw}`);
    }
    return raw;
  }
  if (Array.isArray(raw)) {
    if (!raw.length || raw.some((n) => !Number.isInteger(n) || n < 100 || n > 599)) {
      throw new Error(`Invalid expectStatus array in scenario "${scenarioId}"`);
    }
    return [...raw];
  }
  if (typeof raw === "object") {
    const min = Number(raw.min ?? 200);
    const max = Number(raw.max ?? 399);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min > max || min < 100 || max > 599) {
      throw new Error(`Invalid expectStatus range in scenario "${scenarioId}"`);
    }
    return { min, max };
  }
  throw new Error(`Invalid expectStatus in scenario "${scenarioId}"`);
}

function resolveTargetUrl(scenario, baseUrl) {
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
 * and expand the full scenarios × viewports × browsers matrix.
 */
export function loadVisualConfig(configPathOrObj, baseDir) {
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
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";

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
    const expectStatus = normalizeExpectStatus(s.expectStatus, rawId);

    let scenarioChromeBandHeight = chromeBandHeight;
    if (s.chromeBandHeight !== undefined && s.chromeBandHeight !== null) {
      const h = Number(s.chromeBandHeight);
      if (!Number.isFinite(h) || h <= 0) {
        throw new Error(`Invalid chromeBandHeight in scenario "${rawId}": ${s.chromeBandHeight}`);
      }
      scenarioChromeBandHeight = h;
    }

    const waitMs = s.waitMs === undefined || s.waitMs === null ? 0 : Number(s.waitMs);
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
      fullPage: s.fullPage !== false,
      waitForSelector: typeof s.waitForSelector === "string" && s.waitForSelector.trim() ? s.waitForSelector.trim() : null,
      waitMs,
      hideSelectors: normalizeStringList(s.hideSelectors, `scenarios["${rawId}"].hideSelectors`),
      removeSelectors: normalizeStringList(s.removeSelectors, `scenarios["${rawId}"].removeSelectors`),
      blockUrls: normalizeStringList(s.blockUrls, `scenarios["${rawId}"].blockUrls`),
      expectStatus,
      ariaSelector: typeof s.ariaSelector === "string" && s.ariaSelector.trim() ? s.ariaSelector.trim() : "body",
      chromeBandHeight: scenarioChromeBandHeight,
      allowBlank: Boolean(s.allowBlank),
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

function matchesExpectedStatus(status, expectStatus) {
  if (status === null || status === undefined) return false;
  if (expectStatus === undefined || expectStatus === null) {
    return status >= 200 && status <= 399;
  }
  if (typeof expectStatus === "number") return status === expectStatus;
  if (Array.isArray(expectStatus)) return expectStatus.includes(status);
  if (typeof expectStatus === "object") {
    const min = expectStatus.min ?? 200;
    const max = expectStatus.max ?? 399;
    return status >= min && status <= max;
  }
  return status >= 200 && status <= 399;
}

function buildRouteMatcher(pattern) {
  if (pattern instanceof RegExp) return pattern;
  const str = String(pattern || "").trim();
  if (str.startsWith("/") && str.endsWith("/") && str.length > 2) {
    try {
      return new RegExp(str.slice(1, -1));
    } catch {}
  }
  if (str.includes("*") || /^[a-zA-Z]+:\/\//.test(str)) return str;
  return (url) => String(url?.href ?? url).includes(str);
}

function buildSelectorOverrideCss(hideSelectors = [], removeSelectors = []) {
  const parts = [];
  if (hideSelectors.length) {
    parts.push(`${hideSelectors.join(", ")} { visibility: hidden !important; }`);
  }
  if (removeSelectors.length) {
    parts.push(`${removeSelectors.join(", ")} { display: none !important; }`);
  }
  return parts.join("\n");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitPageDelay(page, ms) {
  if (!ms || ms <= 0) return;
  if (typeof page.waitForTimeout === "function") {
    await page.waitForTimeout(ms);
  } else {
    await sleep(ms);
  }
}

async function extractAriaSnapshot(page, ariaSelector, timeoutMs) {
  const selector = ariaSelector || "body";
  if (typeof page.locator === "function") {
    try {
      const locator = page.locator(selector);
      if (locator && typeof locator.ariaSnapshot === "function") {
        const snap = await locator.ariaSnapshot({ timeout: Math.min(timeoutMs, 10000) });
        if (typeof snap === "string") return snap;
      }
    } catch {
      // Fall through to in-page accessible-role/name tree extractor.
    }
  }

  if (typeof page.evaluate !== "function") return null;
  try {
    return await page.evaluate((rootSel) => {
      const root = document.querySelector(rootSel) || document.body;
      if (!root) return "";
      const IMPLICIT_ROLES = {
        A: (el) => (el.hasAttribute("href") ? "link" : ""),
        ARTICLE: () => "article",
        ASIDE: () => "complementary",
        BUTTON: () => "button",
        FOOTER: () => "contentinfo",
        FORM: () => "form",
        H1: () => "heading",
        H2: () => "heading",
        H3: () => "heading",
        H4: () => "heading",
        H5: () => "heading",
        H6: () => "heading",
        HEADER: () => "banner",
        IMG: () => "img",
        INPUT: (el) => {
          const t = (el.getAttribute("type") || "text").toLowerCase();
          if (t === "checkbox") return "checkbox";
          if (t === "radio") return "radio";
          if (t === "button" || t === "submit" || t === "reset") return "button";
          return "textbox";
        },
        LI: () => "listitem",
        MAIN: () => "main",
        NAV: () => "navigation",
        OL: () => "list",
        SECTION: () => "region",
        SELECT: () => "combobox",
        TABLE: () => "table",
        TEXTAREA: () => "textbox",
        UL: () => "list",
      };
      const lines = [];
      const MAX_LINES = 300;
      function getAccessibleName(el) {
        const ariaLabel = el.getAttribute("aria-label");
        if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
        const labelledBy = el.getAttribute("aria-labelledby");
        if (labelledBy) {
          const text = labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || "")
            .filter(Boolean)
            .join(" ");
          if (text) return text;
        }
        if (el.tagName === "IMG") return (el.getAttribute("alt") || "").trim();
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        return txt.slice(0, 120);
      }
      function walk(node, depth) {
        if (!node || node.nodeType !== 1 || lines.length >= MAX_LINES || depth > 12) return;
        const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
        if (style && (style.display === "none" || style.visibility === "hidden")) return;
        if (node.getAttribute("aria-hidden") === "true") return;
        const explicitRole = (node.getAttribute("role") || "").trim();
        const implicitFn = IMPLICIT_ROLES[node.tagName];
        const role = explicitRole || (implicitFn ? implicitFn(node) : "");
        let nextDepth = depth;
        if (role) {
          const name = getAccessibleName(node);
          const headingLevel = /^H([1-6])$/.exec(node.tagName)?.[1];
          const levelAttr = headingLevel ? ` [level=${headingLevel}]` : "";
          const quotedName = name ? ` "${name.replace(/"/g, '\\"')}"` : "";
          lines.push(`${"  ".repeat(depth)}- ${role}${quotedName}${levelAttr}`);
          nextDepth = depth + 1;
        }
        for (const child of node.children || []) {
          walk(child, nextDepth);
          if (lines.length >= MAX_LINES) break;
        }
      }
      walk(root, 0);
      return lines.join("\n");
    }, selector);
  } catch {
    return null;
  }
}

async function extractDomSnapshot(page) {
  if (typeof page.evaluate !== "function") {
    return { domSnapshot: { elements: [] }, headerBox: null };
  }
  try {
    const result = await page.evaluate(() => {
      const MAX_ELEMENTS = 400;
      const elements = [];
      let headerBox = null;
      const root = document.body;
      if (!root) return { elements, headerBox };

      function cssPath(el) {
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
          let seg = cur.tagName.toLowerCase();
          if (cur.id) {
            seg += `#${cur.id}`;
            parts.unshift(seg);
            break;
          }
          const parent = cur.parentElement;
          if (parent) {
            const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            if (siblings.length > 1) {
              seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
            }
          }
          parts.unshift(seg);
          cur = parent;
        }
        return parts.join(" > ");
      }

      const nodes = root.querySelectorAll("*");
      for (const el of nodes) {
        if (elements.length >= MAX_ELEMENTS) break;
        const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) {
          continue;
        }
        const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;

        const box = {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute("role") || "").trim() || null;
        if (!headerBox && (tag === "header" || role === "banner")) {
          headerBox = box;
        }
        const name = (el.getAttribute("aria-label") || el.getAttribute("alt") || "").trim() || null;
        let directText = "";
        for (const child of el.childNodes) {
          if (child.nodeType === 3) directText += child.textContent || "";
        }
        const text = directText.replace(/\s+/g, " ").trim().slice(0, 160);
        elements.push({
          path: cssPath(el),
          tag,
          role,
          name,
          text,
          box,
          styles: style
            ? {
                color: style.color,
                backgroundColor: style.backgroundColor,
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                display: style.display,
                position: style.position,
              }
            : {},
        });
      }
      return { elements, headerBox };
    });
    if (result && typeof result === "object" && Array.isArray(result.elements)) {
      return {
        domSnapshot: { elements: result.elements.slice(0, 400) },
        headerBox: result.headerBox || null,
      };
    }
    return { domSnapshot: { elements: [] }, headerBox: null };
  } catch {
    return { domSnapshot: { elements: [] }, headerBox: null };
  }
}

async function checkPageBlank(page) {
  if (typeof page.evaluate !== "function") return false;
  try {
    const info = await page.evaluate(() => {
      const body = document.body;
      if (!body) return { blank: true };
      const text = (body.innerText || "").trim();
      if (text.length > 0) return { blank: false };
      const media = body.querySelectorAll("img, svg, canvas, video");
      for (const el of media) {
        const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
        if (
          rect &&
          rect.width > 0 &&
          rect.height > 0 &&
          (!style || (style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"))
        ) {
          return { blank: false };
        }
      }
      return { blank: true };
    });
    return Boolean(info && info.blank === true);
  } catch {
    return false;
  }
}

/**
 * Deterministically capture a single scenario entry using an isolated
 * Playwright browser context with anti-flake stabilization, HTTP status guard,
 * blank-page guard, double-sample stability check, ARIA snapshot, and DOM snapshot.
 */
export async function captureScenarioEntry(
  entry,
  {
    browser,
    baseUrl = "",
    maxStableAttempts = 3,
    timeoutMs = 30000,
    sampleDelayMs = 80,
  } = {}
) {
  if (!browser || typeof browser.newContext !== "function") {
    throw new Error("captureScenarioEntry requires a valid Playwright browser instance");
  }

  const targetUrl = entry.url || resolveTargetUrl(entry, baseUrl);
  const viewport = entry.viewport || { name: "desktop", width: 1280, height: 800, scale: 1 };
  const scale = entry.scale ?? viewport.scale ?? viewport.deviceScaleFactor ?? 1;
  const pageErrors = [];
  const consoleErrors = [];

  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: scale,
    reducedMotion: "reduce",
  });

  try {
    if (Array.isArray(entry.blockUrls) && entry.blockUrls.length > 0 && typeof context.route === "function") {
      for (const pattern of entry.blockUrls) {
        await context.route(buildRouteMatcher(pattern), (route) => route.abort());
      }
    }

    const page = await context.newPage();

    if (typeof page.on === "function") {
      page.on("pageerror", (err) => {
        pageErrors.push(String(err?.message || err));
      });
      page.on("console", (msg) => {
        const type = typeof msg?.type === "function" ? msg.type() : msg?.type;
        if (type === "error") {
          const text = typeof msg?.text === "function" ? msg.text() : String(msg);
          consoleErrors.push(text);
        }
      });
    }

    let response;
    try {
      response = await page.goto(targetUrl, { waitUntil: "load", timeout: timeoutMs });
    } catch (err) {
      return {
        ok: false,
        id: entry.id,
        baselineState: "capture_error",
        captureStatus: "navigation_error",
        httpStatus: null,
        error: err?.message || String(err),
        pageErrors,
        consoleErrors,
      };
    }

    const httpStatus =
      typeof response?.status === "function"
        ? response.status()
        : typeof response?.status === "number"
          ? response.status
          : null;

    const isHttpUrl = /^https?:/i.test(targetUrl);
    if (httpStatus !== null || (isHttpUrl && entry.expectStatus !== undefined)) {
      if (!matchesExpectedStatus(httpStatus, entry.expectStatus)) {
        return {
          ok: false,
          id: entry.id,
          baselineState: "capture_error",
          captureStatus: "http_error",
          httpStatus,
          error: `Unexpected HTTP status ${httpStatus} for ${targetUrl}`,
          pageErrors,
          consoleErrors,
        };
      }
    }

    // 1. Inject stabilization CSS
    if (typeof page.addStyleTag === "function") {
      await page.addStyleTag({ content: STABILIZATION_CSS });
      // 2. Apply hideSelectors and removeSelectors
      const overrideCss = buildSelectorOverrideCss(entry.hideSelectors, entry.removeSelectors);
      if (overrideCss) {
        await page.addStyleTag({ content: overrideCss });
      }
    }

    // 3. Wait for selector, fonts, visible images, waitMs, and 2 rAF ticks
    if (entry.waitForSelector && typeof page.waitForSelector === "function") {
      try {
        await page.waitForSelector(entry.waitForSelector, { state: "visible", timeout: timeoutMs });
      } catch (err) {
        return {
          ok: false,
          id: entry.id,
          baselineState: "capture_error",
          captureStatus: "selector_timeout",
          httpStatus,
          error: `waitForSelector("${entry.waitForSelector}") failed: ${err?.message || err}`,
          pageErrors,
          consoleErrors,
        };
      }
    }

    if (typeof page.evaluate === "function") {
      try {
        await page.evaluate(async () => {
          if (document.fonts && document.fonts.ready) {
            try {
              await document.fonts.ready;
            } catch {}
          }
          const imgs = Array.from(document.querySelectorAll("img")).filter((img) => {
            const rect = img.getBoundingClientRect();
            const style = getComputedStyle(img);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== "hidden" &&
              style.display !== "none"
            );
          });
          await Promise.all(
            imgs.map((img) => {
              if (img.complete) return Promise.resolve();
              return new Promise((resolve) => {
                const done = () => resolve();
                img.addEventListener("load", done, { once: true });
                img.addEventListener("error", done, { once: true });
                setTimeout(done, 5000);
              });
            })
          );
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        });
      } catch {
        // Non-fatal in minimal environments without full DOM APIs
      }
    }

    if (entry.waitMs && entry.waitMs > 0) {
      await waitPageDelay(page, entry.waitMs);
    }

    // Blank-page guard
    if (!entry.allowBlank) {
      const isBlank = await checkPageBlank(page);
      if (isBlank) {
        return {
          ok: false,
          id: entry.id,
          baselineState: "capture_error",
          captureStatus: "blank_page",
          httpStatus,
          error: `Blank page detected at ${targetUrl}`,
          pageErrors,
          consoleErrors,
        };
      }
    }

    // 4. Double-sample stability capture
    const screenshotOpts = {
      type: "png",
      fullPage: entry.fullPage !== false,
      animations: "disabled",
    };
    const maxAttempts = Math.max(1, Number(maxStableAttempts) || 3);
    let pngBuffer = null;
    let stable = false;
    let attempts = 0;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;
        const first = Buffer.from(await page.screenshot(screenshotOpts));
        await waitPageDelay(page, sampleDelayMs);
        const second = Buffer.from(await page.screenshot(screenshotOpts));
        pngBuffer = second;
        if (first.equals(second)) {
          stable = true;
          break;
        }
      }
    } catch (err) {
      return {
        ok: false,
        id: entry.id,
        baselineState: "capture_error",
        captureStatus: "screenshot_error",
        httpStatus,
        error: `Screenshot failed: ${err?.message || err}`,
        pageErrors,
        consoleErrors,
      };
    }

    // 5. ARIA snapshot extraction
    const ariaSnapshot = await extractAriaSnapshot(page, entry.ariaSelector, timeoutMs);

    // 6. Lightweight DOM snapshot + <header> detection
    const { domSnapshot, headerBox } = await extractDomSnapshot(page);

    const dims = readPngDimensions(pngBuffer);
    const width = dims?.width ?? Math.round(viewport.width * scale);
    const height = dims?.height ?? Math.round(viewport.height * scale);

    return {
      ok: true,
      id: entry.id,
      pngBuffer,
      ariaSnapshot,
      domSnapshot,
      headerBox,
      httpStatus,
      attempts,
      stable,
      width,
      height,
      pageErrors,
      consoleErrors,
    };
  } finally {
    await context.close?.().catch(() => {});
  }
}
