import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  CANVAS_LIMITS, canvasLayoutPath, clearCanvasLayout, loadCanvasLayout, patchCanvasLayout,
} from "../packages/core/canvas-layout.mjs";
import { createProject } from "../packages/core/projects.mjs";
import { acmeServer } from "./acme-server.mjs";

const PROJECT = "acme-demo", BUNDLE = "onboarding-v2", REEL = "reel-launch-hook", TEXT = "landing-hero-copy";
const invalid = { statusCode: 400, code: "INVALID_CANVAS_LAYOUT" };
const EMPTY = { positions: {}, marks: [], updatedAt: null };
// The positions map has no prototype, so compare its JSON shape.
const plain = value => JSON.parse(JSON.stringify(value));

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-canvas-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createProject({ id: "alpha", name: "Alpha" }, root);
  return { root, file: canvasLayoutPath("alpha", root), patch: body => plain(patchCanvasLayout("alpha", body, root)), load: () => plain(loadCanvasLayout("alpha", root)) };
}

test("the layout sidecar keeps only positions and board ink, written atomically and privately", t => {
  const { root, file, patch, load } = sandbox(t);
  assert.equal(file, path.join(root, "alpha", ".canvas-layout.json"));
  assert.deepEqual(load(), EMPTY);
  assert.equal(Object.getPrototypeOf(loadCanvasLayout("alpha", root).positions), null, "ref keys can never reach Object.prototype");
  assert.equal(fs.existsSync(file), false, "reading never creates the file");

  const pen = { id: "m1", type: "pen", color: "coral", size: 5, points: [[0, 0], [10.04, 5.06, 0.5]] };
  const saved = patch({
    positions: { "item:onboarding:AC-01": { x: 10.04, y: -20.06 }, "reel:launch": { x: 1, y: 2, w: 640 }, "text:hero": { x: 3, y: 4 }, "ann:ann-1": { x: 5, y: 6, w: 208, h: 132 } },
    marks: [pen],
  });
  assert.deepEqual(saved.positions, {
    "item:onboarding:AC-01": { x: 10, y: -20.1 }, "reel:launch": { x: 1, y: 2, w: 640 }, "text:hero": { x: 3, y: 4 }, "ann:ann-1": { x: 5, y: 6, w: 208, h: 132 },
  });
  assert.deepEqual(saved.marks[0].points, [[0, 0], [10, 5.1, 0.5]]);
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(onDisk).sort(), ["marks", "positions", "updatedAt"], "no review data lives in the sidecar");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.includes(".tmp")), [], "no temporary file is left behind");

  // Positions merge, removals win only when not rewritten, and marks patch by id.
  patch({ positions: { "text:hero": { x: 30, y: 40 } }, removePositions: ["reel:launch"], addMarks: [{ ...pen, color: "indigo" }, { id: "m2", type: "box", color: "amber", points: [[0, 0], [50, 40]] }] });
  let layout = load();
  assert.deepEqual(Object.keys(layout.positions).sort(), ["ann:ann-1", "item:onboarding:AC-01", "text:hero"]);
  assert.deepEqual(layout.positions["text:hero"], { x: 30, y: 40 });
  assert.deepEqual(layout.marks.map(mark => [mark.id, mark.color]), [["m1", "indigo"], ["m2", "amber"]]);
  patch({ removeMarks: ["m1"] });
  assert.deepEqual(load().marks.map(mark => mark.id), ["m2"]);
  patch({ marks: [] });
  assert.equal(load().marks.length, 0);
  layout = patch({ reset: true, positions: { "reel:launch": { x: 0, y: 0 } } });
  assert.deepEqual(Object.keys(layout.positions), ["reel:launch"]);
  assert.ok(Date.parse(layout.updatedAt) > 0);

  // A damaged or hostile file never breaks the board and never leaks unknown fields.
  fs.writeFileSync(file, JSON.stringify({
    positions: { "reel:ok": { x: 1, y: 2 }, "reel:far": { x: 9e9, y: 0 }, "nope:1": { x: 0, y: 0 }, "ann:bad": { x: 0, y: 0, secret: "x" } },
    marks: [{ id: "ok", type: "arrow", color: "ink", points: [[0, 0], [1, 1]] }, { id: "bad", type: "laser", color: "ink", points: [] }],
    annotations: [{ text: "must not load" }], updatedAt: "not a date",
  }));
  assert.deepEqual(load(), { positions: { "reel:ok": { x: 1, y: 2 } }, marks: [{ id: "ok", type: "arrow", color: "ink", points: [[0, 0], [1, 1]] }], updatedAt: null });
  fs.writeFileSync(file, "{ not json");
  assert.deepEqual(load(), EMPTY);
  // A link in place of the file is never followed: it is ignored on read and replaced on write.
  const outside = path.join(root, "outside.json");
  fs.writeFileSync(outside, JSON.stringify({ positions: { "reel:leak": { x: 1, y: 1 } } }));
  fs.rmSync(file);
  fs.symlinkSync(outside, file);
  assert.deepEqual(load().positions, {});
  patch({ positions: { "reel:mine": { x: 7, y: 7 } } });
  assert.equal(fs.lstatSync(file).isFile(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(outside, "utf8")).positions, { "reel:leak": { x: 1, y: 1 } }, "the link target is untouched");

  assert.deepEqual(plain(clearCanvasLayout("alpha", root)), EMPTY);
  assert.equal(fs.existsSync(file), false);
});

