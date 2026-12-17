import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

import { createProject } from "../packages/core/projects.mjs";
import { loadBundle, saveBundleDecision } from "../packages/core/bundles.mjs";
import {
  ALLOWED_BROWSERS,
  captureScenarioEntry,
  loadVisualConfig,
  readPngDimensions,
  resolvePlaywright,
  runVisualSuite,
} from "../packages/visual-engine/src/index.mjs";
import { DEFAULT_OSS_SCAN_DIRS, checkOssBoundary } from "../scripts/check-oss-boundary.mjs";

const STUDIO_CLI = fileURLToPath(new URL("../bin/studio.mjs", import.meta.url));

// Minimal valid RGBA PNG encoder for deterministic test fixtures
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (~c) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width, height, rgba = [30, 64, 175, 255]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const rowBytes = width * 4 + 1;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

/**
 * Create a clean mock Playwright browser that simulates context isolation,
 * routes, console/page errors, stabilization CSS, blank-page detection,
 * double-sample screenshots, ARIA snapshots, and DOM snapshots.
 */
function createMockBrowser(handler) {
  const stats = { contextsOpened: 0, contextsClosed: 0, closed: false };

  const browser = {
    stats,
    async newContext(contextOpts) {
      stats.contextsOpened++;
      const routes = [];
      let currentSpec = null;

      return {
        contextOpts,
        routes,
        async route(matcher, fn) {
          routes.push({ matcher, fn });
        },
        async newPage() {
          const listeners = { pageerror: [], console: [] };
          const styleTags = [];
          let screenshotIndex = 0;

          return {
            styleTags,
            on(event, fn) {
              if (listeners[event]) listeners[event].push(fn);
            },
            async goto(url, opts) {
              currentSpec = (await handler({ url, contextOpts, routes, opts })) || {};
              for (const err of currentSpec.pageErrors || []) {
                for (const fn of listeners.pageerror) fn(new Error(err));
              }
              for (const err of currentSpec.consoleErrors || []) {
                for (const fn of listeners.console) fn({ type: () => "error", text: () => err });
              }
              if (currentSpec.gotoError) {
                throw new Error(currentSpec.gotoError);
              }
              return {
                status: () => (currentSpec.status !== undefined ? currentSpec.status : 200),
              };
            },
            async addStyleTag(tag) {
              styleTags.push(tag.content);
            },
            async waitForSelector(sel) {
              if (currentSpec?.missingSelector === sel) {
                throw new Error(`Timeout waiting for ${sel}`);
              }
            },
            async waitForTimeout() {},
            async evaluate(fn) {
              const src = String(fn);
              if (src.includes("document.fonts")) return undefined;
              if (src.includes("blank: true")) {
                return { blank: Boolean(currentSpec?.isBlank) };
              }
              if (src.includes("IMPLICIT_ROLES")) {
                return currentSpec?.fallbackAria ?? '- main "Fallback Main"';
              }
              if (src.includes("MAX_ELEMENTS")) {
                return {
                  elements: currentSpec?.domElements ?? [
                    { path: "body > header", tag: "header", role: "banner", name: null, text: "Brand", box: { x: 0, y: 0, width: 1280, height: 72 }, styles: {} },
                    { path: "body > main", tag: "main", role: "main", name: null, text: "Hello", box: { x: 0, y: 72, width: 1280, height: 728 }, styles: {} },
                  ],
                  headerBox: currentSpec?.headerBox !== undefined
                    ? currentSpec.headerBox
                    : { x: 0, y: 0, width: 1280, height: 72 },
                };
              }
              return undefined;
            },
            async screenshot() {
              const samples = currentSpec?.screenshots;
              if (Array.isArray(samples) && samples.length > 0) {
                const buf = samples[Math.min(screenshotIndex, samples.length - 1)];
                screenshotIndex++;
                return buf;
              }
              screenshotIndex++;
              return makePng(contextOpts.viewport.width, contextOpts.viewport.height);
            },
            locator(selector) {
              if (currentSpec?.disableBuiltInAria) {
                return { selector };
              }
              return {
                selector,
                async ariaSnapshot() {
                  return currentSpec?.ariaSnapshot ?? `- document "${selector}"\n  - heading "Demo" [level=1]`;
                },
              };
            },
          };
        },
        async close() {
          stats.contextsClosed++;
        },
      };
    },
    async close() {
      stats.closed = true;
    },
  };

  return browser;
}

