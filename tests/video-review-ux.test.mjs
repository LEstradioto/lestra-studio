import { project, reelId, review } from "./review-browser.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { addAnnotation, deleteAnnotation, listAnnotations, resolveAnnotation } from "../packages/core/annotations.mjs";
import { listReels, markReelFeedbackReady, normalizeVersions, upsertReel } from "../packages/core/reels.mjs";
import { formatTimecode } from "../packages/server/reel-review.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { createProject } from "../packages/core/projects.mjs";
import { execFileSync } from "node:child_process";

const PROJECT = "screening", FERRY_REEL = "first-ferry-cut", STUDIO_REEL = "walkthrough";
const COLORS = ["#d946ef", "#facc15", "#22c55e", "#f97316"];

// Headless Chromium has no H.264 decoder, so the seeded cuts are short VP9 renders.
function seed(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-video-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectsDir = path.join(root, "projects");
  createProject({ id: PROJECT }, projectsDir);
  const renders = path.join(projectsDir, PROJECT, "renders");
  const out = file => path.join(renders, file);
  const render = (...args) => execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i",
    "color=c=teal:s=480x270:r=30:d=6", "-threads", "1", ...args]);
  render("-c:v", "libvpx-vp9", "-speed", "8", out("clip.mp4"));
  render("-frames:v", "1", out("frame.png"));
  const png = fs.readFileSync(out("frame.png"));
  const thumbnails = [1, 2, 3].map(n => {
    const file = "frame-" + n + ".png";
    fs.writeFileSync(out(file), png);
    return { file, label: "Frame " + n };
  });
  fs.writeFileSync(out("captions.srt"), "1\n00:00:01,000 --> 00:00:02,000\nFirst light");
  for (const id of [FERRY_REEL, STUDIO_REEL]) {
    const versions = [];
    const draftVideo = id + ".mp4";
    fs.copyFileSync(out("clip.mp4"), out(draftVideo));
    for (let version = 1; version <= (id === FERRY_REEL ? 3 : 2); version++) {
      const video = id + "-v" + version + ".mp4";
      fs.copyFileSync(out(draftVideo), out(video));
      versions.push({ version, video, label: "Cut " + version });
      upsertReel(PROJECT, { id, version, fps: 30, durationSec: 6, draftVideo, script: "Scene " + version }, projectsDir);
    }
    upsertReel(PROJECT, { id, versions, status: id === STUDIO_REEL ? "approved_draft" : "draft",
      transcript: Array.from({ length: 6 }, (_, start) => ({ start, end: start + 1, text: "Line " + start })),
      delivery: { master4k: draftVideo, social1080p: versions[0].video, captionsSrt: "captions.srt", thumbnails },
      videoDiff: { durationSec: 6, sampleFps: 1, samples: [0, 0.4, 0, 0, 0, 0], peaks: [{ t: 1, score: 0.4 }] },
    }, projectsDir);
  }
  const note = (id, text, extra) => addAnnotation(PROJECT, {
    id: "ann-film-" + id, text, targetId: FERRY_REEL, targetType: "reel", reelVersion: 3, ...extra,
  }, projectsDir);
  note("hold", "Hold the shot", { timeSec: 4, frameDataUrl: "data:image/png;base64," + png.toString("base64"),
    frameStrokes: ["arrow", "rect"].map((tool, i) => ({ tool, color: COLORS[i], points: [{ x: .1, y: .2 }, { x: .4, y: .5 }] })) });
  note("reply", "OK", { parentId: "ann-film-hold", timeSec: 4 });
  note("horizon", "Horizon reads uneven", { timeSec: 2 });
  note("cold", "Warm this up", { timeSec: 1, reelVersion: 1 });
  resolveAnnotation(PROJECT, "ann-film-cold", {}, projectsDir);
  return { root, projectsDir };
}

async function serve(t) {
  const seeded = seed(t);
  const config = {
    port: 0, host: "127.0.0.1", defaultProject: PROJECT, language: "en", disableUpdates: true,
    portfolioPath: path.join(seeded.root, "portfolio.json"), agentCallbackUrl: "", agentCallbackToken: "",
  };
  const { server } = createStudioServer({ projectsDir: seeded.projectsDir, settingsPath: path.join(seeded.root, "settings.json"), config });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = `${origin}/api/projects/${PROJECT}`;
  const project = async () => (await (await fetch(origin + "/api/state")).json()).projects.find(p => p.id === PROJECT);
  const send = (route, body, { method = "POST", headers = {} } = {}) => fetch(api + route, {
    method, headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(body),
  });
  return { ...seeded, origin, api, project, send };
}

test("review notes keep drawn shapes, one-level threads and revision context", t => {
  const { projectsDir } = seed(t);
  const add = input => addAnnotation(PROJECT, { targetType: "reel", targetId: FERRY_REEL, ...input }, projectsDir);
  const notes = () => listAnnotations(PROJECT, { targetType: "reel", targetId: FERRY_REEL }, projectsDir);

  const wave = Array.from({ length: 400 }, (_, i) => ({ x: i / 200 - 0.5, y: 0.5 }));
  const drawn = add({
    text: "Trim the wake", timeSec: 1.5, reelVersion: 3, timecodeFps: 30, author: "  Producer  ",
    frameStrokes: [
      { tool: "arrow", color: COLORS[0], points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }], bbox: [0.1, 0.2, 0.4, 0.5] },
      { tool: "pen", color: COLORS[3], points: wave },
      { tool: "rect", color: COLORS[1], points: [{ x: 0.3, y: 0.3 }] },
    ],
  });
  assert.deepEqual([drawn.reelVersion, drawn.timecodeFps, drawn.author], [3, 30, "Producer"]);
  const [arrow, pen, rect] = drawn.frameStrokes;
  assert.deepEqual([arrow.tool, arrow.color, arrow.points, arrow.bbox], ["arrow", COLORS[0], [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }], [0.1, 0.2, 0.4, 0.5]]);
  assert.equal(pen.points.length, 96, "long pen paths are resampled");
  assert.ok(pen.points.every(p => p.x >= 0 && p.x <= 1), "points stay inside the frame");
  assert.deepEqual(pen.points.at(-1), { x: 1, y: 0.5 }, "the last point survives resampling");
  assert.equal(rect.points, undefined, "a single point is not a shape");

  const plain = add({ text: "No thread fields", timeSec: 2 });
  for (const key of ["parentId", "author", "reelVersion", "timecodeFps"]) assert.equal(key in plain, false, key);

  const reply = add({ text: "Agreed", parentId: drawn.id, author: "Editor" });
  const nested = add({ text: "Me too", parentId: reply.id });
  assert.deepEqual([reply.parentId, nested.parentId], [drawn.id, drawn.id]);
  assert.throws(() => add({ text: "Orphan", parentId: "ann-missing" }), { statusCode: 400 });

  const status = id => notes().find(n => n.id === id).status;
  resolveAnnotation(PROJECT, drawn.id, { status: "resolved" }, projectsDir);
  assert.deepEqual([reply.id, nested.id].map(status), ["resolved", "resolved"]);
  resolveAnnotation(PROJECT, drawn.id, { status: "open" }, projectsDir);
  assert.deepEqual([reply.id, nested.id].map(status), ["open", "open"]);
  resolveAnnotation(PROJECT, reply.id, { status: "resolved" }, projectsDir);
  assert.deepEqual([drawn.id, nested.id].map(status), ["open", "open"], "a reply resolves alone");

  assert.equal(resolveAnnotation(PROJECT, drawn.id, { timeSec: null }, projectsDir).timeSec, null);
  assert.equal(status(drawn.id), "open", "moving a note to general keeps it open");

  deleteAnnotation(PROJECT, drawn.id, projectsDir);
  assert.deepEqual(notes().filter(n => [drawn.id, reply.id, nested.id].includes(n.id)), []);
});