test("the layout sidecar rejects prototype pollution, out-of-range values and oversized patches", t => {
  const { patch, load } = sandbox(t);
  const at = (key, value = { x: 0, y: 0 }) => ({ positions: JSON.parse(`{${JSON.stringify(key)}:${JSON.stringify(value)}}`) });
  for (const key of ["__proto__", "constructor", "prototype", "item:a", "item:../x:a", "reel:", "reel:a\u0000b", "ann:a b", "ann:../x", "note:1", "text:" + "x".repeat(200), ""]) {
    assert.throws(() => patch(at(key)), invalid, key);
  }
  for (const body of [
    null, [], "x", { positions: [] }, { unknown: true }, JSON.parse('{"__proto__":{"polluted":true}}'), { reset: "yes" },
    at("reel:a", JSON.parse('{"x":0,"y":0,"__proto__":{"polluted":true}}')), at("reel:a", { x: 0, y: 0, z: 1 }),
    at("reel:a", { x: "1", y: 0 }), at("reel:a", { x: Number.NaN, y: 0 }), at("reel:a", { x: Infinity, y: 0 }),
    at("reel:a", { x: CANVAS_LIMITS.coord + 1, y: 0 }), at("reel:a", { x: 0, y: -CANVAS_LIMITS.coord - 1 }),
    at("reel:a", { x: 0, y: 0, w: CANVAS_LIMITS.minSize - 1 }), at("reel:a", { x: 0, y: 0, h: CANVAS_LIMITS.maxSize + 1 }),
    { removePositions: ["__proto__"] }, { removePositions: "reel:a" }, { removeMarks: [7] },
  ]) assert.throws(() => patch(body), invalid, JSON.stringify(body));
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);

  const mark = extra => ({ marks: [{ id: "m1", type: "pen", color: "coral", points: [[0, 0], [1, 1]], ...extra }] });
  for (const body of [
    mark({ type: "laser" }), mark({ color: "#ff0000" }), mark({ id: "../x" }), mark({ id: "" }), mark({ size: 400 }), mark({ extra: 1 }),
    mark({ points: [] }), mark({ points: [[0, 0, 2]] }), mark({ points: [[0]] }), mark({ points: [[0, 9e9]] }), mark({ points: [[0, Number.NaN]] }),
    mark({ points: Array.from({ length: CANVAS_LIMITS.points + 1 }, (_, i) => [i, i]) }),
    mark({ type: "box", points: [[0, 0], [1, 1], [2, 2]] }), mark({ type: "arrow", points: [[0, 0]] }),
    { marks: Array.from({ length: CANVAS_LIMITS.marks + 1 }, (_, i) => ({ id: "m" + i, type: "pen", color: "ink", points: [[i, i]] })) },
  ]) assert.throws(() => patch(body), invalid, JSON.stringify(body).slice(0, 120));
  assert.deepEqual(load(), EMPTY, "a rejected patch writes nothing");

  // Limits hold across patches too, not only inside one request.
  const many = n => Object.fromEntries(Array.from({ length: n }, (_, i) => ["ann:n" + i, { x: i, y: i }]));
  assert.throws(() => patch({ positions: many(CANVAS_LIMITS.positions + 1) }), invalid);
  patch({ positions: many(CANVAS_LIMITS.positions) });
  assert.throws(() => patch({ positions: { "reel:one-more": { x: 0, y: 0 } } }), invalid);
  assert.equal(Object.keys(load().positions).length, CANVAS_LIMITS.positions);
  patch({ removePositions: ["ann:n0"], positions: { "reel:one-more": { x: 0, y: 0 } } });
  const full = Array.from({ length: CANVAS_LIMITS.marks }, (_, i) => ({ id: "m" + i, type: "pen", color: "ink", points: [[i, i]] }));
  patch({ marks: full });
  assert.throws(() => patch({ addMarks: [{ id: "extra", type: "pen", color: "ink", points: [[0, 0]] }] }), invalid);
  assert.equal(load().marks.length, CANVAS_LIMITS.marks);
});

test("GET and PATCH /canvas-layout are origin-guarded, JSON-only, and broadcast a full snapshot", async t => {
  const { origin, projectsDir } = await acmeServer(t);
  const url = `${origin}/api/projects/${PROJECT}/canvas-layout`;
  const call = (body, headers = {}) => fetch(url, { method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  assert.deepEqual(await (await fetch(url)).json(), { ok: true, layout: EMPTY });

  const blocked = await call({ positions: { "reel:x": { x: 1, y: 1 } } }, { Origin: "https://evil.example" });
  assert.equal(blocked.status, 403);
  const form = await fetch(url, { method: "PATCH", headers: { Origin: origin, "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  const polluted = await fetch(url, { method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json" }, body: '{"positions":{"__proto__":{"x":1,"y":1}}}' });
  assert.equal(polluted.status, 400);
  assert.equal((await call({ positions: { "reel:x": { x: 9e9, y: 0 } } })).status, 400);
  assert.equal(fs.existsSync(canvasLayoutPath(PROJECT, projectsDir)), false, "refused requests write nothing");
  assert.equal((await fetch(`${origin}/api/projects/missing-project/canvas-layout`)).status, 404);

  // A live client receives the layout inside the next full snapshot.
  const events = await fetch(origin + "/api/events");
  t.after(() => events.body.cancel().catch(() => {}));
  const reader = events.body.getReader();
  const ok = await call({ positions: { [`reel:${REEL}`]: { x: 120.04, y: -40 } }, addMarks: [{ id: "m1", type: "arrow", color: "amber", points: [[0, 0], [80, 40]] }] });
  assert.equal(ok.status, 200);
  const result = await ok.json();
  assert.equal(result.ok, true);
  assert.deepEqual(result.layout.positions, { [`reel:${REEL}`]: { x: 120, y: -40 } });
  const project = result.state.projects.find(p => p.id === PROJECT);
  assert.deepEqual(project.canvasLayout.positions, result.layout.positions);
  assert.equal(project.canvasLayout.marks.length, 1);
  let text = "", snapshot = null;
  const deadline = Date.now() + 5000;
  while (!snapshot && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString("utf8");
    for (const frame of text.split("\n\n")) {
      if (!frame.startsWith("event: snapshot") || !frame.includes(`"reel:${REEL}"`)) continue;
      try { snapshot = JSON.parse(frame.slice(frame.indexOf("data: ") + 6)); } catch { /* frame still arriving */ }
    }
  }
  assert.ok(snapshot, "an SSE snapshot carried the layout");
  assert.deepEqual(snapshot.projects.find(p => p.id === PROJECT).canvasLayout.positions, result.layout.positions);
  const feedback = await (await fetch(`${origin}/api/state`)).json();
  assert.equal(feedback.projects.find(p => p.id === PROJECT).feedbackRevision, project.feedbackRevision, "layout is not review feedback");
});

// ---------- Chromium ----------
const dataDir = projectsDir => path.join(path.dirname(projectsDir), "repo", ".studio");

async function studio(t, prepare) {
  const { origin, projectsDir } = await acmeServer(t);
  // Headless Chromium has no H.264 decoder, so the reel plays a short VP9 render.
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=480x270:r=30:d=4", "-threads", "1",
    "-c:v", "libvpx-vp9", "-speed", "8", path.join(dataDir(projectsDir), "renders", REEL + ".mp4")]);
  prepare?.(projectsDir);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const watch = page => {
    page.setDefaultTimeout(8000);
    page.on("pageerror", error => errors.push(error.stack || error.message));
    page.on("console", message => { if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text()); });
    return page;
  };
  const state = async (id = PROJECT) => (await (await fetch(origin + "/api/state")).json()).projects.find(p => p.id === id);
  const link = (extra, id = PROJECT) => `${origin}/?project=${id}&${extra}`;
  return { origin, projectsDir, browser, watch, state, link };
}

const board = page => page.waitForSelector("#canvasLens .cv-dock [data-tool]");
const card = (page, key) => page.locator(`.cv-card[data-key="${key}"]`);
const saved = (page, method, suffix, trigger) => Promise.all([
  page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname.endsWith(suffix)),
  trigger(),
]).then(([response]) => response);
async function drag(page, from, to) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}
// A free patch of board (screen pixels), clear of cards, notes and floating chrome.
const emptySpot = (page, w, h) => page.evaluate(([w, h]) => {
  const view = document.querySelector(".cv-viewport").getBoundingClientRect();
  const blocks = [...document.querySelectorAll(".cv-node, .cv-dock, .cv-zoom, .cv-cluster")].map(el => el.getBoundingClientRect());
  const pad = 60;
  for (let y = view.top + 30; y + h < view.bottom - 30; y += 20) {
    for (let x = view.left + 30; x + w < view.right - 30; x += 20) {
      if (blocks.every(b => x + w + pad < b.left || x - pad > b.right || y + h + pad < b.top || y - pad > b.bottom)) return { x, y };
    }
  }
  return null;
}, [w, h]);
const translateOf = (page, key) => page.evaluate(k => document.querySelector(`[data-key="${k}"]`).style.translate, key);

