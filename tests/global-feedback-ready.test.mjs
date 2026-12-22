import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createProject } from "../packages/core/projects.mjs";
import { addAnnotation, resolveAnnotation } from "../packages/core/annotations.mjs";
import { upsertReel } from "../packages/core/reels.mjs";
import { upsertText } from "../packages/core/texts.mjs";
import { createRecording } from "../packages/core/recordings.mjs";
import { listProjectActivity } from "../packages/core/history.mjs";
import { buildGlobalFeedbackPreview, readFeedbackTurns } from "../packages/core/feedback-turns.mjs";
import { commitGlobalFeedbackTurn } from "../packages/server/feedback-ready.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function fixture(t) {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-turns-"));
  t.after(() => fs.rmSync(projectsDir, { recursive: true, force: true }));
  const config = { portfolioPath: path.join(projectsDir, "portfolio.json"), disableUpdates: true, defaultProject: "alpha" };
  fs.writeFileSync(config.portfolioPath, JSON.stringify({ companies: [{ id: "alpha", t3ThreadId: "review" }] }));
  for (const id of ["alpha", "beta"]) createProject({ id, name: id, t3ThreadId: "default-" + id }, projectsDir);
  const note = (id, text, extra) => addAnnotation(id, { text, targetType: "project", ...extra }, projectsDir);
  const preview = () => buildGlobalFeedbackPreview(projectsDir, config);
  const commit = (input = {}) => commitGlobalFeedbackTurn(input, { projectsDir, config });
  return { config, projectsDir, note, preview, commit };
}

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return "http://127.0.0.1:" + server.address().port;
}