test("loadVisualConfig expands scenarios × viewports × browsers with safe IDs and validates inputs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-cfg-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cfgPath = path.join(tmp, "visual.config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      title: "App Visual Suite",
      baseUrl: "http://127.0.0.1:4173",
      browsers: ["chromium", "webkit"],
      viewports: [
        { name: "Desktop HD", width: 1440, height: 900 },
        { name: "Mobile", width: 390, height: 844, scale: 2 },
      ],
      chromeBandHeight: 72,
      scenarios: [
        { id: "Home Page!", path: "/", surface: "Marketing" },
        { id: "Pricing/Pro", path: "/pricing", viewports: ["Mobile"], browsers: ["chromium"], expectStatus: 200 },
      ],
    })
  );

  const cfg = loadVisualConfig(cfgPath);
  assert.deepEqual(ALLOWED_BROWSERS, ["chromium", "webkit", "firefox"]);
  assert.equal(cfg.expectedCount, 5);
  assert.equal(cfg.colorThreshold, 0.1);
  assert.equal(cfg.baselinesDir, ".visual-baselines");
  assert.equal(cfg.resolvedBaselinesDir, path.join(tmp, ".visual-baselines"));
  assert.deepEqual(
    cfg.entries.map((e) => e.id),
    [
      "home-page_chromium_desktop-hd",
      "home-page_webkit_desktop-hd",
      "home-page_chromium_mobile",
      "home-page_webkit_mobile",
      "pricing-pro_chromium_mobile",
    ]
  );
  assert.equal(cfg.entries[0].url, "http://127.0.0.1:4173/");
  assert.equal(cfg.entries[4].url, "http://127.0.0.1:4173/pricing");
  assert.equal(cfg.entries[2].scale, 2);
  assert.equal(cfg.entries[0].chromeBandHeight, 72);

  // Validation errors
  assert.throws(() => loadVisualConfig({ scenarios: [] }), /non-empty "scenarios"/);
  assert.throws(
    () => loadVisualConfig({ browsers: ["edge"], scenarios: [{ id: "a", url: "http://127.0.0.1/" }] }),
    /Unsupported browser/
  );
  assert.throws(
    () => loadVisualConfig({ scenarios: [{ id: "no-url" }] }),
    /must specify either "url" or "path"/
  );
  assert.throws(
    () => loadVisualConfig({ colorThreshold: 2, scenarios: [{ id: "a", url: "http://127.0.0.1/" }] }),
    /Invalid colorThreshold/
  );
  assert.throws(
    () =>
      loadVisualConfig({
        scenarios: [
          { id: "Foo Bar", url: "http://127.0.0.1/a" },
          { id: "foo-bar", url: "http://127.0.0.1/b" },
        ],
      }),
    /Duplicate expanded scenario matrix ID/
  );
});

