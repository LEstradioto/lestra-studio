import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { importBundle } from "../packages/core/bundles.mjs";
import { encodePng } from "../packages/visual-engine/src/png.mjs";
import { acmeServer } from "./acme-server.mjs";

const project = "acme-demo";
const PINK = [255, 46, 147];

/** White page with one solid box; `noise` shifts the background by a few levels. */
function png(width, height, { box = null, noise = 0 } = {}) {
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const inside = box && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = inside ? 20 : 255 - noise;
    }
  }
  return encodePng(width, height, rgba);
}

const DIFF_ITEMS = [
  { id: "pricing", title: "Pricing", smart: false },
  { id: "long-page", title: "Long page", tall: true, smart: true },
  { id: "footer", title: "Footer", smart: true },
];

/** A regression run with every kind of item. `withMask` ships the engine's own diff PNG. */
function regressionBundle(projectsDir, { id = "vrt-run", newCount = 2, diffs = DIFF_ITEMS, errors = ["blank_page", "blank_page", "http_error"], withMask = false, round = 1 } = {}) {
  const dir = path.join(path.dirname(projectsDir), id);
  for (const sub of ["antes", "depois", "diffs"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const items = diffs.map(({ id, title, tall, smart }, i) => {
    const [w, h] = tall ? [200, 2400] : [320, 200];
    fs.writeFileSync(path.join(dir, `antes/${id}.png`), png(w, h, { box: { x: 20, y: 20, w: 60, h: 40 } }));
    fs.writeFileSync(path.join(dir, `depois/${id}.png`), png(w, h, { box: { x: 120, y: 20 + i, w: 60, h: 40 }, noise: 6 }));
    if (withMask) fs.writeFileSync(path.join(dir, `diffs/${id}.png`), png(w, h));
    return {
      id, title, baselineState: "existing", beforeImage: `antes/${id}.png`, afterImage: `depois/${id}.png`,
      ...(withMask && { diffImage: `diffs/${id}.png` }),
      dimensions: { before: { w, h }, after: { w, h } },
      eval: {
        diffPct: 1.234, rawDiffPct: 1.234, alignedDiffPct: 0.2, rawDiffPixels: 4800, ssim: 0.994, phashSimilarity: 0.981,
        httpStatus: 200, attempts: 2, smartPass: smart, ariaFindings: [], domFindings: [],
      },
    };
  });
  for (let i = 1; i <= newCount; i++) {
    const name = `new-${String(i).padStart(3, "0")}`;
    fs.writeFileSync(path.join(dir, `depois/${name}.png`), png(64, 40, { box: { x: i % 40, y: 4 * round, w: 8, h: 8 } }));
    items.push({ id: name, title: `New route ${i}`, baselineState: "new", afterImage: `depois/${name}.png`, eval: { diffPct: null, httpStatus: 200 } });
  }
  errors.forEach((captureStatus, i) => items.push({
    id: `broken-${i + 1}`, title: `Broken ${i + 1}`, baselineState: "capture_error", eval: { diffPct: null, captureStatus, status: "error" },
  }));
  fs.writeFileSync(path.join(dir, "same.png"), png(64, 40));
  items.push({ id: "same", title: "Same", baselineState: "existing", beforeImage: "same.png", afterImage: "same.png", eval: { diffPct: 0 } });
  fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({ schemaVersion: 2, id, title: id, kind: "regression", items }));
  return importBundle(project, dir, {}, projectsDir);
}

/**
 * Studio in Chromium. `assessment` and the batch endpoint belong to the backend half of this feature, so
 * they are served here: decisions made through the mock show up in every later state response.
 */
async function studio(t, { bundle, assessment, reducedMotion = "no-preference" } = {}) {
  const { origin, projectsDir } = await acmeServer(t);
  const imported = bundle === null ? null : regressionBundle(projectsDir, bundle);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    delete window.EventSource; // fall back to polling /api/state, which the test controls
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } });
  });

  const decisions = new Map();
  let edits = 0;
  async function currentState() {
    const state = await (await fetch(origin + "/api/state")).json();
    const target = state.projects[0].bundles.find(b => b.id === "vrt-run");
    if (target) {
      if (assessment) target.agentAssessment = assessment;
      for (const item of target.items) Object.assign(item, decisions.get(item.id));
    }
    state.revision += `-${edits}`;
    return state;
  }
  await page.route("**/api/state*", async route => route.fulfill({ json: await currentState() }));
  const batches = [];
  const replies = [];
  await page.route("**/batch-decision", async route => {
    const body = route.request().postDataJSON();
    batches.push({ path: new URL(route.request().url()).pathname, body });
    const failure = replies.shift();
    if (failure) return route.fulfill({ status: failure.status, json: failure.json });
    const before = (await currentState()).projects[0].bundles.find(b => b.id === "vrt-run").items;
    const entries = body.restoreEntries || body.itemIds.map(itemId => ({ itemId, status: body.status }));
    const previousStates = entries.map(({ itemId }) => {
      const item = before.find(i => i.id === itemId);
      return { itemId, hadEntry: item.decision !== "pending", status: item.decision, comment: item.comment, expectedHash: item.pairHash };
    });
    for (const { itemId, status } of entries) decisions.set(itemId, { decision: status, unread: false });
    edits += 1;
    return route.fulfill({ json: {
      ok: true, updatedIds: entries.map(e => e.itemId), previousStates, appliedAt: `2026-12-17T15:00:0${edits}.000Z`,
      status: body.status || "restore", batchKind: body.batchKind, state: await currentState(),
    } });
  });

  const open = async (query = "") => {
    await page.goto(`${origin}/?project=${project}&mode=design&review=vrt-run${query}`);
    await page.waitForSelector("#designDock");
  };
  const inspector = () => page.locator("#designInspector").evaluate(el => {
    const { root } = el._els;
    return { ...el.getState(), id: el._item.itemId, data: { ...root.dataset } };
  });
  const until = (body, arg) => page.waitForFunction(body, arg);
  const onItem = id => until(want => document.querySelector("#designInspector")?._item?.itemId === want, id);
  const flipping = want => until(w => document.querySelector("#designInspector")?.getState?.().autoPanicActive === w, want);
  const stored = key => page.evaluate(k => localStorage.getItem(k), key);
  const tiles = () => page.locator("#designStripTrack .fs-tile").evaluateAll(els => els.map(e => e.dataset.designId));
  return { origin, page, open, inspector, until, onItem, flipping, stored, tiles, batches, replies, imported, projectsDir, key: k => page.keyboard.press(k) };
}

