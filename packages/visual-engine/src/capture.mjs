import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ALLOWED_BROWSERS, loadVisualConfig as expandConfig, resolveTargetUrl } from "./config.mjs";
import { normalizeCaptureRuntime } from "./docker.mjs";

export { ALLOWED_BROWSERS };

function captureOptions(raw, defaults = {}) {
  const waitUntil = raw.waitUntil ?? defaults.waitUntil ?? "load";
  const fontWaitMs = raw.fontWaitMs ?? defaults.fontWaitMs ?? 4000;
  const antiAliasTolerance = raw.antiAliasTolerance ?? defaults.antiAliasTolerance ?? 0.12;
  const reducedMotion = raw.reducedMotion ?? defaults.reducedMotion ?? "reduce";
  if (!["load", "networkidle", "domcontentloaded"].includes(waitUntil)) throw new Error("Invalid waitUntil");
  if (!Number.isFinite(fontWaitMs) || fontWaitMs < 0) throw new Error("Invalid fontWaitMs");
  if (!Number.isFinite(antiAliasTolerance) || antiAliasTolerance < 0 || antiAliasTolerance > 1) {
    throw new Error("Invalid antiAliasTolerance");
  }
  if (!["reduce", "no-preference"].includes(reducedMotion)) throw new Error("Invalid reducedMotion");
  return { waitUntil, fontWaitMs: Math.min(fontWaitMs, 30000), antiAliasTolerance, reducedMotion };
}

export function loadVisualConfig(source, baseDir, overrides) {
  const file = typeof source === "string" ? path.resolve(baseDir || process.cwd(), source) : null;
  if (file && !fs.existsSync(file)) throw new Error("Visual config not found: " + file);
  let raw = source;
  if (file) {
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      throw new Error("Failed to parse visual config " + file + ": " + err.message);
    }
  }
  const config = expandConfig(raw, baseDir || (file && path.dirname(file)), overrides);
  config.configPath = file;
  config.capture = normalizeCaptureRuntime(raw, overrides);
  Object.assign(config, captureOptions(raw));
  let index = 0;
  for (const [i, scenario] of config.scenarios.entries()) {
    const opts = captureOptions(raw.scenarios[i], config);
    Object.assign(scenario, opts);
    for (let n = 0; n < scenario.browsers.length * scenario.viewports.length; n++) {
      Object.assign(config.entries[index++], opts);
    }
  }
  return config;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = path.resolve(__dirname, "..", "..", "..");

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
const TRANSPARENT_GIF_1X1 = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);

function matchesRoutePattern(matcher, urlStr) {
  if (!urlStr) return false;
  if (typeof matcher === "function") {
    try { return Boolean(matcher(urlStr)); } catch { return false; }
  }
  if (matcher instanceof RegExp) return matcher.test(urlStr);
  if (typeof matcher === "string") {
    if (matcher.includes("*")) {
      const escaped = matcher.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
      return new RegExp(`^${escaped}$`).test(urlStr);
    }
    return urlStr.includes(matcher);
  }
  return false;
}

function neutralizeBlockedRoute(route) {
  if (typeof route?.fulfill !== "function") return route.abort();
  const rtype = typeof route.request?.()?.resourceType === "function" ? route.request().resourceType() : "";
  if (rtype === "script") {
    return route.fulfill({ status: 200, contentType: "application/javascript; charset=utf-8", body: "" });
  }
  if (rtype === "stylesheet") {
    return route.fulfill({ status: 200, contentType: "text/css; charset=utf-8", body: "" });
  }
  if (rtype === "image") {
    return route.fulfill({ status: 200, contentType: "image/gif", body: TRANSPARENT_GIF_1X1 });
  }
  return route.fulfill({ status: 204, body: "" });
}