test("reels expose revisions, transcript, delivery and the closed feedback round", t => {
  const { projectsDir } = seed(t);
  const reel = id => listReels(PROJECT, projectsDir).find(r => r.id === id);
  const ferry = reel(FERRY_REEL);
  assert.deepEqual(ferry.versions.map(v => [v.version, v.ready, v.video]), [1, 2, 3].map(n => [n, true, `${FERRY_REEL}-v${n}.mp4`]));
  assert.equal(ferry.fps, 30);
  assert.deepEqual(ferry.transcript.map(l => l.start), [...ferry.transcript.map(l => l.start)].sort((a, b) => a - b));
  assert.ok(ferry.transcript.every(l => l.end >= l.start && l.text));
  assert.equal(ferry.deliveryReady, true);
  assert.equal(ferry.delivery.thumbnails.length, 3);
  assert.equal(reel(STUDIO_REEL).versions.length, 2);

  const rendersDir = path.join(projectsDir, PROJECT, "renders");
  assert.deepEqual(normalizeVersions([
    { version: 2, video: "b.mp4" }, { version: 1, video: "../outside.mp4" }, { version: "x", video: "c.mp4" }, { version: 2, video: "a.mp4" },
  ], rendersDir).map(v => [v.version, v.video]), [[2, "a.mp4"]]);

  assert.deepEqual([formatTimecode(84.5, 30), formatTimecode(0, 24), formatTimecode(-3, 30)], ["01:24:15", "00:00:00", "00:00:00"]);

  const closed = markReelFeedbackReady(PROJECT, FERRY_REEL, projectsDir);
  assert.deepEqual([closed.status, closed.feedbackReadyRound], ["needs_changes", ferry.round]);
  assert.ok(Date.parse(closed.feedbackReadyAt));
  const approved = markReelFeedbackReady(PROJECT, STUDIO_REEL, projectsDir);
  assert.equal(approved.status, "approved_draft", "a decided reel keeps its decision");
  assert.throws(() => markReelFeedbackReady(PROJECT, "missing-reel", projectsDir), { statusCode: 404 });

  upsertReel(PROJECT, { id: FERRY_REEL, title: "First ferry, retitled" }, projectsDir);
  const kept = reel(FERRY_REEL);
  assert.deepEqual([kept.versions.length, kept.transcript.length, kept.feedbackReadyAt], [3, ferry.transcript.length, closed.feedbackReadyAt]);
});

test("the review API guards Feedback Ready, broadcasts it and packs the delivery", async t => {
  const { origin, api, project, send } = await serve(t);
  const ready = `/reels/${FERRY_REEL}/feedback-ready`;

  const foreign = await send(ready, { version: 3 }, { headers: { Origin: "https://example.invalid" } });
  assert.equal(foreign.status, 403);
  const untyped = await send(ready, { version: 3 }, { headers: { "Content-Type": "text/plain" } });
  assert.equal(untyped.status, 415);
  assert.equal((await send("/reels/missing-reel/feedback-ready", {})).status, 404);
  assert.equal((await project()).reels[0].feedbackReadyAt ?? null, null);

  const reply = await (await send("/annotations", {
    targetType: "reel", targetId: FERRY_REEL, parentId: "ann-film-horizon", text: "Leveling it now.", author: "Editor", reelVersion: 3, timecodeFps: 30,
  })).json();
  const stored = reply.state.projects[0].annotations.find(a => a.text === "Leveling it now.");
  assert.deepEqual([stored.parentId, stored.author, stored.reelVersion], ["ann-film-horizon", "Editor", 3]);
  await send(`/annotations/${stored.id}`, {}, { method: "DELETE" });

  // The page learns about a closed round from the same SSE snapshot every other mutation sends.
  const abort = new AbortController();
  t.after(() => abort.abort());
  const events = await fetch(origin + "/api/events", { signal: abort.signal });
  const reader = events.body.getReader();
  const closedSnapshot = (async () => {
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return false;
      text += Buffer.from(value).toString("utf8");
      if (/event: snapshot\ndata: [^\n]*"feedbackReadyRound":3/.test(text)) return true;
      text = text.slice(text.lastIndexOf("event: snapshot"));
    }
  })();

  const preview = await (await send(ready, { dryRun: true })).json();
  assert.equal(preview.payload.counts.shapes, 2);
  assert.equal((await project()).reels[0].feedbackReadyAt, undefined);
  const result = await (await send(ready, {})).json();
  assert.equal(result.payload.feedbackReadyAt, result.state.projects[0].reels[0].feedbackReadyAt);
  assert.equal(result.delivered, false);
  assert.equal(await closedSnapshot, true);
  abort.abort();

  const head = await fetch(`${api}/reels/${FERRY_REEL}/delivery?bundle=social`, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-type")], [200, "application/zip"]);
  assert.match(head.headers.get("content-disposition"), /first-ferry-cut-social\.zip/);
  assert.equal((await fetch(`${api}/reels/${FERRY_REEL}/delivery?bundle=everything`)).status, 400);
  assert.equal((await fetch(`${api}/reels/missing-reel/delivery`)).status, 404);
});