async function studio(t, { config, projectsDir }) {
  const origin = await listen(t, createStudioServer({ config, projectsDir,
    settingsPath: path.join(projectsDir, "settings.json") }).server);
  const post = (body, headers = {}) => fetch(origin + "/api/feedback-ready", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const get = async route => (await fetch(origin + "/api/" + route)).json();
  return { origin, post, get };
}

test("preview routes design, video, copy, general notes and shared recordings without writing", async t => {
  const { projectsDir: root, note, preview, commit } = fixture(t);
  assert.equal(preview().pendingProjects.length, 0);
  for (const targetType of ["canvas", "", null, 2, ["project"]]) {
    assert.throws(() => note("alpha", "Invalid", { targetType }), { statusCode: 400 });
  }
  const dir = path.join(root, "alpha", "bundles", "launch");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({
    sourceThreadId: "design", items: [{ id: "a", sourceThreadId: "detail" }, { id: "b" }],
  }));
  fs.writeFileSync(path.join(dir, "decisions.json"), JSON.stringify({
    decisions: { a: { comment: "Crop" }, b: { status: "approved" } },
    batchHistory: [{ status: "approved", itemIds: ["b"] }],
  }));
  note("alpha", "Tighter", { targetType: "bundle_item", targetId: "a", bundleId: "launch" });
  note("alpha", "All good", { targetType: "bundle", targetId: "launch" });
  upsertReel("alpha", { id: "cut", status: "needs_changes", sourceThreadId: "video" }, root);
  const frame = note("alpha", "Move", { targetType: "reel", targetId: "cut", timeSec: 1.5,
    frameDataUrl: "data:image/png;base64,iVBORw0KGgo=", frameStrokes: [{ tool: "line", points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] });
  note("alpha", "OK", { targetType: "reel", targetId: "cut", parentId: frame.id });
  upsertText("alpha", { id: "intro", title: "Intro", body: "Hello", decision: "approved", sourceThreadId: "copy" }, root);
  note("alpha", "Edit", { targetType: "text_doc", targetId: "intro" });
  assert.equal(note("alpha", "General").targetId, "alpha");
  createRecording("alpha", { scope: "telemetry_only", events: [
    { type: "context_change", tMs: 100, context: { projectId: "beta", mode: "design" } },
  ] }, root);
  const before = fs.readdirSync(root, { recursive: true });
  const dry = await commit({ dryRun: true });
  assert.deepEqual(fs.readdirSync(root, { recursive: true }), before);
  const [a, b] = dry.preview.pendingProjects;
  assert.deepEqual(a.counts, { design: 2, reels: 1, texts: 1, notes: 6, recordings: 1, total: 11 });
  assert.equal(a.routes.length, 5);
  const items = thread => a.routes.find(r => r.sourceThreadId === thread).items;
  assert.equal(items("design")[0].batch.status, "approved");
  assert.deepEqual(items("detail").map(i => i.targetId), ["a", "a"]);
  assert.equal(items("copy").length, 2);
  assert.equal(items("review").length, 2);
  const timed = items("video").find(i => i.id === frame.id);
  assert.equal(timed.frameStrokes[0].points.length, 2);
  assert.ok(fs.existsSync(timed.frameImagePath));
  assert.match(timed.urls.local, /reel=cut.*t=1.5/);
  assert.ok(items("video").some(i => i.parentId === frame.id));
  assert.equal(b.routes[0].sourceThreadId, "default-beta");
  assert.equal(b.counts.recordings, 1);
  const result = await commit({ projectIds: ["alpha"], note: "  Please review  " });
  assert.equal(result.results[0].note, "Please review");
  assert.match(result.messageText, /Please review/);
  assert.deepEqual(preview().pendingProjects.map(p => p.projectId), ["beta"]);
  assert.equal(listProjectActivity("alpha", {}, root)[0].kind, "feedback_ready");
  assert.equal(fs.statSync(path.join(root, "alpha", ".feedback-turns.json")).mode & 0o777, 0o600);
});

test("resolution-only changes advance once and history retains 50 turns", async t => {
  const { projectsDir, config, note, commit, preview } = fixture(t);
  const first = note("alpha", "First", {
    frameStrokes: Array.from({ length: 16 }, () => ({ tool: "pen", points: Array(96).fill({ x: .25, y: .5 }) })),
  });
  const { batchId } = await commit();
  assert.match(batchId, /^batch-/);
  assert.equal((await commit()).committed, false);
  resolveAnnotation("alpha", first.id, {}, projectsDir);
  assert.equal(preview().pendingProjects[0].counts.total, 0);
  assert.equal((await commit()).committed, true);
  for (let i = 0; i < 49; i++) {
    note("alpha", "Update " + i, { id: first.id });
    assert.ok((await commit()).committed);
  }
  const history = readFeedbackTurns("alpha", projectsDir);
  assert.equal(history.turns.length, 50);
  const file = fs.readFileSync(path.join(projectsDir, "alpha", ".feedback-turns.json"));
  assert.ok(file.length < 200000);
  assert.ok(!file.includes("frameStrokes"));
  t.diagnostic("50 turns: " + file.length + " bytes");
  const { server, buildFullState } = createStudioServer({ config, projectsDir, settingsPath: path.join(projectsDir, "settings.json") });
  t.after(() => server.close());
  buildFullState();
  const samples = Array.from({ length: 11 }, () => {
    const start = performance.now();
    buildFullState();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  t.diagnostic("buildFullState median: " + samples[5].toFixed(2) + " ms");
  assert.notEqual(history.turns[0].batchId, batchId);
  assert.equal(preview().pendingProjects.length, 0);
});

test("HTTP guards, configured-only webhook fan-out, redirect refusal and partial retry", async t => {
  const f = fixture(t);
  const received = [];
  let fail = true;
  const target = await listen(t, http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const payload = JSON.parse(data || "{}");
    received.push({ url: req.url, authorized: req.headers.authorization === "Bearer synthetic", payload });
    if (fail && payload.sourceThreadId === "video") res.writeHead(307, { Location: "/other" });
    else res.writeHead(204);
    res.end();
  }));
  Object.assign(f.config, { agentCallbackUrl: target + "/hook", agentCallbackToken: "synthetic" });
  f.note("alpha", "First");
  f.note("beta", "General");
  upsertReel("beta", { id: "cut", sourceThreadId: "video", status: "approved_draft", callbackUrl: target + "/other" }, f.projectsDir);
  const { get, post } = await studio(t, f);
  assert.equal((await post({}, { Origin: "https://invalid.example" })).status, 403);
  assert.equal((await post({}, { "Content-Type": "text/plain" })).status, 415);
  for (const body of [null, [], { projectIds: ["missing"] }, { projectIds: "alpha" }, { note: 1 }, { note: "x".repeat(2001) },
    { dryRun: "yes" }, { callbackUrl: target + "/other" }]) assert.equal((await post(body)).status, 400);
  assert.equal((await get("feedback-ready/preview")).preview.pendingRoutes, 3);
  assert.equal((await (await post({ dryRun: true })).json()).state.feedbackReady.pendingProjects, 2);
  assert.equal(received.length, 0);
  const result = await (await post({ note: "Go" })).json();
  assert.equal(result.committed, true);
  assert.equal(result.ok, false);
  assert.deepEqual(result.results.map(r => r.delivered), [true, false]);
  assert.match(result.results[1].error, /307/);
  assert.equal(received.length, 3);
  for (const { url, authorized, payload } of received) {
    assert.equal(url, "/hook");
    assert.ok(authorized);
    assert.equal(payload.event, "studio.feedback_ready");
    assert.equal(payload.batchId, result.batchId);
    assert.equal(payload.items.length, 1);
    assert.equal(payload.note, "Go");
    assert.equal(payload.items[0].kind, payload.sourceThreadId === "video" ? "reels" : "notes");
  }
  assert.equal(result.state.feedbackReady.pendingProjects, 1);
  assert.equal(result.state.projects[1].lastFeedbackTurn, null);
  assert.equal(readFeedbackTurns("beta", f.projectsDir).lastCommittedRevision, 0);
  fail = false;
  const retry = await (await post({})).json();
  assert.equal(retry.state.feedbackReady.pendingProjects, 0);
  assert.equal(received.length, 4);
  assert.equal(retry.results[0].projectId, "beta");
  assert.equal(received[3].payload.sourceThreadId, "video");
  assert.equal(received[3].payload.turnId, result.results[1].turnId);
  assert.equal(received[3].payload.note, "Go");
  const turns = readFeedbackTurns("beta", f.projectsDir).turns;
  assert.equal(turns.length, 1);
  assert.ok(turns[0].routes.every(route => route.deliveredAt && route.status === "delivered"));
  assert.equal(retry.state.projects[1].reels[0].feedbackReadyRound, 1);
  assert.equal((await (await post({})).json()).batchId, null);
  f.note("alpha", "Next");
  for (const url of ["file:///tmp/invalid", target.replace("http://", "http://user@")]) {
    f.config.agentCallbackUrl = url;
    assert.equal((await f.commit()).committed, false);
  }
  assert.equal(received.length, 4);
});

test("CLI watchers see no pending arrays before a turn, then stable IDs and historical routes", t => {
  const f = fixture(t);
  f.note("alpha", "Ready");
  function run(...args) {
    return spawnSync(process.execPath, ["bin/studio.mjs", ...args, "--project", "alpha", "--json"], {
      env: { ...process.env, STUDIO_DATA_DIR: f.projectsDir, STUDIO_LOCAL_CONFIG_PATH: path.join(f.projectsDir, "settings.json"),
        STUDIO_AGENT_CALLBACK_URL: "", STUDIO_AGENT_CALLBACK_COMMAND: "" }, encoding: "utf8",
    });
  }
  const cli = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const before = cli("feedback", "--ready");
  assert.equal(before.ready, false);
  assert.deepEqual(before.openAnnotations, []);
  assert.equal(cli("feedback-ready", "--dry-run").preview.pendingProjects.length, 1);
  const first = cli("feedback-ready", "--note", "Check").results[0];
  const after = cli("feedback", "--ready");
  assert.equal(after.ready, true);
  assert.equal(after.turnId, first.turnId);
  assert.equal(after.readyRevision, after.feedbackRevision);
  assert.equal(after.feedbackTurn.hasUncommittedChanges, false);
  assert.equal(after.openAnnotations.length, 1);
  f.note("alpha", "Later");
  assert.equal(cli("feedback", "--ready").turnId, first.turnId);
  assert.ok(cli("feedback").feedbackTurn.hasUncommittedChanges);
  assert.notEqual(cli("feedback-ready").results[0].turnId, first.turnId);
  assert.equal(cli("feedback", "--turn", first.turnId).turn.note, "Check");
  assert.equal(run("feedback", "--turn", "missing").status, 1);
});

test("Chromium reviews two projects and closes one global turn with keyboard access when clean", async t => {
  const f = fixture(t);
  for (const id of ["alpha", "beta"]) upsertText(id, { id: "intro", title: "Intro", body: "Hello" }, f.projectsDir);
  const { origin, get } = await studio(t, f);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  for (const id of ["alpha", "beta"]) {
    await page.goto(origin + "/?mode=texts&text=text:intro&project=" + id);
    await page.waitForSelector("#btnTextApprove");
    if (id === "alpha") assert.ok(await page.isHidden("#btnGlobalFeedbackReady"));
    const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/texts/intro"));
    await page.click("#btnTextApprove");
    assert.ok((await saved).ok());
  }
  await page.waitForFunction(() => document.querySelector("#btnGlobalFeedbackReady b")?.textContent === "2");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.isHidden("#btnGlobalFeedbackReady span"));
  await page.click("#btnGlobalFeedbackReady");
  await page.waitForSelector("#frCommit");
  assert.equal(await page.locator(".fr-card").count(), 2);
  const check = page.locator(".fr-card input").first();
  await check.uncheck();
  assert.match(await page.innerText("#frCommit"), /1 project/);
  await check.check();
  await page.fill("#frNote", "Ship these");
  await page.click("#feedbackReadyModal [data-all]");
  await page.waitForFunction(() => document.querySelector(".fr-status")?.textContent === "Copied");
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /Ship these/);
  await page.click("#frCommit");
  await page.waitForFunction(() => document.querySelectorAll(".fr-saved").length === 2);
  await page.keyboard.press("Escape");
  assert.ok(await page.isHidden("#btnGlobalFeedbackReady"));
  assert.equal((await get("state")).feedbackReady.pendingItems, 0);
  const turns = ["alpha", "beta"].map(id => readFeedbackTurns(id, f.projectsDir).turns[0]);
  assert.equal(turns[0].batchId, turns[1].batchId);
  assert.notEqual(turns[0].turnId, turns[1].turnId);
  await page.keyboard.press("Control+k");
  await page.fill("#cmdInput", "Feedback Ready");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".fr-empty");
  assert.match(await page.innerText(".fr-empty"), /Last turn/);
  assert.deepEqual(errors, []);
});