test("resolvePlaywright resolves from explicit path, env var, and cwd node_modules, and gives actionable error when missing", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-pw-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Missing everywhere -> clear actionable error
  const emptyDir = path.join(tmp, "empty");
  fs.mkdirSync(emptyDir);
  const prevEnv = process.env.LESTRA_PLAYWRIGHT_PATH;
  delete process.env.LESTRA_PLAYWRIGHT_PATH;
  t.after(() => {
    if (prevEnv !== undefined) process.env.LESTRA_PLAYWRIGHT_PATH = prevEnv;
    else delete process.env.LESTRA_PLAYWRIGHT_PATH;
  });

  // Only assert missing if studio itself doesn't have playwright installed
  let studioHasPw = false;
  try {
    await resolvePlaywright({ cwd: emptyDir });
    studioHasPw = true;
  } catch (err) {
    assert.match(err.message, /Playwright is not installed/);
  }
  assert.equal(typeof studioHasPw, "boolean");

  // 2. Explicit file path
  const mockPwFile = path.join(tmp, "mock-pw.cjs");
  fs.writeFileSync(
    mockPwFile,
    `module.exports = { chromium: { launch: async () => ({ marker: "explicit" }) } };\n`
  );
  const explicit = await resolvePlaywright({ playwrightPath: mockPwFile });
  assert.equal((await explicit.chromium.launch()).marker, "explicit");

  // 3. Env var LESTRA_PLAYWRIGHT_PATH
  process.env.LESTRA_PLAYWRIGHT_PATH = mockPwFile;
  const fromEnv = await resolvePlaywright({ cwd: emptyDir });
  assert.equal((await fromEnv.chromium.launch()).marker, "explicit");
  delete process.env.LESTRA_PLAYWRIGHT_PATH;

  // 4. cwd/node_modules/playwright-core
  const pkgDir = path.join(tmp, "app", "node_modules", "playwright-core");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "playwright-core", main: "index.cjs" }));
  fs.writeFileSync(
    path.join(pkgDir, "index.cjs"),
    `module.exports = { chromium: { launch: async () => ({ marker: "cwd-core" }) } };\n`
  );
  // Keep the core-only fixture isolated even when TMPDIR sits inside Studio.
  const blocked = path.join(tmp, "app", "node_modules", "playwright");
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, "package.json"), JSON.stringify({ name: "playwright", exports: {} }));
  const fromCwd = await resolvePlaywright({ cwd: path.join(tmp, "app") });
  assert.equal((await fromCwd.chromium.launch()).marker, "cwd-core");
});