test("a reviewer draws on a quiet stage, threads, closes the round, switches revisions and downloads the delivery", async t => {
  const { origin, project, send } = await serve(t);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const link = (reel, extra = "") => `${origin}/?project=${PROJECT}&mode=reels&reel=${reel}${extra}`;
  const playerReady = () => page.waitForFunction(() => document.querySelector("#reelPlayer")?.readyState >= 2);
  const note = text => page.locator(".rnote", { hasText: text });
  const noteCount = () => page.locator(".rnote").count();
  const notes = async () => (await project()).annotations.filter(a => a.targetId === FERRY_REEL);
  const stored = async text => (await notes()).find(a => a.text === text);
  const text = selector => page.locator(selector).innerText().then(value => value.trim());
  const drawerOpen = (view = page) => view.evaluate(() => document.querySelector("#reelStageRoot").classList.contains("drawer-open"));
  const drag = async (x1, y1, x2, y2, view = page) => {
    const box = await view.locator("#reelDrawCanvas").boundingBox();
    const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
    await view.mouse.move(...at(x1, y1));
    await view.mouse.down();
    await view.mouse.move(...at((x1 + x2) / 2, (y1 + y2) / 2), { steps: 4 });
    await view.mouse.move(...at(x2, y2), { steps: 4 });
    await view.mouse.up();
  };
  const command = async label => {
    await page.keyboard.press("Control+k");
    await page.waitForSelector("#cmdInput:focus");
    await page.fill("#cmdInput", label);
    await page.locator("#cmdList .cmd-opt[aria-selected='true']", { hasText: label }).waitFor();
    await page.keyboard.press("Enter");
  };

  await page.goto(link(FERRY_REEL));
  await playerReady();

  await t.test("the default stage shows the video, revision pills and one bar, with no diff chrome", async () => {
    for (const gone of ["#reelCompareBar", "#reelHeatBar", ".reel-heat-cap", ".reel-peak-chip", "#btnReelStripToggle", "#reelPrevPlayer", "#reelUnreadPill", "#reelDeliveryToggle"]) {
      assert.equal(await page.locator(gone).count(), 0, gone);
    }
    assert.equal(await drawerOpen(), false);
    assert.equal(await page.locator("#reelIdMeta").isVisible(), false, "the raw reel id stays off the stage");
    const pills = await page.locator("#reelVersionBar [data-reel-version]").evaluateAll(list => list.map(b => [b.textContent.trim(), b.title]));
    assert.deepEqual(pills.map(pill => pill[0]), ["v1", "v2", "v3"]);
    assert.ok(pills.every(pill => pill[1].length > 2), "the full label lives in the tooltip");
    // Everything written on the stage around the player.
    assert.equal((await text(".rcenter")).replace(/\s+/g, " "), "v1 v2 v3 00:00:00 Draw Note");
    assert.match(await page.getAttribute("#reelQuickTc", "title"), /30 fps/);
    const dots = await page.locator("#reelTimesRow [data-jump]").evaluateAll(list => list.map(dot => [dot.dataset.tip, Math.round(dot.getBoundingClientRect().left)]));
    assert.equal(dots.length, 2, "one dot per open, timecoded note");
    assert.match(dots[0][0], /^@\d\d:\d\d:\d\d · /);
    assert.notEqual(dots[0][1], dots[1][1], "dots sit at their own time");
    await page.locator('#reelTimesRow [data-note="ann-film-hold"]').click();
    await page.waitForSelector("#reelShapesOverlay g");
    const held = (await notes()).find(a => a.id === "ann-film-hold");
    assert.ok(Math.abs(await page.evaluate(() => document.querySelector("#reelPlayer").currentTime) - held.timeSec) < 0.05);
    assert.equal(await drawerOpen(), false);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#reelShapesOverlay", { state: "detached" });
  });

  await t.test("Draw opens a floating bar under the video and never the notes panel", async () => {
    await page.evaluate(() => { document.querySelector("#reelPlayer").currentTime = 1.5; });
    await page.click("#btnReelQuickDraw");
    await page.waitForSelector("#reelDrawBar:not([hidden])");
    assert.equal(await drawerOpen(), false);
    assert.equal(await page.locator("#reelQuickBar").isVisible(), false, "the draw bar takes the quick bar's place");
    assert.equal(await page.evaluate(() => document.querySelector("#reelPlayer").paused), true);
    const player = await page.locator("#reelPlayerWrap").boundingBox();
    const bar = await page.locator("#reelDrawBar").boundingBox();
    assert.ok(bar.y >= player.y + player.height && bar.y - (player.y + player.height) < 24, "the bar sits directly beneath the video");
    assert.equal((await text("#reelDrawBar")).replace(/\s+/g, " "), "Save ↵", "no helper prose");
    assert.equal(await page.getAttribute("#reelDrawNote", "placeholder"), "Note (optional)…");
    assert.deepEqual(await page.locator("[data-draw-tool]").evaluateAll(list => list.map(b => b.dataset.drawTool)), ["arrow", "line", "rect", "pen"]);
    assert.deepEqual(await page.locator("[data-draw-color]").evaluateAll(list => list.map(b => b.dataset.drawColor)), COLORS);
    assert.equal(await page.locator("#btnDrawClear").isVisible(), false, "Clear appears with the first shape");

    await drag(0.2, 0.2, 0.45, 0.5);
    for (const [tool, color, path] of [["rect", COLORS[1], [0.5, 0.55, 0.75, 0.75]], ["line", COLORS[2], [0.1, 0.8, 0.4, 0.78]], ["pen", COLORS[3], [0.7, 0.2, 0.85, 0.35]]]) {
      await page.click(`[data-draw-tool="${tool}"]`);
      await page.click(`[data-draw-color="${color}"]`);
      await drag(...path);
    }
    const count = () => page.locator("#reelDrawCount").textContent();
    assert.match(await count(), /4 shapes/);
    await page.click("#btnDrawUndo");
    assert.match(await count(), /3 shapes/);
    await page.click("#btnDrawRedo");
    assert.match(await count(), /4 shapes/);
    await page.click("#btnDrawClear");
    assert.equal(await count(), "");
    await page.click("#btnDrawUndo");
    assert.match(await count(), /4 shapes/);

    await page.fill("#reelDrawNote", "Trim the wake here");
    await page.press("#reelDrawNote", "Enter");
    await page.waitForSelector("#reelDrawBar", { state: "hidden" });
    await page.waitForSelector("#reelDrawCanvas", { state: "detached" });
    await page.locator("#toast, .toast", { hasText: "Saved @00:01:15" }).first().waitFor();
    assert.equal(await drawerOpen(), false, "saving leaves the panel closed");
    assert.equal(await page.locator("#reelQuickBar").isVisible(), true);
    const saved = await stored("Trim the wake here");
    assert.deepEqual([saved.timeSec, saved.reelVersion, saved.timecodeFps], [1.5, 3, 30]);
    assert.deepEqual(saved.frameStrokes.map(s => [s.tool, s.color]), [["arrow", COLORS[0]], ["rect", COLORS[1]], ["line", COLORS[2]], ["pen", COLORS[3]]]);
    assert.ok(saved.frameStrokes.every(s => s.points.length >= 2 && s.bbox));
    const frame = await fetch(`${origin}/media/${PROJECT}/annotations-frames/${saved.frameFile}`);
    assert.equal(Buffer.from(await frame.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    await page.waitForFunction(() => document.querySelectorAll("#reelTimesRow [data-jump]").length === 3);
  });

  await t.test("a drawing saves with no words, from the Save button", async () => {
    await page.evaluate(() => { document.querySelector("#reelPlayer").currentTime = 0.5; });
    await page.click("#btnReelQuickDraw");
    await page.waitForSelector("#reelDrawBar:not([hidden])");
    await page.click("#btnDrawSave");
    await page.locator("#toast, .toast", { hasText: /Draw on the video/ }).first().waitFor();
    assert.equal(await page.locator("#reelDrawBar").isVisible(), true, "nothing to save keeps the bar open");
    // A state update re-renders the stage mid-stroke (here: another client resolving a note). The stroke survives.
    const box = await page.locator("#reelDrawCanvas").boundingBox();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.45, { steps: 3 });
    await page.evaluate(() => { document.querySelector("#reelPlayerWrap").dataset.before = "1"; });
    await send("/annotations/ann-film-cold", { status: "resolved" }, { method: "PATCH" });
    await page.waitForFunction(() => document.querySelector("#reelPlayerWrap") && !document.querySelector("#reelPlayerWrap").dataset.before);
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 3 });
    await page.mouse.up();
    assert.match(await page.locator("#reelDrawCount").textContent(), /1 shape/);
    assert.equal(await page.locator("#reelDrawBar").isVisible(), true);
    await page.keyboard.press("Enter");
    await page.waitForSelector("#reelDrawBar", { state: "hidden" });
    await page.waitForFunction(() => document.querySelectorAll("#reelTimesRow [data-jump]").length === 4);
    const wordless = (await notes()).find(a => a.timeSec === 0.5);
    assert.deepEqual([wordless.frameStrokes.length, Boolean(wordless.frameFile)], [1, true]);
    assert.equal(await drawerOpen(), false);

    await page.click("#btnReelQuickDraw");
    await page.waitForSelector("#reelDrawBar:not([hidden])");
    await page.click("#btnDrawCancel");
    await page.waitForSelector("#reelDrawBar", { state: "hidden" });
    assert.equal((await notes()).length, 6, "closing the bar saves nothing");
  });

  await t.test("the notes panel opens on request and carries three calm layers", async () => {
    await page.click("#btnReelCommentAt");
    await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
    assert.equal(await drawerOpen(), true);
    for (const gone of ["#reelDrawer [data-round-callout]", "#reelDrawer [data-notify-agent]", "#reelDrawer .rdrawer-title", "#reelDrawer .drawer-head", "#btnReRender"]) {
      assert.equal(await page.locator(gone).count(), 0, gone);
    }
    assert.deepEqual(await page.locator("#reelDrawerTabs [data-rtab]").evaluateAll(list => list.map(b => b.dataset.rtab)), ["notes", "transcript"]);
    assert.equal((await text("#reelDrawerTabs")).replace(/\s+/g, " "), "Notes 4 Transcript");
    assert.equal(await page.locator("#btnUndoReel").isVisible(), true, "Undo shows while there is something to undo");
    assert.equal((await text("#reelNotesFilter .rn-seg")).replace(/\s+/g, " "), "Open 4 Resolved 1");
    assert.deepEqual(await page.locator("#reelVersionFilter option").evaluateAll(list => list.map(o => [o.value, o.textContent])), [["all", "All"], ["3", "v3"], ["2", "v2"], ["1", "v1"]]);
    assert.equal(await page.getAttribute("#reelNoteInput", "placeholder"), "Add a note…");
    assert.equal(await page.locator("#reelSaveState").isVisible(), false, "no auto-save label at rest");
    assert.equal((await text("#reelComposer")).replace(/\s+/g, " "), "General @00:00:15 Post");

    const drawn = note("Trim the wake here");
    assert.match(await text(".rnote:has-text('Trim the wake here') .rn-tc"), /^@00:01:15$/);
    assert.match(await drawn.locator("[data-shapes]").innerText(), /4 shapes/);
    assert.equal(await drawn.locator("[data-open-frame-lightbox]").count(), 1, "the thumbnail still opens the lightbox");
    const wordless = page.locator(".rnote", { has: page.locator('.rn-tc[data-jump="0.5"]') });
    assert.equal(await wordless.locator(".note-body").count(), 0, "a wordless drawing shows no placeholder text");
    await drawn.locator("[data-shapes]").click();
    await page.waitForSelector("#reelShapesOverlay g");
    assert.equal(await page.locator("#reelShapesOverlay g").count(), 4);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#reelShapesOverlay", { state: "detached" });
  });

  await t.test("the composer pencil draws in the same floating bar, and the note is saved once", async () => {
    await page.fill("#reelNoteInput", "Lift the shadows");
    await page.waitForSelector("#reelSaveState.saved");
    await page.click("#btnReelDrawToggle");
    await page.waitForSelector("#reelDrawBar:not([hidden])");
    assert.equal(await page.inputValue("#reelDrawNote"), "Lift the shadows", "the words typed in the panel travel to the bar");
    await drag(0.4, 0.4, 0.6, 0.55);
    await page.click("#btnDrawSave");
    await page.waitForSelector("#reelDrawBar", { state: "hidden" });
    await note("Lift the shadows").locator("[data-shapes]").waitFor();
    assert.equal((await notes()).filter(a => a.text === "Lift the shadows").length, 1, "autosave and Save write one note");
    assert.equal(await page.inputValue("#reelNoteInput"), "");
  });

  await t.test("the composer moves between a general note and a timed one", async () => {
    await page.click("#btnReelNoteGeneral");
    assert.equal(await text("#reelLiveTime"), "+ Add time");
    await page.fill("#reelNoteInput", "Overall pacing feels right");
    await page.press("#reelNoteInput", "Enter");
    await note("Overall pacing feels right").locator(".rn-general").waitFor();
    assert.equal((await stored("Overall pacing feels right")).timeSec ?? null, null);
    await page.click("#btnReelNoteTime");
    assert.match(await text("#reelLiveTime"), /^@\d\d:\d\d:\d\d$/);
  });

  await t.test("replies thread under a note, and Open, Resolved and revision filters agree", async () => {
    await note("Horizon reads").locator("[data-reply]").click();
    await page.fill("#reelReplyInput", "Leveling it in the next pass.");
    await page.press("#reelReplyInput", "Enter");
    await note("Horizon reads").locator(".rn-reply-body", { hasText: "Leveling it" }).waitFor();
    assert.equal((await stored("Leveling it in the next pass.")).parentId, "ann-film-horizon");

    const reply = await stored("Leveling it in the next pass.");
    const row = page.locator(`[data-ann-card="${reply.id}"]`);
    await row.locator("[data-del-ann]").click();
    await row.waitFor({ state: "detached" });
    const restored = page.waitForResponse(r => r.url().endsWith("/annotations/" + reply.id + "/restore"));
    await page.keyboard.press("Control+z");
    assert.deepEqual((await (await restored).json()).restored, [reply]);
    await row.waitFor();
    await note("Overall pacing").locator("[data-resolve]").click();
    await note("Overall pacing").waitFor({ state: "detached" });
    await page.click('[data-note-filter="resolved"]');
    await note("Overall pacing").waitFor();
    assert.equal(await noteCount(), 2);
    await note("Overall pacing").locator("[data-reopen]").click();
    await note("Overall pacing").waitFor({ state: "detached" });
    assert.equal((await stored("Overall pacing feels right")).status, "open");

    await page.selectOption("#reelVersionFilter", "1");
    assert.equal(await noteCount(), 1, "v1 has one resolved note");
    await page.click('[data-note-filter="open"]');
    assert.equal(await noteCount(), 0, "v1 has no open notes");
    await page.selectOption("#reelVersionFilter", "all");
    assert.equal(await noteCount(), 6);
  });

  await t.test("the transcript follows the player and seeds a timed note", async () => {
    await page.click('[data-rtab="transcript"]');
    await page.locator("[data-tseek]").nth(3).click();
    await page.waitForFunction(() => document.querySelector('.rt-line[data-tline="3"]')?.classList.contains("on"));
    const [now, start] = await page.evaluate(() => [document.querySelector("#reelPlayer").currentTime, Number(document.querySelector('.rt-line[data-tline="3"]').dataset.start)]);
    assert.ok(Math.abs(now - start) < 0.05, `player at ${now}, line starts at ${start}`);
    assert.equal(await page.locator(".rt-line.on").count(), 1);
    await page.click("#btnReelCopyTimeLink");
    const copied = new URL(await page.evaluate(() => navigator.clipboard.readText()));
    assert.deepEqual([copied.searchParams.get("reel"), Number(copied.searchParams.get("t"))], [FERRY_REEL, Number(start.toFixed(2))]);
    await page.locator(".rt-line").nth(5).hover();
    await page.locator("[data-tnote]").nth(5).click();
    await page.waitForSelector("#reelNoteInput:focus");
    assert.match(await text("#reelLiveTime"), /^@\d\d:\d\d:\d\d$/);
    assert.equal(await page.locator('[data-rtab="notes"].on').count(), 1, "the note opens in the Notes tab");
  });

  await t.test("the global turn replaces the local video handoff", async () => {
    assert.equal(await page.locator("#btnFeedbackReady, #reelReadyPop").count(), 0);
    await page.click("#btnGlobalFeedbackReady");
    await page.waitForSelector("#frCommit");
    assert.equal((await project()).reels[0].feedbackReadyAt ?? null, null);
    await page.click("#frCommit");
    await page.waitForSelector("#feedbackReadyModal .fr-saved");
    assert.equal((await project()).reels[0].feedbackReadyRound, 3);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#feedbackReadyModal", { state: "hidden" });
  });

  await t.test("the comparison is one command away, and revisions keep the playhead and its mode", async () => {
    await page.click("#btnCloseReelDrawer");
    await command("Compare with the previous version");
    await page.waitForSelector("#reelCompareBar");
    assert.equal(await page.getAttribute("#reelPlayerWrap", "data-compare-mode"), "split", "it opens straight into the split view");
    assert.equal(await page.locator("#reelHeatBar").count(), 1);
    assert.ok(await page.locator("#reelTimesRow .reel-peak-chip").count() > 0, "diff peaks join the note strip");
    const before = await page.evaluate(() => document.querySelector("#reelPlayer").currentTime);
    await page.click('[data-reel-version="2"]');
    await page.waitForFunction(() => /-v2\.mp4/.test(document.querySelector("#reelPlayer")?.dataset.mediaSrc || "") && document.querySelector("#reelPlayer").readyState >= 1);
    await page.waitForFunction(at => Math.abs(document.querySelector("#reelPlayer").currentTime - at) < 0.1, before);
    const v2 = await page.evaluate(() => ({
      mode: document.querySelector("#reelPlayerWrap").dataset.compareMode, prev: document.querySelector("#reelPrevPlayer")?.dataset.prevSrc || "",
    }));
    assert.equal(v2.mode, "split");
    assert.match(v2.prev, /-v1\.mp4/, "v2 compares against v1");
    await page.click('[data-reel-version="1"]');
    await page.waitForFunction(() => /-v1\.mp4/.test(document.querySelector("#reelPlayer")?.dataset.mediaSrc || ""));
    assert.equal(await page.locator("#reelCompareBar").count(), 0, "the first revision has nothing to compare");
    const decisions = page.locator("[data-reel-st], #btnReelAdjust");
    assert.equal(await decisions.count(), 4);
    for (const control of await decisions.all()) {
      assert.ok(await control.isDisabled());
      assert.match(await control.getAttribute("data-tip"), /latest version v3/);
    }
    const writes = [];
    const watch = r => { if (r.method() === "PATCH" && r.url().endsWith("/reels/" + FERRY_REEL)) writes.push(r); };
    page.on("request", watch);
    for (const key of ["a", "c", "r", "Shift+a"]) {
      await page.evaluate(() => { document.querySelector("#toast").textContent = ""; });
      await page.keyboard.press(key);
      await page.waitForFunction(() => /latest version v3/.test(document.querySelector("#toast").textContent));
    }
    await project();
    page.off("request", watch);
    assert.equal(writes.length, 0);
    await page.click('[data-reel-version="3"]');
    await page.waitForFunction(() => /renders\/first-ferry-cut\.mp4/.test(document.querySelector("#reelPlayer")?.dataset.mediaSrc || ""));
    assert.equal(await page.locator("#reelCompareBar").count(), 0, "the comparison stays off until asked for again");
    await command("Compare with the previous version");
    await page.waitForSelector("#reelCompareBar");
    await command("Hide the comparison");
    await page.waitForSelector("#reelCompareBar", { state: "detached" });
    assert.equal(await page.locator("#reelHeatBar").count(), 0);
  });

  await t.test("a time link opens the revision at that frame, with notes filtered to it", async () => {
    await page.goto(link(FERRY_REEL, "&t=1.5&rev=2"));
    await page.waitForFunction(() => /-v2\.mp4/.test(document.querySelector("#reelPlayer")?.dataset.mediaSrc || "") && Math.abs(document.querySelector("#reelPlayer").currentTime - 1.5) < 0.05);
    assert.equal(await page.locator('#reelVersionBar [data-reel-version="2"].on').count(), 1);
    await page.click("#btnReelInfo");
    assert.equal(await page.inputValue("#reelVersionFilter"), "2");
  });

  await t.test("an approved reel offers the final delivery", async () => {
    await page.goto(link(STUDIO_REEL));
    await page.waitForSelector("#reelDeliveryToggle");
    assert.equal((await text("#reelDeliveryToggle")).replace(/\s+/g, " "), "Final delivery", "one pill on the review stage");
    await page.click('[data-reel-delivery="1"]');
    await page.waitForSelector("#reelDelivery #btnDeliveryAll");
    assert.match(await text("#btnDeliveryAll"), /Download all\s+4K \+ Social \+ SRT \+ PNGs/);
    assert.match(await text("#btnDeliverySocial"), /Download social\s+1080p \+ SRT \+ PNGs/);
    assert.deepEqual(await page.locator("#reelDelivery h3").evaluateAll(list => list.map(n => n.textContent.trim())), ["Video and captions", "Thumbnails"]);
    assert.equal(await page.locator("#reelDelivery .rd-row").count(), 6);
    await page.waitForFunction(() => [...document.querySelectorAll("[data-delivery-dim]")].filter(n => n.textContent.includes("×")).length >= 4);
    const download = page.waitForEvent("download");
    await page.click("#btnDeliverySocial");
    assert.equal((await download).suggestedFilename(), `${STUDIO_REEL}-social.zip`);
    await page.click('[data-reel-delivery="0"]');
    await page.waitForSelector("#reelPlayer");
  });

  await t.test("Portuguese on a touch tablet keeps the panel readable and the draw bar touch-sized", async () => {
    const tablet = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: true });
    const view = await tablet.newPage();
    view.setDefaultTimeout(8000);
    view.on("pageerror", error => errors.push(error.message));
    await view.goto(link(FERRY_REEL, "&lang=pt-BR"));
    await view.waitForFunction(() => document.querySelector("#reelPlayer")?.readyState >= 2);
    await view.click("#btnReelQuickDraw");
    await view.waitForSelector("#reelDrawBar:not([hidden])");
    assert.equal(await drawerOpen(view), false, "drawing on a narrow screen opens no panel");
    assert.equal(await view.getAttribute("#reelDrawNote", "placeholder"), "Nota (opcional)…");
    const targets = await view.locator("#reelDrawBar .rdb-tool:visible, #reelDrawBar .rdb-save, #reelDrawNote").evaluateAll(list => list.map(el => Math.round(el.getBoundingClientRect().height)));
    assert.ok(targets.length >= 8 && targets.every(height => height >= 40 && height <= 44), JSON.stringify(targets));
    await drag(0.3, 0.3, 0.6, 0.55, view);
    await view.click("#btnDrawSave");
    await view.waitForSelector("#reelDrawBar", { state: "hidden" });
    assert.equal(await drawerOpen(view), false);

    await view.click("#btnReelInfo");
    await view.waitForSelector("#reelDrawerTabs");
    const tabs = await view.locator("#reelDrawerTabs .rtabs button").evaluateAll(list => list.map(b => {
      const label = b.querySelector("span");
      return [label.textContent.trim(), label.scrollWidth > label.clientWidth, b.getBoundingClientRect().height >= 36];
    }));
    assert.deepEqual(tabs.map(tab => tab[0]), ["Notas", "Transcrição"]);
    assert.ok(tabs.every(tab => !tab[1]), "no label is cut");
    assert.ok(tabs.every(tab => tab[2]), "touch targets stay tall");
    assert.equal(await view.getAttribute("#reelNoteInput", "placeholder"), "Escreva uma nota…");
    await tablet.close();
  });

  assert.deepEqual(errors, []);
});