test("overlapping turns share a file lock and edits during delivery remain pending after SSE", async t => {
  const f = fixture(t);
  f.note("alpha", "Original");
  let started, release;
  const receiving = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  let deliveries = 0;
  f.config.agentCallbackUrl = await listen(t, http.createServer(async (req, res) => {
    deliveries++;
    req.resume();
    started();
    await paused;
    res.end();
  }));
  const { origin, post } = await studio(t, f);
  const events = await fetch(origin + "/api/events", { signal: AbortSignal.timeout(8000) });
  const reader = events.body.getReader();
  t.after(() => reader.cancel());
  const first = post({});
  await receiving;
  try {
    const second = await (await post({})).json();
    assert.equal(second.committed, false);
    assert.equal(deliveries, 1);
    f.note("alpha", "During delivery");
  } finally {
    release();
  }
  const { state, results } = await (await first).json();
  assert.equal(results[0].counts.notes, 1);
  assert.equal(state.feedbackReady.pendingProjects, 1);
  assert.ok(state.projects[0].feedbackRevision > state.projects[0].lastFeedbackTurn.feedbackRevision);
  let frames = "";
  while (!frames.includes("event: feedback_ready\n")) {
    const { done, value } = await reader.read();
    assert.ok(!done);
    frames += Buffer.from(value).toString();
  }
  assert.ok(frames.includes("event: snapshot\ndata: " + JSON.stringify(state)));
});