test("captureScenarioEntry handles stabilization, flaky retries, HTTP status guards, blank-page guard, and ARIA/DOM extraction", async () => {
  const stablePng = makePng(64, 48, [10, 20, 30, 255]);
  const flakyPng = makePng(64, 48, [200, 10, 10, 255]);
  assert.deepEqual(readPngDimensions(stablePng), { width: 64, height: 48 });

  const baseEntry = {
    id: "home_chromium_desktop",
    url: "http://127.0.0.1:4173/",
    browser: "chromium",
    viewport: { name: "desktop", width: 64, height: 48, scale: 1 },
    scale: 1,
    fullPage: true,
    hideSelectors: [".clock"],
    removeSelectors: [".cookie-banner"],
    blockUrls: ["analytics.example.com"],
    expectStatus: { min: 200, max: 399 },
    ariaSelector: "body",
  };

  // 1. Two matching samples -> stable: true, attempts: 1
  const bStable = createMockBrowser(() => ({
    status: 200,
    screenshots: [stablePng, stablePng],
    ariaSnapshot: '- main\n  - heading "Welcome" [level=1]',
  }));
  const resStable = await captureScenarioEntry(baseEntry, { browser: bStable, sampleDelayMs: 0 });
  assert.equal(resStable.ok, true);
  assert.equal(resStable.stable, true);
  assert.equal(resStable.attempts, 1);
  assert.equal(resStable.httpStatus, 200);
  assert.equal(resStable.width, 64);
  assert.equal(resStable.height, 48);
  assert.match(resStable.ariaSnapshot, /Welcome/);
  assert.equal(resStable.headerBox.height, 72);
  assert.equal(resStable.domSnapshot.elements.length, 2);
  assert.equal(bStable.stats.contextsOpened, 1);
  assert.equal(bStable.stats.contextsClosed, 1);

  // 2. Flaky first sample -> retries and succeeds on attempt 2
  const bFlaky = createMockBrowser(() => ({
    status: 200,
    screenshots: [flakyPng, stablePng, stablePng, stablePng],
    disableBuiltInAria: true,
    fallbackAria: '- banner "Header"',
  }));
  const resFlaky = await captureScenarioEntry(baseEntry, { browser: bFlaky, maxStableAttempts: 3, sampleDelayMs: 0 });
  assert.equal(resFlaky.ok, true);
  assert.equal(resFlaky.stable, true);
  assert.equal(resFlaky.attempts, 2);
  assert.equal(resFlaky.ariaSnapshot, '- banner "Header"');

  // 3. HTTP 500 -> capture_error (never valid!)
  const b500 = createMockBrowser(() => ({
    status: 500,
    pageErrors: ["Unhandled TypeError"],
    consoleErrors: ["Internal Server Error"],
  }));
  const res500 = await captureScenarioEntry(baseEntry, { browser: b500, sampleDelayMs: 0 });
  assert.equal(res500.ok, false);
  assert.equal(res500.baselineState, "capture_error");
  assert.equal(res500.captureStatus, "http_error");
  assert.equal(res500.httpStatus, 500);
  assert.deepEqual(res500.pageErrors, ["Unhandled TypeError"]);
  assert.equal(b500.stats.contextsClosed, 1);

  // 4. HTTP 404 with expectStatus: 404 -> valid
  const b404 = createMockBrowser(() => ({
    status: 404,
    screenshots: [stablePng, stablePng],
  }));
  const res404 = await captureScenarioEntry(
    { ...baseEntry, id: "not-found_chromium_desktop", expectStatus: 404 },
    { browser: b404, sampleDelayMs: 0 }
  );
  assert.equal(res404.ok, true);
  assert.equal(res404.httpStatus, 404);

  // 5. Blank page -> capture_error unless allowBlank
  const bBlank = createMockBrowser(() => ({
    status: 200,
    isBlank: true,
    screenshots: [stablePng, stablePng],
  }));
  const resBlank = await captureScenarioEntry(baseEntry, { browser: bBlank, sampleDelayMs: 0 });
  assert.equal(resBlank.ok, false);
  assert.equal(resBlank.baselineState, "capture_error");
  assert.equal(resBlank.captureStatus, "blank_page");

  const resAllowBlank = await captureScenarioEntry(
    { ...baseEntry, allowBlank: true },
    { browser: bBlank, sampleDelayMs: 0 }
  );
  assert.equal(resAllowBlank.ok, true);
});