test("Chromium: Videos Space pauses without stealing focus, Enter opens and focuses note, Esc returns to video, I toggles panel", async t => {
  const { page, open, read, projectsDir } = await review(t);
  upsertReel(project, { id: "reel-second-clip", title: "Second clip", script: "Second clip script" }, projectsDir);
  await open("reels", reelId);
  await page.evaluate(() => {
    const v = document.getElementById("reelPlayer");
    if (v) v.muted = true;
  });

  // Space starts playback, Space again pauses without opening the drawer or focusing #reelNoteInput
  await page.keyboard.press("Space");
  await page.waitForFunction(() => {
    const v = document.getElementById("reelPlayer");
    return Boolean(v && !v.paused);
  });
  await page.keyboard.press("Space");
  await page.waitForFunction(() => {
    const v = document.getElementById("reelPlayer");
    return Boolean(v && v.paused);
  });
  const afterPause = await page.evaluate(() => ({
    drawerOpen: Boolean(document.getElementById("reelStageRoot")?.classList.contains("drawer-open")),
    activeId: document.activeElement?.id || "",
  }));
  assert.equal(afterPause.drawerOpen, false);
  assert.notEqual(afterPause.activeId, "reelNoteInput");

  // Space resumes cleanly and ArrowRight/ArrowLeft still navigate reels right after pause
  await page.keyboard.press("Space");
  await page.waitForFunction(() => !document.getElementById("reelPlayer")?.paused);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => Boolean(document.getElementById("reelPlayer")?.paused));

  await page.keyboard.press("ArrowRight");
  await page.waitForFunction((id) => document.getElementById("reelIdMeta")?.textContent?.trim() !== id, reelId);
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction((id) => document.getElementById("reelIdMeta")?.textContent?.trim() === id, reelId);

  // Enter pauses (if playing), opens drawer, and focuses #reelNoteInput without changing status
  const statusBefore = (await read()).reels.find((r) => r.id === reelId).status;
  await page.keyboard.press("Enter");
  await page.waitForFunction(() =>
    document.getElementById("reelStageRoot")?.classList.contains("drawer-open") &&
    document.activeElement?.id === "reelNoteInput"
  );
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, statusBefore);

  // Esc blurs #reelNoteInput back to video controls, and I cleanly toggles the drawer closed then open without stealing focus
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.id !== "reelNoteInput");
  await page.keyboard.press("i");
  await page.waitForFunction(() => !document.getElementById("reelStageRoot")?.classList.contains("drawer-open"));
  await page.keyboard.press("i");
  await page.waitForFunction(() => document.getElementById("reelStageRoot")?.classList.contains("drawer-open"));
  assert.notEqual(await page.evaluate(() => document.activeElement?.id || ""), "reelNoteInput");
});