export async function captureScenarioEntry(
  entry,
  {
    browser,
    baseUrl = "",
    maxStableAttempts = 3,
    timeoutMs = 30000,
    sampleDelayMs = 80,
    waitUntil: defaultWaitUntil,
    fontWaitMs: defaultFontWaitMs,
    reducedMotion: defaultReducedMotion,
  } = {}
) {
  if (!browser || typeof browser.newContext !== "function") {
    throw new Error("captureScenarioEntry requires a valid Playwright browser instance");
  }

  const { waitUntil, fontWaitMs, reducedMotion } = captureOptions(entry, {
    waitUntil: defaultWaitUntil, fontWaitMs: defaultFontWaitMs, reducedMotion: defaultReducedMotion,
  });
  const targetUrl = entry.url || resolveTargetUrl(entry, baseUrl);
  const viewport = entry.viewport || { name: "desktop", width: 1280, height: 800, scale: 1 };
  const scale = entry.scale ?? viewport.scale ?? viewport.deviceScaleFactor ?? 1;
  const pageErrors = [];
  const consoleErrors = [];
  const blockedUrls = new Set();
  const blockedMatchers = Array.isArray(entry.blockUrls)
    ? entry.blockUrls.map(buildRouteMatcher)
    : [];

  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: scale,
    reducedMotion,
  });

  try {
    if (blockedMatchers.length > 0 && typeof context.route === "function") {
      for (const matcher of blockedMatchers) {
        await context.route(matcher, (route) => {
          const reqUrl = typeof route?.request?.()?.url === "function" ? route.request().url() : "";
          if (reqUrl) blockedUrls.add(reqUrl);
          return neutralizeBlockedRoute(route);
        });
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
          const locUrl = typeof msg?.location === "function" ? String(msg.location()?.url || "") : "";
          if (
            blockedMatchers.length > 0 &&
            /Failed to load resource: net::ERR_(?:FAILED|BLOCKED_BY_CLIENT)/i.test(text) &&
            (blockedUrls.has(locUrl) ||
              blockedMatchers.some((m) => matchesRoutePattern(m, locUrl) || matchesRoutePattern(m, text)))
          ) {
            return;
          }
          consoleErrors.push(text);
        }
      });
    }

    let response;
    try {
      response = await page.goto(targetUrl, { waitUntil, timeout: timeoutMs });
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
        const shouldScrollLazy = entry.fullPage !== false && entry.scrollLazy !== false;
        await page.evaluate(async ({ scrollThrough, fontWaitMs }) => {
          // A preload can switch rel after window.load. Wait for the sheet, then force
          // layout so the font set sees faces requested by the newly applied rules.
          const links = [...document.querySelectorAll('link[rel~="preload"][as="style"], link[rel~="stylesheet"]')];
          const pending = link => !link.disabled && link.isConnected && !link.sheet &&
            (link.relList.contains("stylesheet") || link.hasAttribute("onload") || link.onload);
          const deadline = performance.now() + Math.min(fontWaitMs, 4000);
          while (links.some(pending) && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          void document.documentElement.offsetHeight;
          if (document.fonts && fontWaitMs) {
            await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, fontWaitMs))]);
          }
          const forceEager = () => {
            document.querySelectorAll('img[loading="lazy"], iframe[loading="lazy"]').forEach((el) => {
              try { el.loading = "eager"; } catch {}
              el.setAttribute("loading", "eager");
            });
          };
          forceEager();

          // Scroll through full-page documents in viewport steps so IntersectionObserver-driven
          // lazy images and reveal blocks trigger before returning cleanly to y=0.
          if (scrollThrough && typeof window.scrollTo === "function") {
            const vh = Math.max(200, window.innerHeight || 800);
            const maxSteps = 30;
            const totalH = Math.max(
              document.documentElement?.scrollHeight || 0,
              document.body?.scrollHeight || 0
            );
            if (totalH > vh + 32) {
              const step = Math.max(Math.round(vh * 0.85), Math.ceil(totalH / maxSteps));
              for (let y = step; y < totalH; y += step) {
                window.scrollTo(0, y);
                await new Promise((r) => setTimeout(r, 30));
              }
              window.scrollTo(0, totalH);
              await new Promise((r) => setTimeout(r, 40));
              window.scrollTo(0, 0);
              forceEager();
              await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            }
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
            imgs.map(async (img) => {
              if (!img.complete) {
                await new Promise((resolve) => {
                  const done = () => resolve();
                  img.addEventListener("load", done, { once: true });
                  img.addEventListener("error", done, { once: true });
                  setTimeout(done, 5000);
                });
              }
              if (img.naturalWidth > 0 && typeof img.decode === "function") {
                try {
                  await Promise.race([
                    img.decode(),
                    new Promise((r) => setTimeout(r, 2000)),
                  ]);
                } catch {}
              }
            })
          );
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }, { scrollThrough: shouldScrollLazy, fontWaitMs });
      } catch {
        // Non-fatal in minimal environments without full DOM APIs
      }
    }

    if (entry.waitMs && entry.waitMs > 0) {
      await waitPageDelay(page, entry.waitMs);
    }

    if (typeof page.evaluate === "function") {
      await page.evaluate(async timeout => {
        void document.documentElement.offsetHeight;
        if (document.fonts && timeout) {
          await Promise.race([document.fonts.ready, new Promise(resolve => setTimeout(resolve, timeout))]);
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, fontWaitMs);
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