test("runVisualSuite standard temporal mode compares baselines, verifies chrome groups, handles new/errors, and imports to Studio", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-run-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataRoot = path.join(tmp, "studio-data");
  const productDir = path.join(tmp, "product");
  const baselinesDir = path.join(productDir, ".visual-baselines");
  const outDir = path.join(tmp, "bundle-out");
  fs.mkdirSync(baselinesDir, { recursive: true });
  createProject({ id: "acme", name: "Acme", repoPath: productDir }, dataRoot);

  const baselinePng = makePng(120, 200, [20, 40, 80, 255]);
  const changedPng = makePng(120, 200, [20, 40, 95, 255]);
  const diffPng = makePng(120, 200, [255, 20, 147, 255]);

  // Pre-seed baselines for home & pricing; leave "new-page" without baseline; "broken" returns HTTP 500
  for (const id of ["home_chromium_desktop", "pricing_chromium_desktop"]) {
    fs.writeFileSync(path.join(baselinesDir, `${id}.png`), baselinePng);
    fs.writeFileSync(path.join(baselinesDir, `${id}.aria.json`), JSON.stringify({ snapshot: '- main\n  - heading "Old"' }));
    fs.writeFileSync(
      path.join(baselinesDir, `${id}.dom.json`),
      JSON.stringify({ elements: [{ path: "body > header", tag: "header", box: { x: 0, y: 0, width: 120, height: 32 } }] })
    );
  }

  let launches = 0;
  const browserLauncher = {
    chromium: {
      async launch() {
        launches++;
        return createMockBrowser(({ url }) => {
          if (url.endsWith("/broken")) return { status: 500 };
          return {
            status: 200,
            screenshots: [changedPng, changedPng],
            ariaSnapshot: url.endsWith("/pricing") ? '- main\n  - heading "New"' : '- main\n  - heading "Old"',
            headerBox: { x: 0, y: 0, width: 120, height: 32 },
          };
        });
      },
    },
  };

  const deps = {
    compareVisualPair({ beforeAria, afterAria, chromeBand }) {
      const ariaChanged = beforeAria !== afterAria;
      return {
        diffPct: 2.5,
        alignedDiffPct: 1.25,
        diffPng,
        bands: { version: 1, bands: [{ type: "matched", yBefore: 0, yAfter: 0, height: 200 }], markers: [] },
        ariaFindings: ariaChanged ? [{ severity: "high", detail: "Heading text changed" }] : [],
        domFindings: [],
        chromeBandHash: chromeBand ? "hdr-hash-abc" : null,
      };
    },
    verifyChromeGroups(entries) {
      const eligible = entries.filter((e) => e.chromeBandHash === "hdr-hash-abc" && e.ariaFindings.length === 0);
      return [
        {
          id: "chrome-hdr-1",
          verified: true,
          label: "Header · desktop",
          viewport: "desktop",
          browser: "chromium",
          itemIds: eligible.map((e) => e.id),
          excludedIds: entries.filter((e) => !eligible.includes(e)).map((e) => e.id),
        },
      ];
    },
  };

  const result = await runVisualSuite({
    config: {
      title: "Release Regression",
      baseUrl: "http://127.0.0.1:4173",
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 120, height: 200 }],
      chromeBandHeight: 32,
      scenarios: [
        { id: "home", path: "/", title: "Home", surface: "Core" },
        { id: "pricing", path: "/pricing", title: "Pricing", surface: "Marketing" },
        { id: "new-page", path: "/new", title: "New Page", surface: "Marketing" },
        { id: "broken", path: "/broken", title: "Broken", surface: "Core" },
      ],
    },
    productDir,
    baselinesDir,
    outDir,
    projectId: "acme",
    bundleId: "vrt-release-1",
    importToStudio: true,
    note: "Initial visual regression run",
    browserLauncher,
    rootDir: dataRoot,
    deps,
    sampleDelayMs: 0,
  });

  assert.equal(launches, 1, "Expected 1 browser instance reused across all chromium scenarios");
  assert.equal(result.ok, true);
  assert.equal(result.bundle.id, "vrt-release-1");
  assert.equal(result.bundle.kind, "regression");
  assert.equal(result.bundle.source, "visual-engine");
  assert.equal(result.bundle.run.axis, "baseline");
  assert.equal(result.bundle.run.expectedCount, 4);
  assert.equal(result.bundle.run.executedCount, 4);
  assert.equal(result.bundle.run.failedCaptureCount, 1);
  assert.ok(result.urls.local.includes("review=vrt-release-1"));

  const loaded = loadBundle("acme", "vrt-release-1", dataRoot);
  assert.equal(loaded.items.length, 4);

  const byId = new Map(loaded.items.map((i) => [i.id, i]));
  const home = byId.get("home_chromium_desktop");
  assert.equal(home.baselineState, "existing");
  assert.equal(home.diffImage, "diffs/home_chromium_desktop.png");
  assert.equal(home.eval.diffPct, 2.5);
  assert.equal(home.eval.alignedDiffPct, 1.25);
  assert.equal(home.bands.version, 1);
  assert.equal(home.chromeGroupId, "chrome-hdr-1");

  const pricing = byId.get("pricing_chromium_desktop");
  assert.equal(pricing.eval.ariaFindings.length, 1);
  assert.equal(pricing.chromeGroupId, undefined);

  const newItem = byId.get("new-page_chromium_desktop");
  assert.equal(newItem.baselineState, "new");
  assert.equal(newItem.afterImage, "depois/new-page_chromium_desktop.png");
  assert.ok(fs.existsSync(path.join(outDir, "depois", "new-page_chromium_desktop.aria.json")));
  assert.ok(fs.existsSync(path.join(outDir, "depois", "new-page_chromium_desktop.dom.json")));

  const broken = byId.get("broken_chromium_desktop");
  assert.equal(broken.baselineState, "capture_error");
  assert.equal(broken.eval.captureStatus, "http_error");
});