test("Chromium: Stage and Canvas stay one source of truth across two live tabs", async t => {
  const { origin, browser, watch, state, link, projectsDir } = await studio(t, root => {
    createProject({ id: "side-notes", name: "Side Notes" }, root);
    const file = path.join(dataDir(root), "bundles", BUNDLE, "decisions.json");
    const saved = JSON.parse(fs.readFileSync(file));
    saved.decisions["AC-02"].variant = "B";
    fs.writeFileSync(file, JSON.stringify(saved));
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const A = watch(await context.newPage()), B = watch(await context.newPage());
  const writes = [];
  B.on("request", request => { if (request.method() !== "GET") writes.push(request.method() + " " + new URL(request.url()).pathname); });
  const command = async (page, label) => {
    await page.keyboard.press("Control+k");
    await page.waitForSelector("#cmdInput:focus");
    await page.fill("#cmdInput", label);
    return page.locator("#cmdList .cmd-opt", { hasText: label });
  };

  await t.test("Stage is the default: no lens toggle, no board, no Canvas command", async () => {
    await A.goto(link(`mode=design&review=${BUNDLE}&item=AC-02`));
    await A.waitForSelector("#stageHost");
    assert.equal(await A.locator("#viewLensToggle").isHidden(), true);
    assert.equal(await A.locator("#canvasLens").count(), 0);
    assert.equal(await A.evaluate(() => localStorage.getItem("ls_exp_canvas")), null);
    assert.equal(await A.locator("#modeTabs .tab").count(), 4, "no fifth mode tab");
    assert.equal(await (await command(A, "Switch to Spatial Canvas")).count(), 0);
    await A.keyboard.press("Escape");
    assert.equal(new URL(A.url()).searchParams.has("view"), false);
  });

  await t.test("the System popover opts in; the header switch and ⌘K command open the board", async () => {
    await B.goto(link("mode=design"));
    await B.waitForSelector("#stageHost");
    await B.click("#btnSys");
    assert.equal(await B.locator("#sysCanvasLensLabel").innerText(), "Spatial Canvas (Beta)");
    await B.click("#btnSysCanvasLens");
    await B.waitForSelector('#btnSysCanvasLens[aria-checked="true"]');
    assert.equal(await B.evaluate(() => localStorage.getItem("ls_exp_canvas")), "1");
    await B.waitForSelector("#viewLensToggle:not([hidden])");
    assert.deepEqual(await B.locator("#viewLensToggle button").evaluateAll(list => list.map(b => [b.textContent.trim(), b.getAttribute("aria-pressed")])), [["Stage", "true"], ["Canvas", "false"]]);
    assert.equal(await B.locator("#canvasLens").count(), 0, "opting in does not leave Stage");
    await B.keyboard.press("Escape");
    const option = await command(B, "Switch to Spatial Canvas");
    await option.first().waitFor();
    await B.keyboard.press("Enter");
    await board(B);
    assert.equal(new URL(B.url()).searchParams.get("view"), "canvas");
    for (const alive of ["#btnHq", "#modeTabs", "#btnGlobalFeedbackReady", "#btnSys", "#btnTheme"]) assert.equal(await B.locator(alive).isVisible(), true, alive);
    assert.equal(await B.locator("#modeTabs .tab").count(), 4);
    assert.deepEqual(await B.locator(".cv-dock [data-tool]").evaluateAll(list => list.map(b => b.dataset.tool)), ["select", "hand", "pen", "arrow", "box", "sticky", "text", "eraser"]);
    assert.equal(await B.locator(".cv-dock [data-ink]").count(), 5);
    assert.equal(await B.locator(".cv-card").count(), 7);
    assert.equal(await B.locator("#canvasLens iframe").count(), 0, "HTML previews never run on the board");
    assert.equal(await (await command(B, "Switch to Stage (Carousel)")).count(), 1);
    await B.keyboard.press("Escape");
    assert.equal(await (await command(B, "Approve")).count(), 0, "Stage decision commands stay out of the Canvas palette");
    await B.keyboard.press("Escape");
  });

  await t.test("Canvas keys pick tools and never trigger Stage decisions", async () => {
    const before = await state();
    writes.length = 0;
    for (const [key, tool] of [["a", "arrow"], ["r", "box"], ["d", "pen"], ["n", "sticky"], ["t", "text"], ["e", "eraser"], ["h", "hand"], ["v", "select"]]) {
      await B.keyboard.press(key);
      await B.waitForSelector(`.cv-viewport[data-tool="${tool}"]`);
    }
    for (const key of ["c", "Space", "u", "z", "ArrowRight", "Enter"]) await B.keyboard.press(key);
    await B.keyboard.press("a");
    await B.keyboard.press("Escape");
    await B.waitForSelector('.cv-viewport[data-tool="select"]');
    const zoom = () => B.locator(".cv-zoom-pct").innerText();
    const fitted = await zoom();
    await B.keyboard.press("0");
    await B.waitForFunction(() => document.querySelector(".cv-zoom-pct").textContent === "100%");
    await B.keyboard.press("1");
    await B.waitForFunction(value => document.querySelector(".cv-zoom-pct").textContent === value, fitted);
    await B.waitForTimeout(250);
    assert.deepEqual(writes, [], "no decision or note was written by a key");
    const after = await state();
    assert.equal(after.feedbackRevision, before.feedbackRevision);
    assert.equal(new URL(B.url()).searchParams.get("view"), "canvas");
  });

  await t.test("approving a design card on the Canvas shows in Stage; a stale card is refused and refreshed", async () => {
    const shown = card(B, `item:${BUNDLE}:AC-02`);
    assert.match(await shown.locator("img.after").getAttribute("src"), /navigation-tabs.png/);
    assert.match(await shown.locator(".cv-card-eyebrow").innerText(), /^B /);
    const response = await saved(B, "POST", `/bundles/${BUNDLE}/decision`, () => card(B, `item:${BUNDLE}:AC-02`).locator('[data-decide="approved"]').click());
    assert.equal(response.status(), 200);
    const body = response.request().postDataJSON();
    const item = (await state()).bundles[0].items.find(it => it.id === "AC-02");
    assert.deepEqual([body.itemId, body.status, body.expectedPairHash], ["AC-02", "approved", item.pairHash]);
    assert.equal(item.decision, "approved");
    assert.deepEqual([body.variant, item.selectedVariant], ["B", "B"]);
    await A.waitForSelector('#stageHost[data-decision-state="ok"]');
    await card(B, `item:${BUNDLE}:AC-02`).locator('[data-status="approved"]').waitFor();

    await B.route(`**/bundles/${BUNDLE}/decision`, route => route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), expectedPairHash: "0".repeat(64) }) }));
    const stale = await saved(B, "POST", `/bundles/${BUNDLE}/decision`, () => card(B, `item:${BUNDLE}:AC-03`).locator('[data-decide="adjust"]').click());
    assert.equal(stale.status(), 409);
    await B.waitForFunction(() => /changed/i.test(document.getElementById("toast").textContent));
    await B.unroute(`**/bundles/${BUNDLE}/decision`);
    assert.notEqual((await state()).bundles[0].items.find(it => it.id === "AC-03").decision, "needs_changes");
    assert.equal(await card(B, `item:${BUNDLE}:AC-03`).getAttribute("data-status"), "");
  });

  let stickyId = "";
  await t.test("+ Sticky on a copy paragraph is a real quote note that Stage shows", async () => {
    await A.goto(link(`mode=texts&text=${TEXT}`));
    await A.waitForSelector("#btnTextApprove");
    const paragraph = card(B, `text:${TEXT}`).locator('p[data-part="1"]');
    await paragraph.hover();
    await paragraph.locator(".cv-add-note").click();
    await B.waitForSelector("#cvNoteInput:focus");
    assert.equal(writes.filter(entry => entry.includes("/annotations")).length, 0, "nothing is saved before there are words");
    await B.keyboard.type("Name the weekday in this line");
    const response = await saved(B, "POST", "/annotations", () => B.keyboard.press("Control+Enter"));
    const body = response.request().postDataJSON();
    stickyId = (await response.json()).annotation.id;
    assert.deepEqual([body.targetType, body.targetId, body.text], ["text_doc", TEXT, "Name the weekday in this line"]);
    assert.ok(body.quote.exact.length > 8 && (await state()).texts.find(doc => doc.id === TEXT).body.includes(body.quote.exact));
    await A.waitForSelector(`.va-badge[data-va-open="${stickyId}"]`);
    await B.waitForSelector(`.cv-note[data-key="ann:${stickyId}"]:not([data-pending])`);
    await B.waitForSelector(`.cv-link[data-link="ann:${stickyId}"]`, { state: "attached" });
    assert.equal(await paragraph.getAttribute("data-link"), "indigo");
    const seat = (await state()).canvasLayout.positions[`ann:${stickyId}`];
    assert.ok(seat && seat.w >= 60 && seat.h >= 60, "the sticky seat is saved in the layout sidecar");
    assert.equal(await translateOf(B, `ann:${stickyId}`), `${seat.x}px ${seat.y}px`);
  });

  let frameId = "";
  await t.test("drawing over a paused video saves the frame, its strokes and a timeline dot", async () => {
    await A.goto(link(`mode=reels&reel=${REEL}`));
    await A.waitForSelector("#reelPlayer");
    const key = `reel:${REEL}`, video = card(B, key).locator("video");
    await B.waitForFunction(k => document.querySelector(`.cv-card[data-key="${k}"] video`)?.videoWidth > 0, key);
    await video.evaluate(el => new Promise(done => {
      el.dataset.kept = "same-element";
      el.addEventListener("seeked", done, { once: true });
      el.currentTime = 1.5;
    }));
    const box = await video.boundingBox();
    const at = (x, y) => ({ x: box.x + box.width * x, y: box.y + box.height * y });
    await B.keyboard.press("d");
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const posts = [];
    await B.route("**/annotations", async route => {
      posts.push(route.request().postDataJSON());
      if (posts.length === 1) await held;
      await route.continue();
    });
    const first = B.waitForResponse(r => r.url().endsWith("/annotations") && r.request().postDataJSON().frameStrokes.length === 1);
    const next = B.waitForResponse(r => r.url().endsWith("/annotations") && r.request().postDataJSON().frameStrokes.length === 2);
    try {
      await drag(B, at(0.3, 0.35), at(0.7, 0.65));
      await B.keyboard.press("r");
      await drag(B, at(0.1, 0.1), at(0.25, 0.3));
      await B.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(posts.length, 1, "stroke two waits for the first POST");
    } finally {
      release();
    }
    const response = await first;
    const body = response.request().postDataJSON();
    frameId = (await response.json()).annotation.id;
    assert.deepEqual([body.targetType, body.targetId, body.timeSec], ["reel", REEL, 1.5]);
    assert.ok(body.frameDataUrl.startsWith("data:image/png;base64,") && body.frameDataUrl.length > 2000);
    assert.equal(body.frameStrokes.length, 1);
    assert.equal(body.frameStrokes[0].tool, "pen");
    assert.ok(body.frameStrokes[0].points.every(p => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1));
    assert.ok(Math.abs(body.frameStrokes[0].points[0].x - 0.3) < 0.03 && Math.abs(body.frameStrokes[0].points.at(-1).y - 0.65) < 0.03);

    const second = await next;
    await B.unroute("**/annotations");
    assert.equal((await second.json()).annotation.id, frameId, "shapes on one frame join one note");
    assert.deepEqual(second.request().postDataJSON().frameStrokes.map(stroke => stroke.tool), ["pen", "rect"]);
    const note = (await state()).annotations.find(ann => ann.id === frameId);
    assert.ok(note.frameFile && note.frameStrokes.length === 2);
    assert.equal((await fetch(`${origin}/media/${PROJECT}/annotations-frames/${note.frameFile}`)).status, 200);

    await A.waitForSelector(`.rq-dot[data-note="${frameId}"]`, { state: "attached" });
    await A.waitForSelector(`[data-ann-card="${frameId}"] img[src*="annotations-frames"]`, { state: "attached" });
    await card(B, key).locator(`.cv-scrub .tick[data-t="1.5"]`).waitFor({ state: "attached" });
    await B.waitForFunction(k => document.querySelectorAll(`.cv-card[data-key="${k}"] .cv-frame-ink g > *`).length >= 2, key);
    assert.deepEqual(await video.evaluate(el => [el.dataset.kept, el.paused, Math.abs(el.currentTime - 1.5) < 0.05]), ["same-element", true, true], "the video element survives live updates");
    await B.waitForSelector(`.cv-note[data-key="ann:${frameId}"] .cv-note-frame[src*="annotations-frames"]`, { state: "attached" });
    assert.equal(Object.keys((await state()).canvasLayout.marks).length, 0, "frame drawings are annotations, not board ink");
    await video.evaluate(el => new Promise(done => {
      el.addEventListener("seeked", done, { once: true });
      el.currentTime = 3.25;
    }));
    const undo = await saved(B, "POST", "/annotations", () => B.keyboard.press("Control+z"));
    assert.equal(undo.request().postDataJSON().frameDataUrl, body.frameDataUrl, "Undo preserves the entire original 1.50s PNG");
    // Evict 1.50s. Redo must seek an independent decoder without moving the visible playhead.
    await video.evaluate(async el => {
      const { beginVideoFrame } = await import("/web/modules/canvas/actions.mjs");
      for (let i = 0; i < 24; i++) beginVideoFrame({ id: "other" }, { target: { id: String(i) } }, el);
    });
    const redo = await saved(B, "POST", "/annotations", () => B.keyboard.press("Control+Shift+z"));
    assert.equal(redo.request().postDataJSON().frameDataUrl, second.request().postDataJSON().frameDataUrl);
    assert.equal(await video.evaluate(el => el.currentTime), 3.25);
    await saved(B, "POST", "/annotations", () => B.keyboard.press("Control+z"));
    const reply = await A.evaluate(async ({ frameId, id, reel }) => {
      const res = await fetch("/api/projects/" + id + "/annotations", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId: frameId, text: "Other tab", targetType: "reel", targetId: reel }),
      });
      return (await res.json()).annotation;
    }, { frameId, id: PROJECT, reel: REEL });
    await B.waitForFunction(async id => (await import("/web/core/context.mjs")).currentProject().annotations.some(a => a.id === id), reply.id);
    await B.keyboard.press("Control+z");
    await B.waitForFunction(() => /has comments/.test(document.querySelector("#toast").textContent));
    const thread = async () => (await state()).annotations.filter(a => a.id === frameId || a.parentId === frameId);
    const intact = await thread();
    assert.equal(intact.length, 2);
    assert.equal(intact.find(a => a.id === frameId).frameStrokes.length, 1);
    await B.keyboard.press("v");
    const sticky = B.locator(`.cv-note[data-key="ann:${frameId}"]`);
    await saved(B, "DELETE", "/annotations/" + frameId, () => sticky.locator('[data-note-act="delete"]').evaluate(el => el.click()));
    await saved(B, "POST", "/annotations/" + frameId + "/restore", () => B.keyboard.press("Control+z"));
    assert.deepEqual(await thread(), intact);
  });

  await t.test("dragging a card saves its seat, Undo restores it, and a reload keeps it", async () => {
    const key = `item:${BUNDLE}:AC-01`;
    const box = await card(B, key).locator(".cv-card-title").boundingBox();
    const from = { x: box.x + 8, y: box.y + box.height / 2 };
    const before = await translateOf(B, key);
    const response = await saved(B, "PATCH", "/canvas-layout", () => drag(B, from, { x: from.x - 90, y: from.y - 40 }));
    const position = response.request().postDataJSON().positions[key];
    assert.ok(position && Number.isFinite(position.x) && Number.isFinite(position.y));
    assert.deepEqual((await state()).canvasLayout.positions[key], position);
    assert.notEqual(await translateOf(B, key), before);
    assert.equal((await state()).bundles[0].items.find(it => it.id === "AC-01").decision, "approved", "moving a card never touches its decision");

    await saved(B, "PATCH", "/canvas-layout", () => B.keyboard.press("Control+z"));
    assert.equal((await state()).canvasLayout.positions[key], undefined);
    await B.waitForFunction(([k, value]) => document.querySelector(`[data-key="${k}"]`).style.translate === value, [key, before]);
    await saved(B, "PATCH", "/canvas-layout", () => B.keyboard.press("Control+Shift+z"));
    assert.deepEqual((await state()).canvasLayout.positions[key], position);

    await B.reload();
    await board(B);
    assert.equal(await translateOf(B, key), `${position.x}px ${position.y}px`);
    await B.waitForSelector(".cv-zoom [data-layout-reset]:not([hidden])");
    await B.waitForSelector(`.cv-note[data-key="ann:${stickyId}"]`);
  });

  await t.test("board ink and text labels persist in the sidecar, sync to another Canvas tab, erase and undo", async () => {
    await A.goto(link("mode=design&view=canvas"));
    await board(A);
    const spot = await emptySpot(B, 380, 130);
    assert.ok(spot, "the fitted board leaves free space");
    const at = (x, y) => ({ x: spot.x + x, y: spot.y + y });
    const feedback = (await state()).feedbackRevision;
    await B.keyboard.press("d");
    await B.click('.cv-dock [data-ink="indigo"]');
    const pen = await saved(B, "PATCH", "/canvas-layout", () => drag(B, at(0, 10), at(110, 110)));
    const [mark] = pen.request().postDataJSON().addMarks;
    assert.deepEqual([mark.type, mark.color, mark.points.length >= 3], ["pen", "indigo", true]);
    await B.keyboard.press("r");
    await saved(B, "PATCH", "/canvas-layout", () => drag(B, at(140, 10), at(240, 100)));
    await B.keyboard.press("a");
    await saved(B, "PATCH", "/canvas-layout", () => drag(B, at(270, 100), at(370, 20)));
    assert.deepEqual((await state()).canvasLayout.marks.map(m => m.type), ["pen", "box", "arrow"]);
    assert.equal((await state()).feedbackRevision, feedback, "board ink is layout, not feedback");
    for (const page of [A, B]) {
      for (const type of ["pen", "box", "arrow"]) await page.waitForSelector(`.cv-mark.${type}[data-color="indigo"]`, { state: "attached" });
    }

    await B.keyboard.press("e");
    const erased = await saved(B, "PATCH", "/canvas-layout", () => drag(B, at(110, 10), at(0, 110)));
    assert.deepEqual(erased.request().postDataJSON().removeMarks, [mark.id]);
    await A.waitForSelector(".cv-mark.pen", { state: "detached" });
    await B.keyboard.press("v");
    await saved(B, "PATCH", "/canvas-layout", () => B.keyboard.press("Control+z"));
    await A.waitForSelector(".cv-mark.pen", { state: "attached" });
    assert.equal((await state()).canvasLayout.marks.length, 3);

    // The Text tool writes a real project note that the sidecar remembers as a label.
    await B.keyboard.press("t");
    await B.mouse.click(spot.x + 20, spot.y + 126);
    await B.waitForSelector("#cvNoteInput:focus");
    await B.keyboard.type("Ship Friday");
    const created = await saved(B, "POST", "/annotations", () => B.keyboard.press("Control+Enter"));
    const id = (await created.json()).annotation.id;
    assert.equal(created.request().postDataJSON().targetType, "project");
    for (const page of [A, B]) await page.locator(`.cv-note[data-key="ann:${id}"][data-label]`, { hasText: "Ship Friday" }).waitFor();
    const seat = (await state()).canvasLayout.positions[`ann:${id}`];
    assert.ok(seat.w && seat.h === undefined, "a label keeps a width and no height");

    await B.locator(`.cv-note[data-key="ann:${id}"]`).click();
    await saved(B, "DELETE", `/annotations/${id}`, () => B.keyboard.press("Delete"));
    await A.waitForSelector(`.cv-note[data-key="ann:${id}"]`, { state: "detached" });
    assert.equal((await state()).annotations.some(ann => ann.id === id), false);
    await saved(B, "POST", `/annotations/${id}/restore`, () => B.keyboard.press("Control+z"));
    await A.locator(`.cv-note[data-key="ann:${id}"][data-label]`, { hasText: "Ship Friday" }).waitFor();
  });

  await t.test("Stage edits reach the open Canvas", async () => {
    await A.goto(link(`mode=texts&text=${TEXT}`));
    await saved(A, "PATCH", `/texts/${TEXT}`, () => A.click("#btnTextApprove"));
    await card(B, `text:${TEXT}`).locator('.cv-decide[data-status="approved"]').waitFor();
    const created = await fetch(`${origin}/api/projects/${PROJECT}/annotations`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Trim the cold open", targetType: "reel", targetId: REEL, timeSec: 3 }),
    });
    const { annotation } = await created.json();
    await B.locator(`.cv-note[data-key="ann:${annotation.id}"]`, { hasText: "Trim the cold open" }).waitFor();
    await card(B, `reel:${REEL}`).locator('.cv-scrub .tick[data-t="3"]').waitFor({ state: "attached" });
    // Resolving in Stage removes the sticky from the board.
    await fetch(`${origin}/api/projects/${PROJECT}/annotations/${annotation.id}`, {
      method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ status: "resolved" }),
    });
    await B.waitForSelector(`.cv-note[data-key="ann:${annotation.id}"]`, { state: "detached" });
  });

  await t.test("a sticky on empty board is a project note and raises the Global Feedback Ready count", async () => {
    const count = page => page.locator("#btnGlobalFeedbackReady b").innerText();
    assert.equal(await count(A), "1");
    await B.goto(link("mode=design&view=canvas", "side-notes"));
    await board(B);
    assert.equal(await B.locator(".cv-empty-board").isVisible(), true);
    await B.keyboard.press("n");
    const view = await B.locator(".cv-viewport").boundingBox();
    await B.mouse.click(view.x + view.width / 2, view.y + view.height / 2);
    await B.waitForSelector("#cvNoteInput:focus");
    await B.waitForSelector('.cv-viewport[data-tool="select"]');
    await B.keyboard.type("Align the three flows before launch");
    const response = await saved(B, "POST", "/api/projects/side-notes/annotations", () => B.keyboard.press("Control+Enter"));
    const body = response.request().postDataJSON();
    const id = (await response.json()).annotation.id;
    assert.deepEqual([body.targetType, body.targetId], ["project", "side-notes"]);
    const project = await state("side-notes");
    assert.deepEqual(project.annotations.map(ann => [ann.id, ann.targetType, ann.text]), [[id, "project", "Align the three flows before launch"]]);
    const seat = project.canvasLayout.positions[`ann:${id}`];
    assert.ok(seat && seat.w && seat.h);
    for (const page of [A, B]) await page.waitForFunction(() => document.querySelector("#btnGlobalFeedbackReady b")?.textContent === "2");
    assert.equal(await B.locator(".cv-empty-board").isHidden(), true);
    await B.reload();
    await board(B);
    assert.equal(await translateOf(B, `ann:${id}`), `${seat.x}px ${seat.y}px`);

    // Double-click edits the real annotation; the check resolves it.
    const note = B.locator(`.cv-note[data-key="ann:${id}"]`);
    await note.dblclick();
    await B.waitForSelector("#cvNoteInput:focus");
    await B.keyboard.type(" (Friday)");
    await saved(B, "PATCH", `/annotations/${id}`, () => B.keyboard.press("Control+Enter"));
    assert.equal((await state("side-notes")).annotations[0].text, "Align the three flows before launch (Friday)");
    await note.click();
    await saved(B, "PATCH", `/annotations/${id}`, () => note.locator('[data-note-act="resolve"]').click());
    assert.equal((await state("side-notes")).annotations[0].status, "resolved");
    await note.waitFor({ state: "detached" });
    for (const page of [A, B]) await page.waitForFunction(() => document.querySelector("#btnGlobalFeedbackReady b")?.textContent === "1");
  });

  await t.test("an HTML preview opens interactive in Stage with one click, and the lens returns", async () => {
    await B.goto(link("mode=design&view=canvas"));
    await board(B);
    await card(B, `item:${BUNDLE}:AC-03`).locator(".cv-launch").click();
    await B.waitForSelector("#interactiveWrap iframe");
    assert.equal(await B.locator("#canvasLens").count(), 0);
    const url = new URL(B.url());
    assert.deepEqual([url.searchParams.get("view"), url.searchParams.get("item")], [null, "AC-03"]);
    // Stage keys are back: A approves here.
    await B.click('#viewLensToggle [data-lens-view="canvas"]');
    await board(B);
    await card(B, `reel:${REEL}`).locator(".cv-open").click();
    await B.waitForSelector("#reelPlayer");
    assert.equal(new URL(B.url()).searchParams.get("reel"), REEL);
    assert.equal(await B.evaluate(() => localStorage.getItem("ls_exp_canvas")), "1");
  });

  assert.equal(fs.existsSync(canvasLayoutPath(PROJECT, projectsDir)), true);
});