test("Chromium: press-and-hold on any video player accelerates to 2x and restores cleanly on release", async t => {
  const { page, open } = await review(t);
  await open("reels", reelId);
  await page.waitForFunction(() => {
    const v = document.getElementById("reelPlayer");
    return Boolean(v && v.readyState >= 1);
  });
  await page.click("#btnReelSpeed");
  await page.evaluate(async () => {
    const v = document.getElementById("reelPlayer");
    v.muted = true;
    v.loop = true;
    await v.play();
  });

  const box = await page.locator("#reelPlayer").boundingBox();
  assert.ok(box && box.width > 50 && box.height > 80);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height * 0.4;

  // 1. Playing at 1.25x: hold >= 260ms -> 2x + pill visible; release -> restores 1.25x and stays playing
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForFunction(() => {
    const v = document.getElementById("reelPlayer");
    const pill = document.getElementById("videoHoldSpeedPill");
    return v?.playbackRate === 2 && pill?.classList.contains("show");
  });
  const duringPlayHold = await page.evaluate(() => ({
    paused: document.getElementById("reelPlayer").paused,
    rate: document.getElementById("reelPlayer").playbackRate,
    pill: document.getElementById("videoHoldSpeedPill")?.textContent?.trim() || "",
  }));
  assert.equal(duringPlayHold.paused, false);
  assert.equal(duringPlayHold.rate, 2);
  assert.match(duringPlayHold.pill, /2×/);

  await page.mouse.up();
  await page.waitForTimeout(180);
  const afterPlayHold = await page.evaluate(() => ({
    paused: document.getElementById("reelPlayer").paused,
    rate: document.getElementById("reelPlayer").playbackRate,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  assert.equal(afterPlayHold.rate, 1.25);
  assert.equal(afterPlayHold.pillShown, false);
  assert.equal(afterPlayHold.paused, false, "Releasing 2x hold on a playing video must NOT pause it");

  // 2. Paused video: hold >= 260ms -> plays at 2x; release -> restores rate and pauses again
  await page.evaluate(() => {
    const v = document.getElementById("reelPlayer");
    v.pause();
  });
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForFunction(() => {
    const v = document.getElementById("reelPlayer");
    return v && !v.paused && v.playbackRate === 2;
  });
  await page.mouse.up();
  await page.waitForTimeout(180);
  const afterPausedHold = await page.evaluate(() => ({
    paused: document.getElementById("reelPlayer").paused,
    rate: document.getElementById("reelPlayer").playbackRate,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  assert.equal(afterPausedHold.rate, 1.25);
  assert.equal(afterPausedHold.paused, true, "Releasing 2x hold on a paused video must pause it again");
  assert.equal(afterPausedHold.pillShown, false);

  // 3. Bottom native controls zone must NOT trigger 2x hold
  const bottomY = box.y + box.height - 16;
  await page.mouse.move(cx, bottomY);
  await page.mouse.down();
  await page.waitForTimeout(340);
  const inControlsHold = await page.evaluate(() => ({
    rate: document.getElementById("reelPlayer").playbackRate,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  await page.mouse.up();
  assert.equal(inControlsHold.rate, 1.25);
  assert.equal(inControlsHold.pillShown, false);

  // 4. Other <video controls> players (e.g. .rec-player) get the exact same 2x hold behavior
  await page.evaluate(async () => {
    const src = document.getElementById("reelPlayer").currentSrc;
    const recV = document.createElement("video");
    recV.id = "testRecPlayer";
    recV.className = "rec-player";
    recV.controls = true;
    recV.muted = true;
    recV.loop = true;
    recV.src = src;
    recV.style.cssText = "position:fixed;top:80px;left:80px;width:320px;height:200px;z-index:20;";
    document.body.appendChild(recV);
    await new Promise((r) => recV.addEventListener("loadedmetadata", r, { once: true }));
    await recV.play();
  });
  const recBox = await page.locator("#testRecPlayer").boundingBox();
  await page.mouse.move(recBox.x + recBox.width / 2, recBox.y + recBox.height * 0.35);
  await page.mouse.down();
  await page.waitForFunction(() => document.getElementById("testRecPlayer")?.playbackRate === 2);
  await page.mouse.up();
  await page.waitForTimeout(180);
  const afterRecHold = await page.evaluate(() => ({
    rate: document.getElementById("testRecPlayer").playbackRate,
    paused: document.getElementById("testRecPlayer").paused,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  assert.equal(afterRecHold.rate, 1);
  assert.equal(afterRecHold.paused, false);
  assert.equal(afterRecHold.pillShown, false);

  // 5. Quick click (< 260ms) stays native (toggles play/pause without 2x), and dragging > 10px cancels hold
  await page.mouse.click(recBox.x + recBox.width / 2, recBox.y + recBox.height * 0.35);
  await page.waitForTimeout(80);
  const afterQuickClick = await page.evaluate(() => ({
    paused: document.getElementById("testRecPlayer").paused,
    rate: document.getElementById("testRecPlayer").playbackRate,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  assert.equal(afterQuickClick.paused, true, "Quick click on video must keep native toggle");
  assert.equal(afterQuickClick.rate, 1);
  assert.equal(afterQuickClick.pillShown, false);

  // Dragging away before 260ms cancels the hold timer
  await page.mouse.move(recBox.x + recBox.width / 2, recBox.y + recBox.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(recBox.x + recBox.width / 2 + 24, recBox.y + recBox.height * 0.35);
  await page.waitForTimeout(320);
  const afterDragCancel = await page.evaluate(() => ({
    paused: document.getElementById("testRecPlayer").paused,
    rate: document.getElementById("testRecPlayer").playbackRate,
    pillShown: Boolean(document.getElementById("videoHoldSpeedPill")?.classList.contains("show")),
  }));
  await page.mouse.up();
  assert.equal(afterDragCancel.paused, true);
  assert.equal(afterDragCancel.rate, 1);
  assert.equal(afterDragCancel.pillShown, false);
});

test("delivery survives a lost ZIP member and a disconnected reader, and sandboxes SVG renders", async t => {
  const { origin, api, projectsDir } = await serve(t);
  const renders = path.join(projectsDir, PROJECT, "renders");
  fs.writeFileSync(path.join(renders, "graphic.svg"), "<svg/>");
  const svg = await fetch(origin + "/media/" + PROJECT + "/renders/graphic.svg");
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(svg.headers.get("x-content-type-options"), "nosniff");

  const zip = api + "/reels/" + FERRY_REEL + "/delivery?bundle=all";
  const master = path.join(renders, FERRY_REEL + ".mp4");
  fs.truncateSync(master, 16 * 1024 * 1024);
  const response = await fetch(zip);
  assert.equal(response.status, 200);
  fs.unlinkSync(path.join(renders, "captions.srt"));
  await assert.rejects(response.arrayBuffer());
  const original = fs.createReadStream;
  let active;
  t.mock.method(fs, "createReadStream", (file, opts) => {
    const stream = original(file, opts);
    if (file === master) active = stream;
    return stream;
  });
  const aborted = await fetch(zip);
  assert.ok(active && !active.closed);
  const closed = once(active, "close", { signal: AbortSignal.timeout(3000) }).catch(err => {
    if (err.name !== "AbortError" || !active.closed) throw err;
  });
  await aborted.body.cancel();
  await closed;
  assert.ok(active.closed);
  assert.equal((await fetch(origin + "/api/health")).status, 200);
});

test("restore preserves the complete thread, standalone replies and media, rejecting orphans and collisions", async t => {
  const { send, projectsDir, project } = await serve(t);
  const parent = "ann-film-hold";
  const post = async (id, action = "restore", headers = {}) =>
    send("/annotations/" + id + (action === "restore" ? "/restore" : ""), {}, { method: action === "restore" ? "POST" : "DELETE", headers });
  const reply = (await (await send("/annotations", {
    parentId: parent, targetType: "reel", targetId: FERRY_REEL, author: "Reviewer", reelVersion: 3,
    text: "Reply", audioFile: "audio.wav", timeSec: 4,
  })).json()).annotation;
  const audioDir = path.join(projectsDir, PROJECT, "annotations-audio");
  fs.mkdirSync(audioDir, { recursive: true });
  fs.writeFileSync(path.join(audioDir, "audio.wav"), "fixture");
  const annotated = (await (await send("/annotations", {
    targetId: FERRY_REEL, frameDataUrl: "data:image/png;base64,iVBORw0KGgo=", timeSec: 1.5,
  })).json()).annotation;
  await send("/annotations/" + annotated.id, { text: "Review text" }, { method: "PATCH" });
  const guardedDelete = () => send("/annotations/" + annotated.id + "?strokeOnly", {}, { method: "DELETE" });
  assert.equal((await guardedDelete()).status, 409, "server catches late text edits");
  await send("/annotations/" + annotated.id, { text: annotated.text }, { method: "PATCH" });
  await send("/annotations", { targetId: FERRY_REEL, parentId: annotated.id, text: "Reply during undo" });
  assert.equal((await guardedDelete()).status, 409, "server catches late replies");
  const before = (await project()).annotations;
  const frame = before.find(a => a.id === parent).frameFile;
  const image = path.join(projectsDir, PROJECT, "annotations-frames", frame);
  const bytes = fs.readFileSync(image);
  assert.equal((await post(reply.id, "delete")).status, 200);
  await post(parent, "delete");
  assert.equal((await post(reply.id)).status, 409);
  assert.equal((await post(parent, "restore", { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await post(parent, "restore", { "Content-Type": "text/plain" })).status, 415);
  const restored = await (await post(parent)).json();
  assert.equal(restored.restored.length, 2);
  assert.ok(restored.state.projects[0].annotations.some(a => a.parentId === parent));
  assert.deepEqual((await (await post(reply.id)).json()).restored, [reply]);
  assert.equal((await post(parent)).status, 404);
  const sorted = list => list.sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(sorted((await project()).annotations), sorted(before));
  assert.deepEqual(fs.readFileSync(image), bytes);
  assert.equal(fs.readFileSync(path.join(audioDir, "audio.wav"), "utf8"), "fixture");
  await post(parent, "delete");
  const undo = path.join(projectsDir, PROJECT, ".annotations-undo.json");
  assert.equal(fs.statSync(undo).mode & 0o777, 0o600);
  addAnnotation(PROJECT, { id: reply.id, text: "Collision", audioFile: "audio.wav" }, projectsDir);
  assert.equal((await post(parent)).status, 409);
  for (let i = 0; i < 30; i++) {
    const ann = addAnnotation(PROJECT, { text: "Next" }, projectsDir);
    deleteAnnotation(PROJECT, ann.id, projectsDir);
  }
  assert.equal(JSON.parse(fs.readFileSync(undo)).length, 30);
  assert.ok(!fs.existsSync(image));
  assert.ok(fs.existsSync(path.join(audioDir, "audio.wav")), "live reference survives eviction");
  deleteAnnotation(PROJECT, reply.id, projectsDir);
  const entries = JSON.parse(fs.readFileSync(undo));
  entries.at(-1).deletedAt = new Date(Date.now() - 3601000).toISOString();
  fs.writeFileSync(undo, JSON.stringify(entries));
  assert.equal((await post(reply.id)).status, 404);
  assert.ok(!fs.existsSync(path.join(audioDir, "audio.wav")));
});

test("invalid annotation IDs are refused and legacy IDs stay inert in the shape overlay", async t => {
  const { send, origin } = await serve(t);
  const legacy = 'old" data-injected="yes';
  for (const value of [legacy, "<tag>", "a/b", "two words", "x".repeat(129), "", 7]) {
    for (const key of ["id", "parentId"]) {
      assert.equal((await send("/annotations", { text: "Unsafe", [key]: value })).status, 400);
    }
  }
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(origin + "/?project=" + PROJECT + "&mode=reels&reel=" + FERRY_REEL);
  await page.waitForSelector("#reelPlayer");
  const result = await page.evaluate(async id => {
    const { currentProject } = await import("/web/core/context.mjs");
    const { reelReview } = await import("/web/modules/reels/review-state.mjs");
    const { syncShapesOverlay } = await import("/web/modules/reels/review-bind.mjs");
    const video = document.querySelector("#reelPlayer");
    video.pause();
    currentProject().annotations.push({ id, timeSec: video.currentTime, frameStrokes: [{ tool: "rect", bbox: { x: 0, y: 0, w: .1, h: .2 } }] });
    reelReview.shapesFor = id;
    syncShapesOverlay();
    const overlay = document.querySelector("#reelShapesOverlay");
    return [overlay.dataset.note, overlay.hasAttribute("data-injected")];
  }, legacy);
  assert.deepEqual(result, [legacy, false]);
});