test("runVisualSuite crossBrowser mode pairs reference vs secondary browser with axis=cross_browser and blocks promotion", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-xb-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataRoot = path.join(tmp, "studio-data");
  const outDir = path.join(tmp, "xb-out");
  createProject({ id: "acme", name: "Acme" }, dataRoot);

  const chromiumPng = makePng(100, 100, [10, 120, 200, 255]);
  const webkitPng = makePng(100, 100, [10, 125, 200, 255]);
  const launchedBrowsers = [];

  const browserLauncher = async (browserName) => {
    launchedBrowsers.push(browserName);
    return createMockBrowser(() => ({
      status: 200,
      screenshots: browserName === "chromium" ? [chromiumPng, chromiumPng] : [webkitPng, webkitPng],
    }));
  };

  const deps = {
    compareVisualPair() {
      return { diffPct: 0.4, alignedDiffPct: 0.4, ariaFindings: [], domFindings: [] };
    },
    verifyChromeGroups() {
      return [];
    },
  };

  const result = await runVisualSuite({
    config: {
      title: "Cross-Browser Parity",
      baseUrl: "http://127.0.0.1:4173",
      browsers: ["chromium", "webkit"],
      viewports: [{ name: "desktop", width: 100, height: 100 }],
      scenarios: [{ id: "checkout", path: "/checkout", title: "Checkout" }],
    },
    outDir,
    projectId: "acme",
    bundleId: "xb-parity",
    crossBrowser: true,
    importToStudio: true,
    browserLauncher,
    rootDir: dataRoot,
    deps,
    sampleDelayMs: 0,
  });

  assert.deepEqual(launchedBrowsers, ["chromium", "webkit"]);
  assert.equal(result.bundle.run.axis, "cross_browser");
  assert.equal(result.bundle.items.length, 1);

  const item = result.bundle.items[0];
  assert.equal(item.id, "checkout_chromium-vs-webkit_desktop");
  assert.equal(item.beforeLabel, "chromium");
  assert.equal(item.afterLabel, "webkit");
  assert.deepEqual(item.sideLabels, { before: "chromium", after: "webkit" });

  // Approving a cross-browser item must NEVER make it eligible for baseline promotion
  saveBundleDecision(
    "acme",
    "xb-parity",
    item.id,
    { status: "approved", expectedRound: 1, expectedPairHash: item.pairHash },
    dataRoot
  );
  const feedback = JSON.parse(
    execFileSync(process.execPath, [STUDIO_CLI, "feedback", "--project", "acme", "--json"], {
      env: { ...process.env, STUDIO_DATA_DIR: dataRoot },
      encoding: "utf8",
    })
  );
  assert.deepEqual(feedback.bundles[0].eligibleBaselinePromotions, []);
});