test("Chromium: a giant bundle caps at 12 priority cards and points the rest to Stage", async t => {
  const { browser, watch, link } = await studio(t, projectsDir => {
    const source = path.join(dataDir(projectsDir), "bundles", BUNDLE, "depois", "hero.png");
    const dir = path.join(dataDir(projectsDir), "bundles", "audit-sweep");
    fs.mkdirSync(path.join(dir, "depois"), { recursive: true });
    fs.copyFileSync(source, path.join(dir, "depois", "screen.png"));
    fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({
      schemaVersion: 2, title: "Audit sweep", createdAt: "2026-09-05T09:00:00Z",
      items: Array.from({ length: 16 }, (_, i) => ({ id: `SW-${String(i + 1).padStart(2, "0")}`, title: `Sweep screen ${i + 1}`, surface: "App", afterImage: "depois/screen.png" })),
    }));
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = watch(await context.newPage());
  await page.goto(link("mode=design&view=canvas"));
  await board(page);
  assert.equal(await page.locator('.cv-card[data-cluster="design"]').count(), 12);
  const badge = page.locator('.cv-more-badge[data-more="design"]');
  assert.equal(await badge.innerText(), "+7 more · Open in Stage");
  assert.equal(await page.locator(".cv-more-badge").count(), 1, "only the capped cluster shows the badge");
  // Unread and undecided work makes the cut before what is already approved.
  const keys = await page.locator('.cv-card[data-cluster="design"]').evaluateAll(list => list.map(el => el.dataset.key));
  assert.equal(keys.includes(`item:${BUNDLE}:AC-01`), false, "the approved item yields its seat");
  assert.equal(keys.filter(key => key.startsWith("item:audit-sweep:")).length >= 10, true);

  await page.goto(link("mode=design&view=canvas&lang=pt-BR"));
  await board(page);
  assert.equal(await page.locator('.cv-more-badge[data-more="design"]').innerText(), "+7 a mais · Abrir no Palco");
  assert.equal(await page.locator('.cv-dock [data-tool="sticky"]').getAttribute("aria-label"), "Nota adesiva");
  await page.locator('.cv-more-badge[data-more="design"]').click();
  await page.waitForSelector("#stageHost");
  assert.equal(await page.locator("#canvasLens").count(), 0);
  assert.equal(new URL(page.url()).searchParams.has("view"), false);
  const params = new URL(page.url()).searchParams;
  assert.equal(params.get("review"), "audit-sweep");
  const firstOmitted = Array.from({ length: 16 }, (_, i) => `SW-${String(i + 1).padStart(2, "0")}`)
    .find(id => !keys.includes("item:audit-sweep:" + id));
  assert.equal(params.get("item"), firstOmitted);
});

test("Chromium: iPad portrait touch has no horizontal overflow and + Sticky never covers the text", async t => {
  const { browser, watch, link, state } = await studio(t);
  const context = await browser.newContext({ viewport: { width: 768, height: 1024 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = watch(await context.newPage());
  await page.goto(link("mode=texts&view=canvas"));
  await board(page);
  await page.waitForTimeout(400);
  const layout = await page.evaluate(() => {
    const rect = el => el.getBoundingClientRect();
    const hit = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
    const overlaps = [];
    for (const p of document.querySelectorAll(".cv-copy p[data-part]")) {
      const button = p.querySelector(".cv-add-note"), box = rect(button);
      const range = document.createRange();
      for (const node of p.childNodes) {
        if (node === button) continue;
        range.selectNodeContents(node);
        for (const line of range.getClientRects()) if (hit(line, box)) overlaps.push(p.textContent.slice(0, 40));
      }
      if (Number(getComputedStyle(button).opacity) < 0.5 || getComputedStyle(button).pointerEvents === "none") overlaps.push("hidden: " + p.textContent.slice(0, 40));
    }
    const dock = rect(document.querySelector(".cv-dock")), zoom = rect(document.querySelector(".cv-zoom"));
    return {
      touch: matchMedia("(hover: none)").matches && matchMedia("(pointer: coarse)").matches,
      paragraphs: document.querySelectorAll(".cv-copy p[data-part]").length, overlaps,
      scroll: [document.documentElement.scrollWidth, document.body.scrollWidth, document.getElementById("main").scrollWidth, innerWidth],
      hdr: rect(document.querySelector(".hdr")).right, dock: [dock.left, dock.right], chromeOverlap: hit(dock, zoom),
      toggle: rect(document.getElementById("viewLensToggle")).right,
    };
  });
  assert.equal(layout.touch, true, "the context emulates a touch tablet");
  assert.ok(layout.paragraphs >= 4);
  assert.deepEqual(layout.overlaps, []);
  assert.ok(layout.scroll.slice(0, 3).every(width => width <= layout.scroll[3]), "no horizontal overflow: " + layout.scroll);
  assert.ok(layout.hdr <= 768 && layout.toggle <= 768 && layout.dock[0] >= 0 && layout.dock[1] <= 768, JSON.stringify(layout));
  assert.equal(layout.chromeOverlap, false, "the zoom pill stays clear of the tool dock");

  // Touch: one tap opens a sticky in typing mode, one finger on empty board pans, a second tap commits.
  await page.locator(`.cv-card[data-key="text:${TEXT}"] p[data-part="0"] .cv-add-note`).tap();
  await page.waitForSelector("#cvNoteInput:focus");
  await page.keyboard.type("Touch note");
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/annotations")),
    page.touchscreen.tap(40, 700),
  ]);
  assert.equal(response.request().postDataJSON().targetType, "text_doc");
  assert.equal((await state()).annotations.some(ann => ann.text === "Touch note" && ann.quote?.exact), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test("Chromium: single-key opt-out and an unselected variant open the exact Stage item without approval", async t => {
  const { browser, watch, link, state } = await studio(t);
  const page = watch(await browser.newPage());
  await page.addInitScript(() => localStorage.setItem("ls_single_keys", "0"));
  await page.goto(link("mode=design&view=canvas"));
  await board(page);
  await page.click('.cv-dock [data-tool="box"]');
  const zoom = () => page.locator(".cv-zoom-pct").innerText();
  const initial = await zoom();
  for (const key of "vhdante10") {
    await page.keyboard.press(key);
    assert.equal(await page.locator(".cv-viewport").getAttribute("data-tool"), "box");
    assert.equal(await zoom(), initial);
  }
  await page.click('.cv-dock [data-tool="select"]');
  await page.keyboard.press("r");
  assert.equal(await page.locator(".cv-viewport").getAttribute("data-tool"), "select");
  const variant = card(page, `item:${BUNDLE}:AC-02`);
  assert.match(await variant.locator("img.after").getAttribute("src"), /navigation-rail.png/);
  await variant.locator('[data-decide="approved"]').click();
  await page.waitForSelector("#stageHost");
  assert.equal(new URL(page.url()).searchParams.get("item"), "AC-02");
  assert.equal((await state()).bundles[0].items.find(i => i.id === "AC-02").decision, "pending");
});

test("Chromium: a sticky autosaves while focused and pagehide flushes edits and new labels on reload", async t => {
  const { browser, watch, link, state } = await studio(t, root => createProject({ id: "blank" }, root));
  const page = watch(await browser.newPage());
  await page.goto(link("mode=design&view=canvas", "blank"));
  await board(page);
  const begin = async key => {
    await page.keyboard.press(key);
    const rect = await page.locator(".cv-viewport").boundingBox();
    await page.mouse.click(rect.x + rect.width * .75, rect.y + rect.height * .55);
    await page.waitForSelector("#cvNoteInput:focus");
  };
  await begin("n");
  const first = await saved(page, "POST", "/annotations", () => page.fill("#cvNoteInput", "Autosaved"));
  const id = (await first.json()).annotation.id;
  assert.equal(await page.inputValue("#cvNoteInput:focus"), "Autosaved");
  await page.fill("#cvNoteInput", "Final words");
  await page.reload();
  await board(page);
  const sticky = page.locator(`.cv-note[data-key="ann:${id}"]`);
  await sticky.getByText("Final words").waitFor();
  await sticky.dblclick();
  await page.fill("#cvNoteInput", "Existing edit");
  await page.reload();
  await board(page);
  await sticky.getByText("Existing edit").waitFor();
  await begin("t");
  await page.fill("#cvNoteInput", "Fast label");
  await page.reload();
  await board(page);
  await page.locator(".cv-note[data-label]").getByText("Fast label").waitFor();
  assert.deepEqual((await state("blank")).annotations.map(a => a.text).sort(), ["Existing edit", "Fast label"]);
});

test("Chromium: sticky autosave serializes delayed writes, retries after errors and saves >64 KiB notes", async t => {
  const { browser, watch, link, state, origin, projectsDir } = await studio(t, root => createProject({ id: "notes-race" }, root));

  // Verify null id/parentId compatibility and resilience against a corrupt .annotations-undo.json.
  const seeded = await fetch(`${origin}/api/projects/notes-race/annotations`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ id: null, parentId: null, targetType: "project", targetId: "notes-race", text: "Initial" }),
  });
  assert.equal(seeded.status, 201);
  const { annotation } = await seeded.json();
  fs.writeFileSync(path.join(projectsDir, "notes-race", ".annotations-undo.json"), "{corrupt-json", "utf8");
  const extra = await fetch(`${origin}/api/projects/notes-race/annotations`, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ targetType: "project", targetId: "notes-race", text: "Disposable" }),
  });
  const extraId = (await extra.json()).annotation.id;
  const del = await fetch(`${origin}/api/projects/notes-race/annotations/${extraId}`, {
    method: "DELETE", headers: { Origin: origin, "Content-Type": "application/json" },
  });
  assert.equal(del.status, 200);

  const page = watch(await browser.newPage());
  await page.goto(link("mode=design&view=canvas", "notes-race"));
  await board(page);

  // 1. Slow first PATCH must NOT overwrite newer text typed before it completes.
  let releaseFirst = null;
  let patchCount = 0;
  let maxConcurrent = 0;
  let active = 0;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    patchCount++;
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    if (patchCount === 1) await new Promise(resolve => { releaseFirst = resolve; });
    try { await route.continue(); } finally { active--; }
  });
  const sticky = page.locator(`.cv-note[data-key="ann:${annotation.id}"]`);
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  await page.fill("#cvNoteInput", "Move the logo");
  await page.waitForFunction(() => true);
  for (let i = 0; i < 40 && !releaseFirst; i++) await page.waitForTimeout(50);
  assert.ok(releaseFirst, "first autosave PATCH entered flight");
  await page.fill("#cvNoteInput", "Move the logo but keep the tagline");
  await page.keyboard.press("Control+Enter");
  await page.waitForTimeout(150);
  assert.equal(maxConcurrent, 1, "newer PATCH waits for the in-flight PATCH instead of racing");
  const finalPatch = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(`/annotations/${annotation.id}`) && r.request().postDataJSON()?.text === "Move the logo but keep the tagline");
  releaseFirst();
  await finalPatch;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  assert.equal((await state("notes-race")).annotations[0].text, "Move the logo but keep the tagline");
  await sticky.getByText("Move the logo but keep the tagline").waitFor();

  // 2. Failed autosave must retry when the user commits again.
  let failOnce = true;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() === "PATCH" && failOnce) {
      failOnce = false;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Offline" }) });
    }
    return route.continue();
  });
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  const failed = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 503);
  await page.fill("#cvNoteInput", "Retried after offline");
  await failed;
  await page.waitForTimeout(100);
  const retried = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 200);
  await page.keyboard.press("Control+Enter");
  await retried;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  assert.equal((await state("notes-race")).annotations[0].text, "Retried after offline");

  // 3. Notes over 64 KiB must save cleanly without hitting the browser keepalive limit.
  const largeText = "L".repeat(70 * 1024);
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  const largeSaved = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 200);
  await page.fill("#cvNoteInput", largeText);
  await page.keyboard.press("Control+Enter");
  await largeSaved;
  assert.equal((await state("notes-race")).annotations[0].text.length, 70 * 1024);

  // 4. Reverting back to the committed text (A -> B -> A) while B is in flight still saves A.
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  const seedDone = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 200);
  await page.fill("#cvNoteInput", "Approve");
  await page.keyboard.press("Control+Enter");
  await seedDone;

  let releaseNot = null;
  let abaCalls = 0;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    abaCalls++;
    if (abaCalls === 1) await new Promise(resolve => { releaseNot = resolve; });
    return route.continue();
  });
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  await page.fill("#cvNoteInput", "Approve NOT");
  for (let i = 0; i < 40 && !releaseNot; i++) await page.waitForTimeout(50);
  assert.ok(releaseNot, "autosave for Approve NOT entered flight");
  await page.fill("#cvNoteInput", "Approve");
  await page.keyboard.press("Control+Enter");
  const revertPatch = page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.text === "Approve");
  releaseNot();
  await revertPatch;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  assert.equal((await state("notes-race")).annotations[0].text, "Approve");
  await sticky.getByText("Approve", { exact: true }).waitFor();

  // 5. Immediate Undo right after queuing Second reverts to First (not the older Seed).
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  const firstDone = page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.text === "First");
  await page.fill("#cvNoteInput", "First");
  await page.keyboard.press("Control+Enter");
  await firstDone;

  let releaseSecond = null;
  let undoTestCalls = 0;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    undoTestCalls++;
    if (undoTestCalls === 1) await new Promise(resolve => { releaseSecond = resolve; });
    return route.continue();
  });
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  await page.fill("#cvNoteInput", "Second");
  await page.keyboard.press("Control+Enter");
  for (let i = 0; i < 40 && !releaseSecond; i++) await page.waitForTimeout(50);
  assert.ok(releaseSecond, "Second PATCH entered flight");
  await page.click('.cv-dock [data-history="undo"]');
  const undoPatch = page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.text === "First");
  releaseSecond();
  await undoPatch;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  assert.equal((await state("notes-race")).annotations[0].text, "First");
  await sticky.getByText("First", { exact: true }).waitFor();

  // 6. First autosave fails (503) while newer save succeeds -> Undo still reverts to First (not Seed).
  let failEdit = true;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() === "PATCH" && failEdit) {
      failEdit = false;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Offline" }) });
    }
    return route.continue();
  });
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  const failedEdit = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 503);
  await page.fill("#cvNoteInput", "Sec");
  await failedEdit;
  const savedSecond = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 200 && r.request().postDataJSON()?.text === "SecondAfterFail");
  await page.fill("#cvNoteInput", "SecondAfterFail");
  await page.keyboard.press("Control+Enter");
  await savedSecond;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  const undoAfterFail = page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.text === "First");
  await page.click('.cv-dock [data-history="undo"]');
  await undoAfterFail;
  assert.equal((await state("notes-race")).annotations[0].text, "First");

  // 7. Tab hidden mid-edit (aborted autosave + keepalive) still preserves Undo -> First.
  let releaseHideEdit = null;
  let hideEditCalls = 0;
  await page.route(`**/api/projects/notes-race/annotations/${annotation.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    hideEditCalls++;
    if (hideEditCalls === 1) await new Promise(resolve => { releaseHideEdit = resolve; });
    return route.continue();
  });
  await sticky.dblclick();
  await page.waitForSelector("#cvNoteInput:focus");
  await page.fill("#cvNoteInput", "HiddenEdit");
  for (let i = 0; i < 40 && !releaseHideEdit; i++) await page.waitForTimeout(50);
  assert.ok(releaseHideEdit, "mid-edit PATCH entered flight");
  const keepaliveEdit = page.waitForResponse(r => r.request().method() === "PATCH" && r.status() === 200 && r.request().postDataJSON()?.text === "HiddenEdit");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });
  releaseHideEdit();
  await keepaliveEdit;
  await page.unroute(`**/api/projects/notes-race/annotations/${annotation.id}`);
  const undoHideEdit = page.waitForResponse(r => r.request().method() === "PATCH" && r.request().postDataJSON()?.text === "First");
  await page.click('.cv-dock [data-history="undo"]');
  await undoHideEdit;
  assert.equal((await state("notes-race")).annotations[0].text, "First");

  // 8. Tab hidden mid-create with unchanged text preserves BOTH saved position and Undo.
  let releaseCreate = null;
  let createCalls = 0;
  await page.route("**/api/projects/notes-race/annotations", async route => {
    if (route.request().method() !== "POST") return route.continue();
    createCalls++;
    if (createCalls === 1) await new Promise(resolve => { releaseCreate = resolve; });
    return route.continue();
  });
  await page.keyboard.press("n");
  const vp = await page.locator(".cv-viewport").boundingBox();
  await page.mouse.click(vp.x + vp.width * 0.72, vp.y + vp.height * 0.42);
  await page.waitForSelector("#cvNoteInput:focus");
  await page.fill("#cvNoteInput", "CreatedBeforeHide");
  for (let i = 0; i < 40 && !releaseCreate; i++) await page.waitForTimeout(50);
  assert.ok(releaseCreate, "mid-create POST entered flight");
  const keepaliveCreate = page.waitForResponse(r => r.request().method() === "POST" && r.status() === 201 && r.request().postDataJSON()?.text === "CreatedBeforeHide");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });
  releaseCreate();
  const createdId = (await (await keepaliveCreate).json()).annotation.id;
  await page.unroute("**/api/projects/notes-race/annotations");
  await page.waitForTimeout(150);
  const afterCreate = await state("notes-race");
  assert.ok(afterCreate.canvasLayout.positions[`ann:${createdId}`], "saved position survives mid-create hide");
  assert.equal(await page.locator('.cv-dock [data-history="undo"]').isDisabled(), false, "Undo stays enabled after mid-create hide");
  const undoCreate = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().endsWith(`/annotations/${createdId}`));
  await page.click('.cv-dock [data-history="undo"]');
  await undoCreate;
  assert.equal((await state("notes-race")).annotations.some(a => a.id === createdId), false);
});