/** Pixels of the visible pink layers, read back from the diff canvases. */
const pinkPixels = page => page.locator("#designInspector").evaluate(el => {
  const root = el._els.root;
  const scope = root.dataset.columns === "on" ? root.querySelectorAll(".eb-col:not([hidden]) canvas") : root.querySelectorAll(".eb-frame canvas");
  return [...scope].map(canvas => {
    if (canvas.hidden || !canvas.checkVisibility()) return null;
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const colors = new Set();
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3]) { count += 1; colors.add(`${data[i]},${data[i + 1]},${data[i + 2]}`); }
    return { count, colors: [...colors] };
  });
});

test("Chromium: Auto-Panic survives navigation, idles on single images, resumes, and stops on P, Esc or another lens", async t => {
  const { page, open, inspector, until, onItem, flipping, stored, key } = await studio(t, { bundle: {} });
  await open("&filter=all&item=pricing");
  await onItem("pricing");
  assert.equal((await inspector()).autoPanicActive, false, "off until asked for");
  await key("p");
  await flipping(true);
  assert.equal(await stored("ls_auto_panic"), "1");
  assert.equal((await inspector()).autoPanicMs, 250);
  for (const side of ["before", "after", "before"]) await until(s => document.querySelector("#designInspector")._els.root.dataset.show === s, side);

  await key("ArrowRight");
  await onItem("long-page");
  await flipping(true);
  await key("ArrowRight");
  await onItem("footer");
  await key("ArrowRight");
  await onItem("new-001");
  assert.equal((await inspector()).autoPanicActive, false, "nothing to flip on a single capture");
  assert.equal(await stored("ls_auto_panic"), "1");
  await key("ArrowLeft");
  await onItem("footer");
  await flipping(true);

  // Filmstrip picks, filter switches and decisions keep it going too.
  await page.locator('[data-design-id="pricing"]').evaluate(el => el.click());
  await onItem("pricing");
  await flipping(true);
  await page.locator('[data-sr-bucket="todo"]').evaluate(el => el.click());
  await flipping(true);
  await key("a");
  await onItem("long-page");
  await flipping(true);
  await key("Control+z");
  await onItem("pricing");
  await flipping(true);

  // Tapping the image holds this item only.
  await page.mouse.click(720, 400);
  await flipping(false);
  assert.equal(await stored("ls_auto_panic"), "1");
  await key("ArrowRight");
  await flipping(true);

  await key("p");
  await flipping(false);
  assert.equal(await stored("ls_auto_panic"), "0");
  await key("ArrowLeft");
  await onItem("pricing");
  assert.equal((await inspector()).autoPanicActive, false);

  for (const stop of ["Escape", "s", "o", "m"]) {
    await key("p");
    await flipping(true);
    await key(stop);
    await flipping(false);
    assert.equal(await stored("ls_auto_panic"), "0", stop);
  }

  // The wish survives a reload and a trip to another mode.
  await key("p");
  await flipping(true);
  await page.reload();
  await flipping(true);
  await key("Alt+2");
  await page.waitForSelector("#reelPlayer");
  await key("Alt+1");
  await flipping(true);
});