test("Chromium retries only the failed project in Portuguese and copies a single route", async t => {
  const f = fixture(t);
  const sent = [];
  f.config.agentCallbackUrl = await listen(t, http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { projectId } = JSON.parse(data);
    sent.push(projectId);
    res.writeHead(sent.length === 2 ? 503 : 204);
    res.end();
  }));
  for (const id of ["alpha", "beta"]) f.note(id, "General");
  const { origin } = await studio(t, f);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.goto(origin + "/?lang=pt-BR&mode=guide");
  await page.waitForSelector("#btnGlobalFeedbackReady");
  for (const width of [641, 768, 820]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.locator(".hdr .right").evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  }
  await page.click("#btnGlobalFeedbackReady");
  assert.equal(await page.innerText("#frCommit"), "Enviar para 2 agentes");
  await page.click("#frCommit");
  await page.waitForSelector(".fr-retry");
  assert.equal(await page.innerText(".fr-saved"), "Enviado");
  await page.click(".fr-retry");
  await page.waitForFunction(() => document.querySelectorAll(".fr-saved").length === 2);
  assert.deepEqual(sent, ["alpha", "beta", "beta"]);
  await page.locator(".fr-route [data-route]").last().click();
  await page.waitForFunction(() => Boolean(document.querySelector(".fr-status")?.textContent));
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /feedback --project beta --ready/);
  assert.doesNotMatch(copied, /alpha/);
});