test("studio vrt CLI exposes help, validates arguments, and dynamically loads visual-engine", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-cli-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataRoot = path.join(tmp, "studio-data");
  createProject({ id: "cli-demo", name: "CLI Demo" }, dataRoot);

  // Help mentions all three vrt subcommands
  const help = execFileSync(process.execPath, [STUDIO_CLI, "help"], { encoding: "utf8" });
  assert.match(help, /lestra-studio vrt test/);
  assert.match(help, /lestra-studio vrt promote/);
  assert.match(help, /lestra-studio vrt revert/);

  // Validation errors exit non-zero with usage messages
  for (const args of [["vrt"], ["vrt", "test"], ["vrt", "promote"], ["vrt", "revert"]]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [STUDIO_CLI, ...args], {
          env: { ...process.env, STUDIO_DATA_DIR: dataRoot },
          stdio: "pipe",
        }),
      /Usage: lestra-studio vrt/
    );
  }

  // End-to-end CLI `studio vrt test --json` with a mock playwright module via --playwright-path
  const pngB64 = makePng(32, 24, [15, 118, 110, 255]).toString("base64");
  const mockPw = path.join(tmp, "mock-playwright.cjs");
  fs.writeFileSync(
    mockPw,
    `const buf = Buffer.from(${JSON.stringify(pngB64)}, "base64");
module.exports = {
  chromium: {
    async launch() {
      return {
        async newContext() {
          return {
            async route() {},
            async newPage() {
              return {
                on() {},
                async goto() { return { status: () => 200 }; },
                async addStyleTag() {},
                async waitForTimeout() {},
                async evaluate(fn) {
                  const s = String(fn);
                  if (s.includes("blank: true")) return { blank: false };
                  if (s.includes("MAX_ELEMENTS")) return { elements: [], headerBox: null };
                  return undefined;
                },
                async screenshot() { return buf; },
                locator() { return { async ariaSnapshot() { return '- main "CLI"'; } }; },
              };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
  },
};\n`
  );

  const cfgPath = path.join(tmp, "visual.config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      title: "CLI Smoke VRT",
      baseUrl: "http://127.0.0.1:4173",
      viewports: [{ name: "desktop", width: 32, height: 24 }],
      scenarios: [{ id: "landing", path: "/" }],
    })
  );

  const out = JSON.parse(
    execFileSync(
      process.execPath,
      [
        STUDIO_CLI,
        "vrt",
        "test",
        "--project",
        "cli-demo",
        "--config",
        cfgPath,
        "--id",
        "cli-vrt-1",
        "--assessment",
        "Inspect the new route",
        "--out",
        path.join(tmp, "cli-out"),
        "--playwright-path",
        mockPw,
        "--json",
      ],
      { env: { ...process.env, STUDIO_DATA_DIR: dataRoot }, encoding: "utf8" }
    )
  );

  assert.equal(out.ok, true);
  assert.equal(out.bundleId, "cli-vrt-1");
  const { agentAssessment } = loadBundle("cli-demo", out.bundleId, dataRoot);
  assert.equal(agentAssessment.summary, "Inspect the new route");
  assert.equal(agentAssessment.source, "agent");
  assert.equal(agentAssessment.recommendations[0].source, "engine");
  assert.equal(out.axis, "baseline");
  assert.equal(out.counts.total, 1);
  assert.ok(out.urls.local.includes("review=cli-vrt-1"));
});

test("OSS boundary scanner includes packages/visual-engine and packages/e2e-engine", (t) => {
  assert.ok(DEFAULT_OSS_SCAN_DIRS.includes("packages/visual-engine"));
  assert.ok(DEFAULT_OSS_SCAN_DIRS.includes("packages/e2e-engine"));

  const clean = checkOssBoundary();
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.violations, []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-oss-ve-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, "packages", "visual-engine", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, "packages", "visual-engine", "src", "leak.mjs"),
    'export const bad = "/' + 'Users/example/private";\n'
  );
  const probe = checkOssBoundary({ rootDir: tmp });
  assert.equal(probe.ok, false);
  assert.equal(probe.violations[0].file, "packages/visual-engine/src/leak.mjs");
});