test("Chromium: Auto-Panic flashes the pink diff on schedule, also in columns, and outlives 30 seconds only while visible", async t => {
  const { page, open, inspector, until, onItem, flipping, key } = await studio(t, { bundle: {} });
  for (const [id, columns] of [["pricing", "off"], ["long-page", "on"]]) {
    await open("&item=" + id);
    await onItem(id);
    const before = await inspector();
    assert.deepEqual([before.autoPanicDiffEveryMs, before.autoPanicDiffDurationMs], [7000, 700]);
    if (!before.autoPanicActive) await key("p");
    await flipping(true);
    const timing = await page.locator("#designInspector").evaluate(async (el) => {
      const frames = ms => new Promise(r => setTimeout(r, ms));
      el.setState({ autoPanicDiffEveryMs: 900 });
      el._autoPanicFlashAt = performance.now() + 900;
      const root = el._els.root;
      const wait = async want => { while (root.dataset.autoPanicFlash !== want) await frames(8); return performance.now(); };
      const start = await wait("true");
      const layer = [...root.querySelectorAll(".eb-layer-diff")].some(l => l.checkVisibility() && l.querySelector("canvas:not([hidden])"));
      const end = await wait("false");
      const flips = new Set();
      for (let i = 0; i < 70; i++) { flips.add(root.dataset.show); await frames(10); }
      return { length: end - start, layer, flips: [...flips].sort(), columns: root.dataset.columns };
    });
    assert.ok(timing.length > 650 && timing.length < 950, String(timing.length));
    assert.deepEqual([timing.layer, timing.flips, timing.columns], [true, ["after", "before"], columns], id);
  }

  // Hidden tab pauses, visible tab resumes.
  const setVisibility = value => page.evaluate(v => {
    Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
  await setVisibility("hidden");
  await flipping(false);
  await setVisibility("visible");
  await flipping(true);
  assert.equal(await page.locator("#designInspector").evaluate(el => el._autoPanicDeadlineTimer), null);
});

test("Chromium: reduced motion never auto-starts Auto-Panic but respects an explicit P", async t => {
  const { page, open, inspector, onItem, flipping, key } = await studio(t, { bundle: {}, reducedMotion: "reduce" });
  await page.addInitScript(() => localStorage.setItem("ls_auto_panic", "1"));
  await open("&item=pricing");
  await onItem("pricing");
  await page.waitForTimeout(300);
  assert.equal((await inspector()).autoPanicActive, false);
  await key("p");
  await flipping(true);
  await key("ArrowRight");
  await onItem("long-page");
  await flipping(true);
});

test("Chromium: Overlay is only the pink diff, computed in the browser, and follows Opacity and Tolerance", async t => {
  const { page, open, inspector, until, onItem, stored, key } = await studio(t, { bundle: {} });
  await open("&item=pricing");
  await onItem("pricing");
  await key("o");
  await page.waitForSelector(".ls-overlay");
  assert.equal(await page.locator("#lensStrip [data-ov], #lensStrip [role=radio]").count(), 0);
  await until(() => document.querySelector("#designInspector")._els.root.dataset.diffMode === "canvas");
  let [pink] = await pinkPixels(page);
  assert.deepEqual(pink.colors, [PINK.join()]);
  assert.equal(pink.count, 320 * 200, "every pixel moved by at least the 6-level background shift");

  const drag = (param, value) => page.locator(`[data-overlay-param="${param}"]`).evaluate((el, v) => {
    window.sameSlider = el;
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
  await drag("diffTolerance", 12);
  await until(() => document.querySelector("#designInspector")._els.root.dataset.diffPixels === "4800");
  [pink] = await pinkPixels(page);
  assert.equal(pink.count, 2 * 60 * 40, "only the moved box is left");
  assert.ok(await page.evaluate(() => window.sameSlider.isConnected), "the slider must survive its own drag");
  await drag("overlayOpacity", 40);
  await until(() => getComputedStyle(document.querySelector("#designInspector")._els.root.querySelector(".eb-layer-diff")).opacity === "0.4");
  assert.deepEqual([await stored("ls_diff_tolerance"), await stored("ls_overlay_opacity")], ["12", "40"]);
  assert.match(await page.locator("#lensStrip").innerText(), /40%[\s\S]*12/);

  // Columns draw the same diff in every column.
  await key("ArrowRight");
  await onItem("long-page");
  await until(() => document.querySelector("#designInspector")._els.root.dataset.columns === "on");
  await until(() => document.querySelector("#designInspector")._els.root.dataset.diffPixels === "4800");
  const columns = await pinkPixels(page);
  assert.ok(columns.length >= 2);
  for (const column of columns) assert.equal(column.count, 4800);

  // Single captures have nothing to tune.
  await open("&item=new-001");
  await onItem("new-001");
  assert.equal(await page.locator("#lensStrip").getAttribute("hidden"), "");
  await open("&item=pricing&filter=all");
  await onItem("pricing");
  await page.waitForSelector(".ls-overlay");
  await key("o");
  assert.equal((await inspector()).lens, "panic");
});

test("Chromium: a precomputed mask is used as is until the tolerance moves, and huge pages stay responsive", async t => {
  const { page, open, onItem, until, key } = await studio(t, { bundle: { withMask: true } });
  await open("&item=pricing");
  await onItem("pricing");
  await key("o");
  await until(() => document.querySelector("#designInspector")._els.root.dataset.diffMode === "mask");
  assert.match(await page.locator("#designInspector").evaluate(el => el._diffLayers[0].img.src), /diffs\/pricing\.png/);
  await page.locator("#designInspector").evaluate(el => el.setState({ diffTolerance: 5 }, "param"));
  await until(() => document.querySelector("#designInspector")._els.root.dataset.diffMode === "canvas");

  const ms = await page.evaluate(async () => {
    const { createDiffRenderer } = await import("/inspector/index.mjs");
    const image = async color => {
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [1920, 14000];
      const c2d = canvas.getContext("2d");
      for (let y = 0; y < 14000; y += 40) { c2d.fillStyle = y % 80 ? "#fff" : color; c2d.fillRect(0, y, 1920, 40); }
      const img = new Image();
      img.src = URL.createObjectURL(await new Promise(r => canvas.toBlob(r)));
      await img.decode();
      return img;
    };
    const renderer = createDiffRenderer();
    const pair = { imgRef: await image("#ddd"), imgCand: await image("#ccc") };
    const run = tolerance => { const t0 = performance.now(); const out = renderer.render({ ...pair, tolerance }); return { ms: performance.now() - t0, out }; };
    const first = run(0);
    const drag = [1, 2, 3, 4, 5].map(v => run(v).ms).sort((a, b) => a - b)[2];
    return { first: first.ms, drag, cached: run(5).ms, pixels: first.out.canvas.width * first.out.canvas.height };
  });
  t.diagnostic(JSON.stringify(ms));
  assert.ok(ms.pixels <= 1_500_000);
  assert.ok(ms.cached < 5, "a repeated diff comes from the cache");
  assert.ok(ms.drag < 150, "dragging the tolerance only re-runs the comparison");
});

test("Chromium: Columns start on, and every viewer preference survives navigation and reload", async t => {
  const { page, open, inspector, onItem, until, stored, key } = await studio(t, { bundle: {} });
  const prefs = () => page.evaluate(async () => {
    const { ui } = await import("/web/core/context.mjs");
    const { lens, columns, overlayOpacity, diffTolerance, autoPanicMs, autoPanicWanted, nerdMetrics } = ui;
    return { lens, columns, overlayOpacity, diffTolerance, autoPanicMs, autoPanicWanted, nerdMetrics };
  });
  await open("&item=pricing");
  await onItem("pricing");
  assert.deepEqual(await prefs(), { lens: "panic", columns: true, overlayOpacity: 85, diffTolerance: 0, autoPanicMs: 250, autoPanicWanted: false, nerdMetrics: false });
  assert.equal((await inspector()).data.columns, "off", "a short capture stays in one frame");
  await key("ArrowRight");
  await until(() => document.querySelector("#designInspector")._els.root.dataset.columns === "on");

  await page.locator("#designInspector").evaluate(el => el.setState({ overlayOpacity: 60, diffTolerance: 7, autoPanicMs: 400 }, "param"));
  await page.click("#btnNerdMetrics");
  await key("o");
  await key("l");
  const want = { lens: "overlay", columns: false, overlayOpacity: 60, diffTolerance: 7, autoPanicMs: 400, autoPanicWanted: false, nerdMetrics: true };
  assert.deepEqual(await prefs(), want);
  await key("ArrowRight");
  await onItem("footer");
  assert.deepEqual(await prefs(), want);
  await page.reload();
  await onItem("footer");
  assert.deepEqual(await prefs(), want);
  await key("l");
  assert.equal(await stored("ls_columns"), "1");
});

test("Chromium: regression queues keep Changed, New and Errors apart in both languages", async t => {
  const { page, open, tiles, onItem } = await studio(t, { bundle: {} });
  const pills = () => page.locator("#designStripDrawer .sr-pill").evaluateAll(els => Object.fromEntries(els.map(e => [e.dataset.srBucket, e.textContent.replace(/[\s×]+/g, "")])));
  const pick = async bucket => {
    await page.locator(`[data-sr-bucket="${bucket}"]`).evaluate(el => el.click());
    return tiles();
  };
  await open();
  await onItem("pricing");
  const diffs = DIFF_ITEMS.map(i => i.id);
  assert.deepEqual(await tiles(), diffs, "the default queue has comparable screens only");
  const en = await pills();
  assert.deepEqual([en.todo, en.new_baseline, en.error, en.unchanged], ["3changed", "2new", "3errors", "1Unchanged"]);
  assert.deepEqual(await pick("todo"), diffs);
  assert.deepEqual(await pick("new_baseline"), ["new-001", "new-002"]);
  assert.match(await page.locator("#chipActiveDesignFilter").innerText(), /New/);
  assert.deepEqual(await pick("error"), ["broken-1", "broken-2", "broken-3"]);
  assert.deepEqual(await pick("unchanged"), ["same"]);

  await open("&lang=pt-BR");
  const pt = await pills();
  assert.deepEqual([pt.todo, pt.new_baseline, pt.error, pt.unchanged], ["3mudanças", "2novas", "3erros", "1Iguais"]);

  // Design bundles keep their wording and their queue.
  await page.goto(page.url().replace("review=vrt-run", "review=onboarding-v2").replace(/&item=[^&]*/, "").replace("pt-BR", "en"));
  await page.waitForSelector("#designDock");
  assert.match((await pills()).todo, /todo/);
});

test("Chromium: a first run opens its new captures, and a run with only failures says so", async t => {
  await t.test("new captures", async t => {
    const { open, tiles, onItem } = await studio(t, { bundle: { diffs: [], errors: ["blank_page"], newCount: 3 } });
    await open();
    await onItem("new-001");
    assert.deepEqual(await tiles(), ["new-001", "new-002", "new-003"]);
  });
  await t.test("only failures", async t => {
    const { page, open, tiles } = await studio(t, { bundle: { diffs: [], newCount: 0 } });
    await open();
    assert.equal(await page.locator(".empty-regression-clean").count(), 0, "failed captures are not a clean run");
    await page.click("#btnShowErrorsDesign");
    assert.equal((await tiles()).length, 3);
  });
});

test("Chromium: the batch bar shows the assessment, binds hashes, undoes, and survives a stale batch", async t => {
  const rec = { id: "rec-new", kind: "new_baselines", label: "New", verdict: "approve", rationale: "Both pages match the spec", source: "agent" };
  const { page, open, onItem, batches, replies, imported, tiles, key, until } = await studio(t, { bundle: {}, assessment: { recommendations: [rec] } });
  const hash = Object.fromEntries(imported.items.map(i => [i.id, i.pairHash]));
  await open("&filter=new_baseline");
  await onItem("new-001");
  const bar = page.locator("#batchActionBar");
  assert.match(await bar.innerText(), /Agent · approve[\s\S]*2 new captures[\s\S]*Both pages match the spec[\s\S]*Approve 2 new baselines/);

  replies.push({ status: 409, json: { ok: false, code: "STALE_DECISION", error: "Reload changed comparisons." } });
  await page.click("#btnBatchAction");
  await page.locator("#toast.show").filter({ hasText: "Nothing was approved" }).waitFor();
  await page.waitForSelector("#btnBatchAction:enabled");

  await page.click("#btnBatchAction");
  await page.locator("#toast.show").filter({ hasText: "2 items approved" }).waitFor();
  const ids = ["new-001", "new-002"];
  assert.equal(batches.length, 2);
  assert.equal(batches[1].path, `/api/projects/${project}/bundles/vrt-run/batch-decision`);
  assert.deepEqual(batches[1].body, {
    status: "approved", itemIds: ids, expectedHashes: { "new-001": hash["new-001"], "new-002": hash["new-002"] },
    expectedUpdatedAt: { "new-001": null, "new-002": null },
    batchKind: "new_baselines", assessmentId: "rec-new", agentVerdict: "approve",
  });
  // Switching back to the active queue without reloading must not mix approved single captures into comparable diffs.
  await page.locator('[data-sr-bucket="new_baseline"]').evaluate(el => el.click());
  assert.deepEqual(await tiles(), DIFF_ITEMS.map(i => i.id));
  await key("Control+z");
  await page.locator("#toast.show").filter({ hasText: "2 items restored" }).waitFor();
  assert.deepEqual(batches[2].body.restoreEntries, ids.map(itemId => ({ itemId, hadEntry: false, status: "pending", comment: "", expectedHash: hash[itemId] })));
  assert.equal(batches[2].body.appliedAt, "2026-12-17T15:00:01.000Z");
  await page.locator('[data-sr-bucket="new_baseline"]').evaluate(el => el.click());
  assert.deepEqual(await tiles(), ids);

  // Engine Smart Pass on the diff queue, with a factual fallback when nobody wrote an assessment.
  await open();
  await onItem("pricing");
  assert.match(await bar.innerText(), /Engine[\s\S]*Smart Pass · 2 subtle diffs[\s\S]*Approve 2 subtle diffs/);
  await page.click("#btnBatchAction");
  await page.locator("#toast.show").filter({ hasText: "2 items approved" }).waitFor();
  assert.deepEqual([batches[3].body.itemIds, batches[3].body.batchKind, batches[3].body.agentVerdict], [["long-page", "footer"], "smart_pass", null]);
  await onItem("pricing");

  // Failed captures offer their routes (including path when recorded) instead of an approval.
  await open("&filter=error");
  await until(() => document.querySelector("#batchActionBar")?.dataset.batchKind === "errors");
  assert.match(await bar.innerText(), /3 captures failed[\s\S]*2 blank_page · 1 http_error/);
  await page.evaluate(async () => {
    const { ui } = await import("/web/core/context.mjs");
    ui.state.projects[0].bundles.find(b => b.id === "vrt-run").items.find(i => i.id === "broken-3").path = "/plans/payment";
  });
  await page.click("#btnBatchAction");
  await page.locator("#toast.show").filter({ hasText: "3 error routes copied" }).waitFor();
  assert.equal(await page.evaluate(() => window.copied), "Broken 1\tbroken-1\tblank_page\nBroken 2\tbroken-2\tblank_page\n/plans/payment\tBroken 3\tbroken-3\thttp_error");
  assert.equal(batches.length, 4);

  // Mobile 390px overlay sliders fit without clipping inside the mobile tools menu (both EN and PT-BR).
  await page.setViewportSize({ width: 390, height: 844 });
  await open("&lang=pt-BR");
  await onItem("pricing");
  await key("o");
  await page.click(".tools-trigger");
  await page.waitForSelector("#lensStrip.ls-overlay");
  const clipped = await page.locator("#lensStrip").evaluate(el => el.scrollWidth > el.clientWidth + 1);
  assert.equal(clipped, false, "overlay sliders must not overflow horizontally at 390px");
});

test("Chromium: multi-recommendation agentAssessment matches custom kinds and prioritizes the viewed screen", async t => {
  const assessment = {
    recommendations: [
      { id: "rec-mig", kind: "migration", label: "Linux to macOS migration", verdict: "approve", rationale: "Font engine change", itemIds: ["pricing"] },
      { id: "rec-cal", kind: "capture_calibration", label: "Carousel layout shift", verdict: "caution", rationale: "Check reducedMotion", itemIds: ["long-page", "footer"] },
      { id: "rec-new-sing", kind: "new_baseline", label: "Query route baselines", verdict: "approve", rationale: "Clean new captures", itemIds: ["new-001", "new-002"] },
    ],
  };
  const { page, open, onItem, batches } = await studio(t, { bundle: {}, assessment });
  await open("&item=pricing");
  await onItem("pricing");
  assert.match(await page.locator("#batchActionBar").innerText(), /Agent · approve[\s\S]*Linux to macOS migration · 1[\s\S]*Font engine change/);

  await open("&item=long-page");
  await onItem("long-page");
  assert.match(await page.locator("#batchActionBar").innerText(), /Agent · caution[\s\S]*Carousel layout shift · 2[\s\S]*Check reducedMotion/);
  await page.click("#btnBatchAction");
  await page.locator("#toast.show").filter({ hasText: "2 items approved" }).waitFor();
  assert.deepEqual(
    [batches[0].body.batchKind, batches[0].body.assessmentId, batches[0].body.agentVerdict, batches[0].body.itemIds],
    ["custom", "rec-cal", "caution", ["long-page", "footer"]]
  );

  await open("&filter=new_baseline");
  await onItem("new-001");
  assert.match(await page.locator("#batchActionBar").innerText(), /Agent · approve[\s\S]*2 new captures[\s\S]*Clean new captures/);
});

test("Chromium: without an assessment the new-baseline rationale only states what was recorded", async t => {
  const { page, open, onItem } = await studio(t, { bundle: {} });
  await open("&filter=new_baseline");
  await onItem("new-001");
  assert.match(await page.locator("#batchActionBar").innerText(), /Studio[\s\S]*2 new routes captured cleanly with HTTP 200/);
  await page.evaluate(async () => {
    const { ui } = await import("/web/core/context.mjs");
    ui.state.projects[0].bundles.find(b => b.id === "vrt-run").items.find(i => i.id === "new-002").eval.httpStatus = 404;
    (await import("/web/core/runtime.mjs")).renderAll();
  });
  assert.match(await page.locator("#batchActionBar").innerText(), /1 of 2 did not load cleanly/);
});

test("Chromium: engine metrics stay hidden until asked for, then persist", async t => {
  const { page, open, onItem, key } = await studio(t, { bundle: {} });
  await open("&item=footer");
  await onItem("footer");
  assert.equal(await page.locator("#nerdMetricsBar").count(), 0);
  assert.equal(await page.getAttribute("#btnNerdMetrics", "aria-pressed"), "false");
  await page.click("#btnNerdMetrics");
  const text = async () => (await page.locator("#nerdMetricsBar").innerText()).replace(/\s+/g, " ");
  for (const part of ["Raw diff 1.234%", "Aligned diff 0.2%", "Pixels 4,800", "SSIM 99.4%", "pHash 98.1%", "Size 320×200", "DOM 0", "ARIA 0", "HTTP 200", "Attempts 2", "Smart Pass"]) {
    assert.ok((await text()).includes(part), part + " missing in " + await text());
  }
  await page.reload();
  await page.waitForSelector("#nerdMetricsBar");
  await key("ArrowLeft");
  await onItem("long-page");
  assert.match(await text(), /Size 200×2400/);
  await page.click("#btnNerdMetrics");
  assert.equal(await page.locator("#nerdMetricsBar").count(), 0);
});

test("Chromium: Portfolio HQ folds a 120-item run into one card and keeps small updates as rows", async t => {
  const run = { newCount: 120, diffs: [], errors: [] };
  const { page, origin, onItem, projectsDir } = await studio(t, { bundle: run });
  regressionBundle(projectsDir, { ...run, round: 2 }); // a second round marks all of them as updated
  await page.goto(origin + "/?mode=hq");
  await page.waitForSelector("#hqUpdatesInbox");
  const groups = page.locator("[data-hq-group]");
  assert.equal(await groups.count(), 1);
  const total = Number(await page.locator(".hq-upd-cnt").innerText());
  assert.ok(total >= 120);
  assert.ok(await page.locator("[data-hq-update-key]").count() <= 1 + (total - 120), "no row per item");
  assert.match(await groups.innerText(), /vrt-run[\s\S]*\+118 more/);
  await page.click("[data-hq-group-toggle]");
  assert.equal(await page.locator(".hq-upd-peek [data-hq-update-key]").count(), 8);
  await page.click("[data-hq-group-toggle]");
  assert.equal(await page.locator(".hq-upd-peek").count(), 0);

  const entries = await page.evaluate(async () => {
    const { groupUpdates } = await import("/web/modules/hq/view.mjs");
    const make = (bundleId, n) => Array.from({ length: n }, (_, i) => ({ key: `${bundleId}-${i}`, projectId: "p", mode: "design", bundleId }));
    const [a, b] = [make("a", 3), make("b", 4)];
    return groupUpdates([a[0], b[0], a[1], b[1], b[2], b[3], a[2]]).map(e => [e.key, e.items.length]);
  });
  assert.deepEqual(entries, [["a-0", 1], ["p::design::b", 4], ["a-1", 1], ["a-2", 1]]);

  const first = await page.locator("[data-hq-group] [data-hq-update-key]").getAttribute("data-hq-update-key");
  await page.click("[data-hq-group] [data-hq-update-key]");
  await onItem(first.split("::").at(-1));
  await page.waitForSelector("#updatesQueueBar:not([hidden]), .uq-bar:not([hidden])");
});

test("Chromium: Design shortcuts work before the inspector has finished loading", async t => {
  const { page, open, key, stored } = await studio(t, { bundle: {} });
  await page.route("**/inspector/styles.mjs", async route => {
    await new Promise(resolve => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.goto("about:blank");
  const ready = page.waitForResponse(r => r.url().endsWith("/inspector/shortcuts.mjs"));
  await open("&item=pricing");
  await ready;
  await page.waitForFunction(async () => (await import("/web/core/context.mjs")).runtime.eyeballMod);
  assert.equal(await page.evaluate(() => customElements.get("eyeball-inspector")), undefined);
  await key("i");
  await page.waitForSelector("#dz.drawer-open");
  assert.equal(await stored("ls_auto_panic"), null);
});