test("a webhook can immediately read its own turn via feedback --ready", async t => {
  const f = fixture(t);
  f.note("alpha", "Now");
  let observed;
  f.config.agentCallbackUrl = await listen(t, http.createServer((req, res) => {
    req.resume();
    observed = spawnSync(process.execPath, ["bin/studio.mjs", "feedback", "--project", "alpha", "--ready", "--json"], {
      env: { ...process.env, STUDIO_DATA_DIR: f.projectsDir, STUDIO_LOCAL_CONFIG_PATH: path.join(f.projectsDir, "settings.json") },
      encoding: "utf8",
    });
    res.end();
  }));
  const result = await f.commit();
  assert.equal(observed.status, 0, observed.stderr);
  const ready = JSON.parse(observed.stdout);
  assert.deepEqual([ready.ready, ready.turnId], [true, result.results[0].turnId]);
  assert.equal(ready.feedbackTurn.routes[0].status, "pending");
});

test("corrupt turn history leaves state available and agent-only unread items stay quiet", async t => {
  const f = fixture(t);
  const dir = path.join(f.projectsDir, "alpha", "bundles", "new");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({ items: [{ id: "first" }] }));
  fs.writeFileSync(path.join(dir, "_rounds.json"), JSON.stringify({ items: { first: { agentUpdatedAt: new Date().toISOString() } } }));
  fs.writeFileSync(path.join(f.projectsDir, "alpha", ".feedback-turns.json"), '{"turns":[');
  const { origin } = await studio(t, f);
  const res = await fetch(origin + "/api/state");
  assert.equal(res.status, 200);
  const state = await res.json();
  assert.equal(state.projects[0].bundles[0].items[0].unread, true);
  assert.ok(state.projects[0].feedbackRevision > 0);
  assert.equal(state.feedbackReady.pendingProjects, 0);
  assert.equal((await f.commit()).committed, false);
  f.note("alpha", "Real feedback");
  assert.equal((await f.commit()).committed, true);
});