test("optional real Playwright capture smoke test when Playwright is installed on disk", async (t) => {
  let pw;
  try {
    pw = await resolvePlaywright();
  } catch {
    t.skip("Playwright not installed in this environment");
    return;
  }

  let browser;
  try {
    browser = await pw.chromium.launch({ headless: true });
  } catch (err) {
    t.skip(`Playwright chromium binary unavailable: ${err.message}`);
    return;
  }
  t.after(() => browser.close().catch(() => {}));

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="margin:0"><header style="height:48px;background:#111;color:#fff">Nav</header><main><h1>Real Capture</h1></main></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const cap = await captureScenarioEntry(
    {
      id: "real_chromium_desktop",
      url: `http://127.0.0.1:${port}/`,
      browser: "chromium",
      viewport: { name: "desktop", width: 320, height: 240, scale: 1 },
      scale: 1,
      fullPage: true,
    },
    { browser, sampleDelayMs: 20 }
  );

  assert.equal(cap.ok, true);
  assert.equal(cap.stable, true);
  assert.equal(cap.httpStatus, 200);
  assert.equal(cap.width, 320);
  assert.ok(cap.headerBox && cap.headerBox.height === 48);
  assert.match(String(cap.ariaSnapshot || ""), /Real Capture/);
});

test("loadVisualConfig inherits top-level defaults and supports runtime baseUrl override", () => {
  const cfg = loadVisualConfig(
    {
      baseUrl: "http://127.0.0.1:3000",
      waitMs: 400,
      removeSelectors: ["#chat-widget", "#cookie-banner"],
      hideSelectors: [".live-clock"],
      blockUrls: ["analytics.example"],
      scenarios: [
        { id: "home", path: "/" },
        {
          id: "pricing",
          path: "/pricing",
          waitMs: 150,
          removeSelectors: ["#cookie-banner", "#promo-bar"],
          blockUrls: ["fonts.example"],
        },
      ],
    },
    process.cwd(),
    { baseUrl: "https://staging.example.test" }
  );

  assert.equal(cfg.baseUrl, "https://staging.example.test");
  assert.equal(cfg.scenarios[0].url, "https://staging.example.test/");
  assert.equal(cfg.scenarios[0].waitMs, 400);
  assert.deepEqual(cfg.scenarios[0].removeSelectors, ["#chat-widget", "#cookie-banner"]);
  assert.deepEqual(cfg.scenarios[0].hideSelectors, [".live-clock"]);
  assert.deepEqual(cfg.scenarios[0].blockUrls, ["analytics.example"]);

  assert.equal(cfg.scenarios[1].url, "https://staging.example.test/pricing");
  assert.equal(cfg.scenarios[1].waitMs, 150);
  assert.deepEqual(cfg.scenarios[1].removeSelectors, ["#chat-widget", "#cookie-banner", "#promo-bar"]);
  assert.deepEqual(cfg.scenarios[1].blockUrls, ["analytics.example", "fonts.example"]);
});

test("real Playwright full-page capture loads below-the-fold loading=lazy images", async (t) => {
  let pw;
  try {
    pw = await resolvePlaywright();
  } catch {
    t.skip("Playwright not installed in this environment");
    return;
  }

  let browser;
  try {
    browser = await pw.chromium.launch({ headless: true });
  } catch (err) {
    t.skip(`Playwright chromium binary unavailable: ${err.message}`);
    return;
  }
  t.after(() => browser.close().catch(() => {}));

  const lazyPng = makePng(120, 120, [220, 38, 38, 255]);
  let lazyRequested = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/lazy.png") {
      lazyRequested += 1;
      res.writeHead(200, { "content-type": "image/png", "content-length": String(lazyPng.length) });
      res.end(lazyPng);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="margin:0;background:#fff">
      <div style="height:2600px;background:#f8fafc">Top spacer</div>
      <img id="belowFold" src="/lazy.png" loading="lazy" width="120" height="120" alt="Lazy target" style="display:block">
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const cap = await captureScenarioEntry(
    {
      id: "lazy_chromium_desktop",
      url: `http://127.0.0.1:${port}/`,
      browser: "chromium",
      viewport: { name: "desktop", width: 320, height: 300, scale: 1 },
      scale: 1,
      fullPage: true,
    },
    { browser, sampleDelayMs: 20 }
  );

  assert.equal(cap.ok, true);
  assert.ok(lazyRequested >= 1, "expected below-the-fold loading=lazy image to be requested before screenshot");
  assert.ok(cap.height >= 2700, `expected tall full-page screenshot, got height=${cap.height}`);
});