test("agentCallbackCommand delivers JSON via stdin, supports partial retry, timeout, EPIPE and blocks shell injection", async t => {
  const f = fixture(t);
  const logFile = path.join(f.projectsDir, "deliveries.jsonl");
  const flagFile = path.join(f.projectsDir, "fail-once.flag");
  const pwnFile = path.join(f.projectsDir, "should-not-exist");
  const bridgeScript = path.join(f.projectsDir, "bridge script.mjs");
  fs.writeFileSync(flagFile, "1");
  fs.writeFileSync(bridgeScript, `
import fs from "node:fs";
const [logPath, flagPath, label] = process.argv.slice(2);
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
fs.appendFileSync(logPath, JSON.stringify({ label, payload }) + "\\n");
if (payload.sourceThreadId === "video" && fs.existsSync(flagPath)) {
  fs.unlinkSync(flagPath);
  process.stderr.write("No active thread for video\\n");
  process.exit(1);
}
`);
  const quote = s => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  Object.assign(f.config, {
    agentCallbackCommand: `${quote(process.execPath)} ${quote(bridgeScript)} ${quote(logFile)} ${quote(flagFile)} "arg with spaces"`,
    agentCallbackTimeoutMs: 5000,
  });
  f.note("alpha", `Check ; touch ${pwnFile} $(echo pwn)`);
  f.note("beta", "General");
  upsertReel("beta", { id: "cut", sourceThreadId: "video", status: "approved_draft" }, f.projectsDir);
  const { origin, get, post } = await studio(t, f);

  const state = await get("state");
  assert.equal(state.agentCallbackConfigured, true);
  assert.equal(state.feedbackReady.webhookConfigured, true);
  const prev = await get("feedback-ready/preview");
  assert.equal(prev.preview.webhookConfigured, true);
  assert.equal(prev.preview.callbackTransport, "command");

  // Browser settings route must never allow setting agentCallbackCommand.
  const badSet = await fetch(origin + "/api/system/settings", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ agentCallbackCommand: "echo pwn" }),
  });
  assert.equal(badSet.status, 400);

  // First commit: alpha succeeds, beta fails on video route; beta default route succeeds once.
  const first = await (await post({ note: `Note ; touch ${pwnFile}` })).json();
  assert.equal(first.transport, "command");
  assert.equal(first.committed, true);
  assert.equal(first.ok, false);
  assert.deepEqual(first.results.map(r => r.delivered), [true, false]);
  assert.match(first.results[1].error, /No active thread for video/);
  assert.equal(fs.existsSync(pwnFile), false);

  // Retry delivers ONLY the failed video route (not alpha or beta's already-delivered default route).
  const retry = await (await post({})).json();
  assert.equal(retry.ok, true);
  assert.equal(retry.state.feedbackReady.pendingProjects, 0);
  const calls = fs.readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.label === "arg with spaces"));
  assert.equal(calls[3].payload.sourceThreadId, "video");
  assert.equal(calls[3].payload.turnId, first.results[1].turnId);

  // Single-item notify-agent uses agentCallbackCommand, falls back to project t3ThreadId, and blocks untrusted callbackUrl.
  const badNotify = await fetch(origin + "/api/projects/beta/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "reels", targetId: "cut", callbackUrl: "https://untrusted.example/hook" }),
  });
  assert.equal(badNotify.status, 400);
  upsertReel("beta", { id: "plain", status: "approved_draft" }, f.projectsDir);
  const okNotify = await (await fetch(origin + "/api/projects/beta/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "reels", targetId: "plain" }),
  })).json();
  assert.equal(okNotify.ok, true);
  assert.equal(okNotify.transport, "command");
  assert.equal(okNotify.delivered, true);
  assert.equal(okNotify.payload.sourceThreadId, "default-beta");

  // Early-exit EPIPE resilience (child exits immediately without reading stdin).
  const earlyExit = path.join(f.projectsDir, "early.mjs");
  fs.writeFileSync(earlyExit, "process.exit(0);\n");
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(earlyExit)}`;
  f.note("alpha", "Big payload " + "x".repeat(4000));
  assert.equal((await f.commit({ projectIds: ["alpha"] })).ok, true);

  // A command that completes cleanly (exit 0) during the SIGTERM->SIGKILL grace window counts as delivered (zero retry dupes).
  const graceCountFile = path.join(f.projectsDir, "grace-count.txt");
  const graceScript = path.join(f.projectsDir, "grace-ok.mjs");
  fs.writeFileSync(graceScript, `
import fs from "node:fs";
process.on("SIGTERM", () => {
  setTimeout(() => { fs.appendFileSync(${JSON.stringify(graceCountFile)}, "ok\\n"); process.exit(0); }, 120);
});
setTimeout(() => {}, 30000);
`);
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(graceScript)}`;
  f.config.agentCallbackTimeoutMs = 100;
  f.note("alpha", "Grace completion check");
  const graceRes = await f.commit({ projectIds: ["alpha"] });
  assert.equal(graceRes.ok, true);
  assert.equal(graceRes.committed, true);
  assert.equal(fs.readFileSync(graceCountFile, "utf8").trim().split("\n").length, 1);
  // Retrying right after is a no-op because the turn committed.
  assert.equal((await f.commit({ projectIds: ["alpha"] })).committed, false);

  // Timeout kills stalled command AND its SIGTERM-ignoring grandchild process group BEFORE rejecting.
  const grandchildFlag = path.join(f.projectsDir, "grandchild-ran");
  const parentScript = path.join(f.projectsDir, "parent-hang.mjs");
  const childScript = path.join(f.projectsDir, "grandchild.mjs");
  fs.writeFileSync(childScript, `
import fs from "node:fs";
process.on("SIGTERM", () => {});
setTimeout(() => fs.writeFileSync(${JSON.stringify(grandchildFlag)}, "leaked"), 800);
`);
  fs.writeFileSync(parentScript, `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit" });
setTimeout(() => {}, 30000);
`);
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(parentScript)}`;
  f.config.agentCallbackTimeoutMs = 150;
  f.note("alpha", "Timeout check");
  const timedOut = await f.commit({ projectIds: ["alpha"] });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.results[0].error, /timed out/i);
  await new Promise(r => setTimeout(r, 950));
  assert.equal(fs.existsSync(grandchildFlag), false);

  // Retry preserves original batchId AND rebuilds messageText with original note (not retry note).
  const retryLog = path.join(f.projectsDir, "retry-note.jsonl");
  const retryScript = path.join(f.projectsDir, "retry-capture.mjs");
  fs.writeFileSync(retryScript, `
import fs from "node:fs";
let raw = "";
for await (const c of process.stdin) raw += c;
fs.appendFileSync(${JSON.stringify(retryLog)}, raw.trim() + "\\n");
`);
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(retryScript)}`;
  f.config.agentCallbackTimeoutMs = 5000;
  const retriedNote = await f.commit({ projectIds: ["alpha"], note: "NEW_RETRY_NOTE_SHOULD_NOT_LEAK" });
  assert.equal(retriedNote.ok, true);
  assert.equal(retriedNote.batchId, timedOut.batchId);
  const retryPayload = JSON.parse(fs.readFileSync(retryLog, "utf8").trim());
  assert.equal(retryPayload.batchId, timedOut.batchId);
  assert.equal(retryPayload.note, "");
  assert.doesNotMatch(retryPayload.messageText, /NEW_RETRY_NOTE_SHOULD_NOT_LEAK/);

  // Notify Agent and Feedback Ready resolve identical threads: item > bundle > portfolio.json (non-empty) > project.json.
  upsertReel("alpha", { id: "port-reel", status: "approved_draft" }, f.projectsDir);
  const alphaNotify = await (await fetch(origin + "/api/projects/alpha/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "reels", targetId: "port-reel" }),
  })).json();
  assert.equal(alphaNotify.ok, true);
  assert.equal(alphaNotify.payload.sourceThreadId, "review");

  // Design bundle_item sourceThreadId wins over bundle sourceThreadId; whitespace-only item sourceThreadId falls back to bundle identically.
  const bundleDir = path.join(f.projectsDir, "beta", "bundles", "b-threads");
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, "review-bundle.json"), JSON.stringify({
    sourceThreadId: "bundle-thread", items: [
      { id: "item-1", sourceThreadId: "detail-thread" },
      { id: "item-2", sourceThreadId: "   " },
    ],
  }));
  fs.writeFileSync(path.join(bundleDir, "decisions.json"), JSON.stringify({
    decisions: { "item-2": { status: "approved" } },
  }));
  const itemNotify = await (await fetch(origin + "/api/projects/beta/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "design", reviewId: "b-threads", targetId: "item-1" }),
  })).json();
  assert.equal(itemNotify.ok, true);
  assert.equal(itemNotify.payload.sourceThreadId, "detail-thread");
  const wsItemNotify = await (await fetch(origin + "/api/projects/beta/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "design", reviewId: "b-threads", targetId: "item-2" }),
  })).json();
  assert.equal(wsItemNotify.payload.sourceThreadId, "bundle-thread");
  const betaPreview = f.preview().pendingProjects.find(p => p.projectId === "beta");
  assert.ok(betaPreview.routes.some(r => r.sourceThreadId === "bundle-thread" && r.items.some(i => i.targetId === "item-2")));

  // Whitespace-only portfolio override is ignored identically by Feedback Ready and Notify Agent.
  fs.writeFileSync(f.config.portfolioPath, JSON.stringify({ companies: [{ id: "alpha", t3ThreadId: "   " }] }));
  const wsNotify = await (await fetch(origin + "/api/projects/alpha/notify-agent", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "reels", targetId: "port-reel" }),
  })).json();
  assert.equal(wsNotify.payload.sourceThreadId, "default-alpha");
  assert.equal(f.preview().pendingProjects.find(p => p.projectId === "alpha")?.routes[0].sourceThreadId, "default-alpha");

  // Retrying two projects from two distinct failed batches does not return a phantom 3rd batchId.
  const alwaysFail = path.join(f.projectsDir, "always-fail.mjs");
  fs.writeFileSync(alwaysFail, "process.exit(1);\n");
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(alwaysFail)}`;
  f.note("alpha", "Fail A");
  const failA = await f.commit({ projectIds: ["alpha"] });
  f.note("beta", "Fail B");
  const failB = await f.commit({ projectIds: ["beta"] });
  assert.notEqual(failA.batchId, failB.batchId);
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(retryScript)}`;
  const multiRetry = await f.commit();
  assert.equal(multiRetry.ok, true);
  assert.equal(multiRetry.batchId, null);
  assert.deepEqual(multiRetry.results.map(r => r.batchId).sort(), [failA.batchId, failB.batchId].sort());

  // Unclosed quote fails cleanly without crashing.
  f.config.agentCallbackCommand = '"unclosed';
  f.note("alpha", "Invalid cmd");
  const badCmd = await f.commit({ projectIds: ["alpha"] });
  assert.equal(badCmd.ok, false);
  assert.match(badCmd.results[0].error, /unclosed quote/i);
  assert.equal((await fetch(origin + "/api/health")).status, 200);
});

test("CLI init-project --thread and set-thread manage project default thread safely", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-thread-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, STUDIO_DATA_DIR: root, STUDIO_LOCAL_CONFIG_PATH: path.join(root, "settings.json") };
  const run = (...args) => spawnSync(process.execPath, ["bin/studio.mjs", ...args], { env, encoding: "utf8" });

  const init = run("init-project", "--id", "demo", "--name", "Demo", "--thread", "thread-root-1", "--thread-url", "https://example.test/t/1");
  assert.equal(init.status, 0, init.stderr);
  assert.equal(JSON.parse(init.stdout).t3ThreadId, "thread-root-1");
  const manifest = () => JSON.parse(fs.readFileSync(path.join(root, "demo", "project.json"), "utf8"));
  assert.equal(manifest().t3ThreadId, "thread-root-1");
  assert.equal(manifest().t3ThreadUrl, "https://example.test/t/1");

  // Switching thread ID without --thread-url drops stale t3ThreadUrl.
  const updated = run("set-thread", "--project", "demo", "--thread", "thread-root-2", "--json");
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).t3ThreadId, "thread-root-2");
  assert.equal(manifest().t3ThreadId, "thread-root-2");
  assert.equal("t3ThreadUrl" in manifest(), false);

  // Reject conflicting flags, empty/whitespace thread without --clear, invalid leading-dash IDs, and non-http URLs.
  assert.notEqual(run("set-thread", "--project", "demo", "--clear", "--thread", "x").status, 0);
  assert.notEqual(run("set-thread", "--project", "demo", "--thread", "   ").status, 0);
  assert.notEqual(run("set-thread", "--project", "demo", "--thread", "--flag-injection").status, 0);
  assert.notEqual(run("set-thread", "--project", "demo", "--thread", "has space").status, 0);
  assert.notEqual(run("set-thread", "--project", "demo", "--thread-url", "javascript:alert(1)").status, 0);
  assert.equal(manifest().t3ThreadId, "thread-root-2");

  const cleared = run("set-thread", "--project", "demo", "--clear", "--json");
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).t3ThreadId, null);
  assert.equal("t3ThreadId" in manifest(), false);
  assert.equal("t3ThreadUrl" in manifest(), false);
});

test("Chromium surfaces command delivery errors next to the retry button", async t => {
  const f = fixture(t);
  const failScript = path.join(f.projectsDir, "fail.mjs");
  fs.writeFileSync(failScript, 'process.stderr.write("No target thread configured\\n"); process.exit(1);\n');
  const quote = s => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  f.config.agentCallbackCommand = `${quote(process.execPath)} ${quote(failScript)}`;
  f.note("alpha", "Check error display");
  const { origin } = await studio(t, f);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(origin + "/?lang=en&mode=guide");
  await page.waitForSelector("#btnGlobalFeedbackReady");
  await page.click("#btnGlobalFeedbackReady");
  assert.equal(await page.innerText("#frCommit"), "Send to 1 agent");
  await page.click("#frCommit");
  await page.waitForSelector(".fr-error");
  assert.match(await page.innerText(".fr-error"), /No target thread configured/);
});
