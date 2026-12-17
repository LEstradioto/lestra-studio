import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { addAnnotation } from "../packages/core/annotations.mjs";
import { createProject } from "../packages/core/projects.mjs";
import { createRecording } from "../packages/core/recordings.mjs";
import { upsertText } from "../packages/core/texts.mjs";
import { upsertReel } from "../packages/core/reels.mjs";
import { acmeServer } from "./acme-server.mjs";

const project = "acme-demo";
const reelId = "reel-launch-hook";
const textId = "landing-hero-copy";

async function review(t, provider) {
  const { origin, projectsDir } = await acmeServer(t, provider);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  const api = origin + "/api/projects/" + project;
  const read = async () => (await (await fetch(origin + "/api/state")).json()).projects[0];
  const open = async (mode, id) => {
    const key = mode === "texts" ? "text" : "reel";
    await page.goto(`${origin}/?project=${project}&mode=${mode}&${key}=${encodeURIComponent(id)}`);
    await page.waitForSelector(mode === "texts" ? "#btnTextApprove" : "#reelPlayer");
  };
  async function action(method, path, trigger, status = 200) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === method && r.url() === api + path),
      trigger(),
    ]);
    const request = response.request();
    assert.equal(request.headers()["content-type"], "application/json");
    const result = await response.json();
    assert.equal(response.status(), status, result.error);
    t.diagnostic(`${method} ${path} ${status}`);
    return { result, body: request.postDataJSON() };
  }
  return { origin, page, api, read, open, action, projectsDir };
}

for (const mode of ["reels", "texts"]) {
  test(`Chromium: ${mode} Undo stays bound to the displayed revision even after SSE advances it`, async t => {
    const { page, api, open, action, read } = await review(t);
    const reel = mode === "reels";
    const id = reel ? reelId : textId;
    const field = reel ? "status" : "decision";
    const original = (await read())[mode].find(item => item.id === id);
    await open(mode, id);
    async function decide(key, expected, status = 200) {
      const { result, body } = await action("PATCH", `/${mode}/${id}`, () => page.keyboard.press(key), status);
      assert.equal(body.expectedRound, 1);
      assert.equal(body.expectedHash, original.contentHash);
      assert.equal(body[field], expected);
      if (status === 409) assert.equal(result.code, "STALE_CONTENT");
      else assert.equal(result[reel ? "reel" : "text"][field], expected);
    }
    await decide("a", reel ? "approved_draft" : "approved");
    if (reel) await decide("Shift+a", "ready_for_final");
    await decide(reel ? "u" : "a", reel ? "draft" : "pending");
    const replacement = { id, title: original.title, [reel ? "script" : "body"]: "Entirely new revision." };
    const response = await fetch(api + "/" + mode, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(replacement),
    });
    assert.equal(response.status, 201);
    await page.locator(".round-callout-title").filter({ hasText: /r2/i }).first().waitFor({ state: "attached" });
    await decide("Control+z", reel ? "ready_for_final" : "approved", 409);
    await page.locator("#toast.show").filter({ hasText: "Review the latest version" }).waitFor();
    const current = (await read())[mode].find(item => item.id === id);
    assert.equal(current.round, 2);
    assert.equal(current[field], reel ? "draft" : "pending");
    assert.equal(current.approvedHash ?? current.decisionHash ?? null, null);
    // A failed undo must not reveal or execute the previous stack entry.
    if (reel) await page.locator("#btnUndoReel:enabled").waitFor({ state: "attached" });
    await decide("Control+z", reel ? "ready_for_final" : "approved", 409);
  });
}

test("Chromium: Undo a frame note and delete a note, a recording and a document", async t => {
  const { page, read, open, action, projectsDir } = await review(t);
  const target = { targetType: "reel", targetId: reelId };
  const note = addAnnotation(project, { ...target, text: "Cut this scene" }, projectsDir);
  const rec = createRecording(project, { ...target, mode: "reels", scope: "telemetry_only" }, projectsDir);
  await open("reels", reelId);
  await page.waitForFunction(() => document.querySelector("#reelPlayer")?.readyState >= 2);
  await page.click("#btnReelInfo");
  await page.click("#btnReelAnnotateFrame");
  await page.fill("#faCaptionInput", "Check this frame");
  await page.click("#btnFaSave");
  await page.waitForSelector(".ann-frame-thumb");
  const frame = (await read()).annotations.find(a => a.frameFile);
  assert.ok(frame);
  for (const [collection, id, trigger] of [
    ["annotations", frame.id, () => page.keyboard.press("Control+z")],
    ["annotations", note.id, () => page.click(`[data-del-ann="${note.id}"]`)],
    ["recordings", rec.id, () => page.click(`[data-rec-del="${rec.id}"]`)],
    ["texts", textId, async () => {
      await open("texts", textId);
      await page.locator("#btnDelText").evaluate(button => button.click());
    }],
  ]) {
    await action("DELETE", `/${collection}/${id}`, trigger);
    assert.equal((await read())[collection].some(item => item.id === id), false);
  }
});

test("Chromium: Copy notifies and decides on the source reel, and shows expired approvals", async t => {
  const { page, open, action, projectsDir } = await review(t);
  const reel = upsertReel(project, { id: reelId, sourceThreadId: "local-fixture" }, projectsDir);
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } }));
  await open("texts", "reel:" + reelId);
  const { result } = await action("POST", "/notify-agent", () => page.click("[data-notify-agent]"));
  assert.equal(result.payload.mode, "reels");
  assert.equal(result.payload.targetId, reelId);
  const { body } = await action("PATCH", "/reels/" + reelId, () => page.click("#btnTextApprove"));
  assert.equal(body.expectedHash, reel.contentHash);
  assert.equal(body.expectedRound, reel.round);
  upsertReel(project, { id: reelId, script: "Another script" }, projectsDir);
  await page.waitForSelector("#textUnreadPill.is-stale");
  assert.match(await page.getAttribute("#textUnreadPill", "title"), /expired/);
  await open("reels", reelId);
  await page.waitForSelector(".unread-hud-pill.is-stale");
});

test("Chromium: English Reframe supplies localized defaults and preserves custom labels", async t => {
  const { page, open } = await review(t, async () => ({
    mode: "variants", variants: ["Start here.", "Take the first step.", { text: "Follow along.", label: "Short" }],
  }));
  await open("texts", textId);
  await page.locator("#textDocBody .doc-sent").first().click();
  await page.click("#vaStartReframe");
  await page.waitForSelector(".rf-lbl");
  assert.deepEqual(await page.locator(".rf-lbl").allTextContents(), ["Option 1", "Option 2", "Short"]);
  assert.doesNotMatch(await page.locator(".rf-tabs").innerText(), /Opção/);
});

test("Chromium: a focused note autosave cannot substitute a new script for the one on screen", async t => {
  const { page, read, open, action, projectsDir } = await review(t);
  await open("reels", reelId);
  const original = (await read()).reels.find(r => r.id === reelId);
  await page.click("#btnReelInfo");
  await page.fill("#reelNoteInput", "Check the title");
  upsertReel(project, { id: reelId, script: "New script while typing" }, projectsDir);
  await page.waitForSelector("#reelSaveState.saved");
  const { body } = await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'), 409);
  assert.equal(body.expectedHash, original.contentHash);
  assert.equal(body.expectedRound, original.round);
  assert.equal((await read()).reels.find(r => r.id === reelId).status, "draft");
});

test("Chromium: empty live notes flush through JSON DELETE on pagehide in both modes", async t => {
  const { page, open, read, action } = await review(t);
  for (const reel of [true, false]) {
    await open(reel ? "reels" : "texts", reel ? reelId : textId);
    if (reel) await page.click("#btnReelInfo");
    else {
      await page.locator("#textDocBody .doc-sent").first().click();
      await page.click("#vaModeText");
    }
    const input = page.locator(reel ? "#reelNoteInput" : "#vaTextNote");
    const { result } = await action("POST", "/annotations", () => input.fill("Temporary note"), 201);
    await page.waitForSelector(reel ? "#reelSaveState.saved" : "#vaNoteSaveState.saved");
    const id = result.annotation.id;
    await action("DELETE", "/annotations/" + id, () => input.evaluate(el => {
      el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      window.dispatchEvent(new Event("pagehide"));
    }));
    assert.equal((await read()).annotations.some(a => a.id === id), false);
  }
});

test("Chromium: failed text Undo can be retried, and a later import shows the expired decision", async t => {
  const { page, action, open, read, projectsDir } = await review(t);
  const path = "/texts/" + textId;
  await open("texts", textId);
  await action("PATCH", path, () => page.click("#btnTextApprove"));
  await page.waitForSelector('#btnTextApprove[aria-pressed="true"]');
  await page.route("**" + path, route => route.fulfill({
    status: 503, json: { error: "Temporary failure" },
  }), { times: 1 });
  await action("PATCH", path, () => page.keyboard.press("Control+z"), 503);
  await page.locator("#toast.show").filter({ hasText: "Temporary failure" }).waitFor();
  const { result } = await action("PATCH", path, () => page.keyboard.press("Control+z"));
  assert.equal(result.text.decision, "pending");
  await page.waitForSelector('#btnTextApprove[aria-pressed="false"]');
  await action("PATCH", path, () => page.click("#btnTextApprove"));
  const doc = (await read()).texts.find(item => item.id === textId);
  upsertText(project, { id: textId, title: doc.title, body: "Updated landing page" }, projectsDir);
  await page.waitForSelector("#textUnreadPill.is-stale");
  assert.match(await page.getAttribute("#textUnreadPill", "title"), /expired/);
});

test("Chromium: clicking an active decision toggles it back to blank in Design, Videos and Copy", async t => {
  const { page, origin, read, open, action } = await review(t);

  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-dec="approved"]');
  for (const [sel, expected] of [
    ['[data-dec="approved"]', "approved"],
    ["#btnAdjust", "needs_changes"],
    ['[data-dec="rejected"]', "rejected"],
  ]) {
    await action("POST", "/bundles/onboarding-v2/decision", () => page.click(sel));
    assert.equal((await read()).bundles[0].items.find(i => i.id === "AC-03").decision, expected);
    await action("POST", "/bundles/onboarding-v2/decision", () => page.click(sel));
    assert.equal((await read()).bundles[0].items.find(i => i.id === "AC-03").decision, "pending");
  }

  await open("reels", reelId);
  await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'));
  assert.equal((await read()).reels.find(r => r.id === reelId).status, "approved_draft");
  await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'));
  assert.equal((await read()).reels.find(r => r.id === reelId).status, "draft");
  await action("PATCH", "/reels/" + reelId, () => page.click("#btnReelAdjust"));
  assert.equal((await read()).reels.find(r => r.id === reelId).status, "needs_changes");
  await action("PATCH", "/reels/" + reelId, () => page.click("#btnReelAdjust"));
  assert.equal((await read()).reels.find(r => r.id === reelId).status, "draft");

  await open("texts", textId);
  await action("PATCH", "/texts/" + textId, () => page.click("#btnTextApprove"));
  assert.equal((await read()).texts.find(d => d.id === textId).decision, "approved");
  await action("PATCH", "/texts/" + textId, () => page.click("#btnTextApprove"));
  assert.equal((await read()).texts.find(d => d.id === textId).decision, "pending");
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

test("Chromium: live stage recording streams incrementally to disk and finalizes cleanly without 10-minute cut", async t => {
  const { page, open, read } = await review(t);
  await open("reels", reelId);
  const endpoints = [];
  page.on("request", (req) => {
    const u = req.url();
    if (u.includes("/recordings")) endpoints.push(`${req.method()} ${new URL(u).pathname}`);
  });

  // Start stage recording with Shift+R (zero-permission canvas compositor in Reels mode)
  await page.keyboard.press("Shift+R");
  await page.waitForSelector("body.is-rec-active #recHud");
  await page.waitForTimeout(1300);
  // Stop recording with Shift+R -> drains chunk + finalizes
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/finalize") && r.status() === 200),
    page.keyboard.press("Shift+R"),
  ]);
  await page.waitForFunction(() => !document.body.classList.contains("is-rec-active"));

  const recs = (await read()).recordings;
  assert.equal(recs.length, 1);
  assert.equal(recs[0].inProgress, false);
  assert.ok(recs[0].rawBytes > 0, "Streamed recording saved non-empty media to disk");
  assert.ok(endpoints.some((e) => e.endsWith("/media/chunk")), `Expected incremental chunk upload, saw: ${endpoints.join(", ")}`);
  assert.ok(endpoints.some((e) => e.endsWith("/finalize")), `Expected finalize call, saw: ${endpoints.join(", ")}`);

  // If /finalize fails once, the draft upload card MUST render visibly with Retry & Discard buttons and recover on Retry
  await page.click("#btnReelInfo");
  await page.route("**/finalize", (route) => route.fulfill({ status: 503, json: { error: "Temporary finalize outage" } }), { times: 1 });
  await page.keyboard.press("Shift+R");
  await page.waitForSelector("body.is-rec-active #recHud");
  await page.waitForTimeout(1200);
  await page.keyboard.press("Shift+R");
  await page.waitForSelector("[data-rec-retry-temp]");
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/finalize") && r.status() === 200),
    page.click("[data-rec-retry-temp]"),
  ]);
  assert.equal((await read()).recordings.length, 2);

  // If DELETE fails with 503 during Discard of a failed upload, the card must stay visible until Discard succeeds
  await page.route("**/finalize", (route) => route.fulfill({ status: 503, json: { error: "Finalize unavailable" } }), { times: 1 });
  await page.keyboard.press("Shift+R");
  await page.waitForSelector("body.is-rec-active #recHud");
  await page.waitForTimeout(1200);
  await page.keyboard.press("Shift+R");
  await page.waitForSelector("[data-rec-drop-temp]");
  let failDeleteOnce = true;
  await page.route("**/recordings/rec-*", (route) => {
    if (failDeleteOnce && route.request().method() === "DELETE") {
      failDeleteOnce = false;
      return route.fulfill({ status: 503, json: { error: "Delete temporary failure" } });
    }
    return route.continue();
  });
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === "DELETE" && r.status() === 503),
    page.click("[data-rec-drop-temp]"),
  ]);
  await page.waitForFunction(() => {
    const b = document.querySelector("[data-rec-drop-temp]");
    return Boolean(b && !b.disabled);
  });
  assert.equal(await page.locator("[data-rec-drop-temp]").count(), 1, "Failed DELETE must keep the error card visible");
  await page.click("[data-rec-drop-temp]");
  await page.waitForFunction(() => document.querySelectorAll("[data-rec-drop-temp]").length === 0);
  assert.equal((await read()).recordings.length, 2);

  // Verify streamed WebM recordings are losslessly remuxed so sidebar .rec-player has a finite, scrubbable duration
  await page.waitForFunction(() => {
    const v = document.querySelector("video.rec-player");
    return Boolean(v && v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0);
  });
  const scrubCheck = await page.evaluate(async () => {
    const v = document.querySelector("video.rec-player");
    const target = Math.min(v.duration * 0.5, Math.max(0.2, v.duration - 0.1));
    await new Promise((resolve) => {
      const done = () => { v.removeEventListener("seeked", done); resolve(); };
      v.addEventListener("seeked", done, { once: true });
      v.currentTime = target;
      setTimeout(done, 1500);
    });
    return { duration: v.duration, currentTime: v.currentTime, target, src: v.getAttribute("src") || "" };
  });
  assert.ok(Number.isFinite(scrubCheck.duration) && scrubCheck.duration > 0, `Expected finite recording duration, got ${scrubCheck.duration}`);
  assert.ok(Math.abs(scrubCheck.currentTime - scrubCheck.target) < 0.35, `Expected seek to ~${scrubCheck.target}s, got ${scrubCheck.currentTime}s`);
  assert.equal((await read()).recordings[0].rawSeekable, true, "Remuxed WebM should record rawSeekable=true");
});

test("Chromium: Enter saves notes and syncs video timeline immediately, while Shift+Enter inserts a newline", async t => {
  const { page, origin, open, read } = await review(t);

  // Videos: fast submit (before autosave debounce) updates #reelTimesRow and drawer immediately without reload
  await open("reels", reelId);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  await page.keyboard.type("Cut pause here");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("keep beat tight");
  assert.equal(await page.inputValue("#reelNoteInput"), "Cut pause here\nkeep beat tight");
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/annotations") && r.request().method() === "POST" && r.status() === 201),
    page.keyboard.press("Enter"),
  ]);
  await page.waitForSelector("#reelTimesRow button[data-jump]");
  await page.waitForFunction(() => document.activeElement?.id !== "reelNoteInput");
  assert.equal(await page.inputValue("#reelNoteInput"), "");
  assert.match(await page.locator("#reelDrawer").innerText(), /Cut pause here/);

  // Videos: submit AFTER autosave debounce also flushes pending state immediately to #reelTimesRow
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  await page.fill("#reelNoteInput", "Second timeline note");
  await page.waitForSelector("#reelSaveState.saved");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("#reelTimesRow button[data-jump]").length === 2);
  assert.equal((await read()).annotations.filter((a) => a.targetType === "reel" && a.targetId === reelId).length, 2);

  // Design: Shift+Enter adds newline, Enter saves immediately and blurs back to stage
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#btnInfo");
  await page.click("#btnInfo");
  await page.waitForSelector("#designComment");
  await page.click("#designComment");
  await page.keyboard.type("Tighten padding");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("on mobile");
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/bundles/onboarding-v2/decision") && r.status() === 200),
    page.keyboard.press("Enter"),
  ]);
  await page.waitForFunction(() => document.activeElement?.id !== "designComment");
  assert.equal((await read()).bundles[0].items.find((i) => i.id === "AC-03").comment, "Tighten padding\non mobile");

  // Copy: Enter inside #vaTextNote saves and renders the anchored note immediately
  await open("texts", textId);
  await page.locator("#textDocBody .doc-sent").first().click();
  await page.click("#vaModeText");
  await page.waitForSelector("#vaTextNote");
  await page.keyboard.type("Shorter opener");
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/annotations") && r.request().method() === "POST" && r.status() === 201),
    page.keyboard.press("Enter"),
  ]);
  await page.waitForSelector(".va-badge");
  assert.equal((await read()).annotations.some((a) => a.targetType === "text_doc" && a.text === "Shorter opener"), true);
});

test("Chromium: G auto-marks pending/draft items for changes in 1 step, and Alt+G works inside textareas", async t => {
  const { page, origin, open, read, action } = await review(t);

  // Install deterministic browser voice dictation stub (getUserMedia + MediaRecorder + /api/voice/transcribe)
  await page.addInitScript(() => {
    window.__voiceStarts = 0;
    const fakeStream = { getTracks: () => [{ stop() {} }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          window.__voiceStarts += 1;
          return fakeStream;
        },
      },
    });
    window.MediaRecorder = class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor() { this.state = "inactive"; this.mimeType = "audio/webm"; }
      start() { this.state = "recording"; }
      stop() {
        if (this.state === "inactive") return;
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["fake-audio"], { type: this.mimeType }) });
        setTimeout(() => this.onstop?.(), 10);
      }
    };
  });
  await page.route("**/api/voice/transcribe", (route) => route.fulfill({
    status: 200,
    json: { ok: true, text: "Adjust the CTA contrast" },
  }));

  // 1. Videos: plain G on draft reel marks needs_changes + opens drawer + starts voice in 1 step
  await open("reels", reelId);
  await action("PATCH", "/reels/" + reelId, () => page.keyboard.press("g"));
  await page.waitForSelector("#btnDictateReelNote.rec");
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "needs_changes");
  assert.equal(await page.getAttribute("#reelPlayerWrap", "data-decision-state"), "warn");

  // 2. Stopping dictation via Alt+G (simulating macOS Option+G "©" + KeyG) inside focused #reelNoteInput transcribes and syncs timeline
  await page.focus("#reelNoteInput");
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/annotations") && r.request().method() === "POST" && r.status() === 201),
    page.evaluate(() => {
      document.getElementById("reelNoteInput").dispatchEvent(new KeyboardEvent("keydown", {
        key: "\u00a9", code: "KeyG", altKey: true, bubbles: true, cancelable: true,
      }));
    }),
  ]);
  await page.waitForSelector("#reelTimesRow button[data-jump]");
  assert.equal((await read()).annotations.some((a) => a.text === "Adjust the CTA contrast"), true);

  // 3. Alt+G inside #reelNoteInput starts voice WITHOUT inserting characters into the textarea
  await page.fill("#reelNoteInput", "Keep ");
  const beforeStarts = await page.evaluate(() => window.__voiceStarts);
  await page.evaluate(() => {
    const ta = document.getElementById("reelNoteInput");
    ta.focus();
    ta.dispatchEvent(new KeyboardEvent("keydown", {
      key: "\u00a9", code: "KeyG", altKey: true, bubbles: true, cancelable: true,
    }));
  });
  await page.waitForSelector("#btnDictateReelNote.rec");
  assert.equal(await page.evaluate(() => window.__voiceStarts), beforeStarts + 1);
  assert.equal(await page.inputValue("#reelNoteInput"), "Keep ");
  // Stop recording cleanly and wait until transcription + autosave settle
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => {
    const b = document.getElementById("btnDictateReelNote");
    return Boolean(b && !b.classList.contains("rec") && !b.disabled);
  });

  // 4. Approved reel must NOT be downgraded when pressing G
  await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'));
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "approved_draft");
  await page.keyboard.press("g");
  await page.waitForSelector("#btnDictateReelNote.rec");
  await page.waitForTimeout(120);
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "approved_draft");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => {
    const b = document.getElementById("btnDictateReelNote");
    return Boolean(b && !b.classList.contains("rec") && !b.disabled);
  });

  // 5. Design: pressing G on pending screen marks needs_changes in 1 step and lights up stage border
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#stageHost");
  await action("POST", "/bundles/onboarding-v2/decision", () => page.keyboard.press("g"));
  await page.waitForSelector("#btnDictateDesignNote.rec");
  assert.equal((await read()).bundles[0].items.find((i) => i.id === "AC-03").decision, "needs_changes");
  assert.equal(await page.getAttribute("#stageHost", "data-decision-state"), "warn");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => {
    const b = document.getElementById("btnDictateDesignNote");
    return Boolean(b && !b.classList.contains("rec") && !b.disabled);
  });
});

test("Chromium: stage decision highlight is ON by default across modes and toggles persistently in System popover", async t => {
  const { page, origin, open, action } = await review(t);

  // Videos: ON by default, hidden when draft, shown with tone + tab when approved / adjust / discarded
  await open("reels", reelId);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.decisionFrame), "on");
  assert.equal(await page.getAttribute("#reelPlayerWrap", "data-decision-state"), null);
  assert.equal(await page.locator("#reelDecisionTab").count(), 0);

  await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'));
  assert.equal(await page.getAttribute("#reelPlayerWrap", "data-decision-state"), "ok");
  assert.equal(await page.locator("#reelDecisionTab").isVisible(), true);

  await action("PATCH", "/reels/" + reelId, () => page.click("#btnReelAdjust"));
  assert.equal(await page.getAttribute("#reelPlayerWrap", "data-decision-state"), "warn");
  assert.equal(await page.locator("#reelDecisionTab").isVisible(), true);

  // Design: shows tone + top tab on #stageHost when decided
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#stageHost");
  assert.equal(await page.getAttribute("#stageHost", "data-decision-state"), null);
  await action("POST", "/bundles/onboarding-v2/decision", () => page.click('[data-dec="rejected"]'));
  assert.equal(await page.getAttribute("#stageHost", "data-decision-state"), "bad");
  assert.equal(await page.locator("#designDecisionTab").isVisible(), true);

  // Copy: shows tone + top tab on #textDocSheet when decided
  await open("texts", textId);
  assert.equal(await page.getAttribute("#textDocSheet", "data-decision-state"), null);
  await action("PATCH", "/texts/" + textId, () => page.click("#btnTextApprove"));
  assert.equal(await page.getAttribute("#textDocSheet", "data-decision-state"), "ok");
  assert.equal(await page.locator("#textDecisionTab").isVisible(), true);

  // Toggle OFF in System popover -> hides immediately and persists across reload
  await page.click("#btnSys");
  await page.waitForSelector("#btnSysDecisionFrame");
  assert.equal(await page.getAttribute("#btnSysDecisionFrame", "aria-checked"), "true");
  await page.click("#btnSysDecisionFrame");
  assert.equal(await page.getAttribute("#btnSysDecisionFrame", "aria-checked"), "false");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.decisionFrame), "off");
  assert.equal(await page.locator("#textDecisionTab").isVisible(), false);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("#textDocSheet");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.decisionFrame), "off");
  assert.equal(await page.locator("#textDecisionTab").isVisible(), false);

  // Toggle back ON -> visible again
  await page.click("#btnSys");
  await page.waitForSelector("#btnSysDecisionFrame");
  await page.click("#btnSysDecisionFrame");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.decisionFrame), "on");
  assert.equal(await page.locator("#textDecisionTab").isVisible(), true);
});

test("Chromium: thermos regressions (serialized Enter saves, stale r2 guard, blocked mic, 503 toast, concurrent approval, spatial pin)", async t => {
  const { page, origin, api, open, read, action, projectsDir } = await review(t);

  // 1. Videos: delayed autosave POST + rapid edit + Enter serializes POST -> PATCH with no out-of-order overwrite
  await open("reels", reelId);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  let releaseFirstPost;
  const firstPostHeld = new Promise((resolve) => { releaseFirstPost = resolve; });
  let delayedOnce = false;
  await page.route("**/annotations", async (route) => {
    if (!delayedOnce && route.request().method() === "POST") {
      delayedOnce = true;
      await firstPostHeld;
    }
    return route.continue();
  });
  await page.fill("#reelNoteInput", "Older autosave draft");
  // Wait for 450ms debounce to fire and hit the delayed POST route
  await page.waitForTimeout(550);
  await page.fill("#reelNoteInput", "Final Enter text");
  const patchPromise = page.waitForResponse((r) => r.url().includes("/annotations/") && r.request().method() === "PATCH" && r.status() === 200);
  await page.keyboard.press("Enter");
  releaseFirstPost();
  await patchPromise;
  await page.unroute("**/annotations");
  const savedAnns = (await read()).annotations.filter((a) => a.targetType === "reel" && a.targetId === reelId);
  assert.equal(savedAnns.length, 1);
  assert.equal(savedAnns[0].text, "Final Enter text");

  // 2. Design: Enter on HTTP 503 must NOT show "Saved" toast
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#btnInfo");
  await page.click("#btnInfo");
  await page.waitForSelector("#designComment");
  await page.route("**/bundles/onboarding-v2/decision", (route) => route.fulfill({
    status: 503, json: { error: "Offline" },
  }), { times: 1 });
  await page.click("#designComment");
  await page.keyboard.type("Should not claim saved");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#designSaveState.err");
  const toastAfter503 = await page.evaluate(() => ({
    shown: document.getElementById("toast")?.classList.contains("show"),
    text: document.getElementById("toast")?.textContent || "",
  }));
  assert.equal(toastAfter503.shown && /saved|salvo/i.test(toastAfter503.text), false, `503 must not show Saved toast, got: ${JSON.stringify(toastAfter503)}`);

  // 3. Blocked mic (NotAllowedError) leaves Design (pending) and Videos (draft) status untouched
  await page.addInitScript(() => {
    window.__micMode = "deny";
    const fakeStream = { getTracks: () => [{ stop() {} }] };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          if (window.__micMode === "deny") throw Object.assign(new Error("Denied"), { name: "NotAllowedError" });
          return fakeStream;
        },
      },
    });
    window.MediaRecorder = class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor() { this.state = "inactive"; this.mimeType = "audio/webm"; }
      start() { this.state = "recording"; }
      stop() {
        if (this.state === "inactive") return;
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["fake-audio"], { type: this.mimeType }) });
        setTimeout(() => this.onstop?.(), 10);
      }
    };
  });
  await page.route("**/api/voice/transcribe", (route) => route.fulfill({
    status: 200, json: { ok: true, text: "Dictated after pin" },
  }));

  await open("reels", reelId);
  await page.keyboard.press("g");
  await page.waitForSelector("#toast.show");
  await page.waitForTimeout(150);
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "draft");

  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#stageHost");
  await page.keyboard.press("g");
  await page.waitForSelector("#toast.show");
  await page.waitForTimeout(150);
  assert.equal((await read()).bundles[0].items.find((i) => i.id === "AC-03").decision, "pending");

  // 4. Design: concurrent approval in another session is NOT overwritten by Alt+G auto-adjust
  await page.evaluate(() => { window.__micMode = "allow"; });
  await page.click("#btnInfo");
  await page.waitForSelector("#designComment");
  await page.focus("#designComment");
  // Simulate another session approving + commenting AC-03 while textarea is focused
  const concRes = await fetch(`${api}/bundles/onboarding-v2/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ itemId: "AC-03", status: "approved", comment: "Approved on iPad" }),
  });
  assert.equal(concRes.status, 200);
  await page.evaluate(() => {
    document.getElementById("designComment").dispatchEvent(new KeyboardEvent("keydown", {
      key: "\u00a9", code: "KeyG", altKey: true, bubbles: true, cancelable: true,
    }));
  });
  await page.waitForSelector("#btnDictateDesignNote.rec");
  await page.waitForTimeout(180);
  const afterConc = (await read()).bundles[0].items.find((i) => i.id === "AC-03");
  assert.equal(afterConc.decision, "approved", "Concurrent approval must not be downgraded to needs_changes");
  assert.equal(afterConc.comment, "Approved on iPad", "Concurrent comment must not be wiped");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => {
    const b = document.getElementById("btnDictateDesignNote");
    return Boolean(b && !b.classList.contains("rec") && !b.disabled);
  });
  await page.waitForTimeout(120);
  const afterConcTranscribed = (await read()).bundles[0].items.find((i) => i.id === "AC-03");
  assert.equal(afterConcTranscribed.decision, "approved", "Concurrent approval must survive dictation completion");
  assert.match(afterConcTranscribed.comment, /Approved on iPad/, "Concurrent comment must survive dictation completion");
  assert.match(afterConcTranscribed.comment, /Dictated after pin/, "Dictated text must be appended to concurrent comment");

  // 5. Videos: voice dictation -> focused edit -> concurrent r2 update must still fail Approve with 409 (forceApplyAnnIds cleared!)
  await open("reels", reelId);
  const origReel = (await read()).reels.find((r) => r.id === reelId);
  await page.evaluate(() => { window.__micMode = "allow"; });
  await action("PATCH", "/reels/" + reelId, () => page.keyboard.press("g"));
  await page.waitForSelector("#btnDictateReelNote.rec");
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/annotations") && r.request().method() === "POST" && r.status() === 201),
    page.keyboard.press("Escape"),
  ]);
  await page.waitForFunction(() => {
    const b = document.getElementById("btnDictateReelNote");
    return Boolean(b && !b.classList.contains("rec") && !b.disabled);
  });
  await page.focus("#reelNoteInput");
  await page.fill("#reelNoteInput", "Dictated after pin + edited");
  upsertReel(project, { id: reelId, script: "Concurrent r2 script after voice" }, projectsDir);
  await page.waitForSelector("#reelSaveState.saved");
  const { body: approveBody } = await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'), 409);
  assert.equal(approveBody.expectedRound, origReel.round);
  assert.equal(approveBody.expectedHash, origReel.contentHash);
});

test("Chromium: round-2 regressions (A->B->A, delete mid-POST, undo re-type, delayed mic permission, mobile mosaic tab)", async t => {
  const { page, origin, open, read, action } = await review(t);

  // 1. Videos: A -> B -> A while POST(A) is in-flight saves final A
  await open("reels", reelId);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  let releasePost;
  let postHeld = new Promise((resolve) => { releasePost = resolve; });
  let holdNextPost = true;
  await page.route("**/annotations", async (route) => {
    if (holdNextPost && route.request().method() === "POST") {
      holdNextPost = false;
      await postHeld;
    }
    return route.continue();
  });
  await page.fill("#reelNoteInput", "Alpha");
  await page.waitForTimeout(520); // triggers delayed POST("Alpha")
  await page.fill("#reelNoteInput", "Beta");
  await page.waitForTimeout(520); // queues PATCH("Beta")
  await page.fill("#reelNoteInput", "Alpha");
  const patchTexts = [];
  page.on("request", (req) => {
    if (req.url().includes("/annotations/") && req.method() === "PATCH") {
      try { patchTexts.push(JSON.parse(req.postData() || "{}").text); } catch {}
    }
  });
  await page.keyboard.press("Enter"); // queues final PATCH("Alpha")
  releasePost();
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll("#reelDrawer [data-ann-card]")];
    return cards.some((c) => c.textContent.includes("Alpha"));
  });
  await page.waitForTimeout(200);
  const abaAnns = (await read()).annotations.filter((a) => a.targetType === "reel" && a.targetId === reelId);
  assert.equal(abaAnns.length, 1);
  assert.equal(abaAnns[0].text, "Alpha", `A->B->A must persist Alpha (saw PATCHes: ${JSON.stringify(patchTexts)})`);

  // 2. Videos: Undo edit then re-typing the same text sends PATCH and persists it
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  await page.fill("#reelNoteInput", "Step one");
  await page.waitForSelector("#reelSaveState.saved");
  await page.fill("#reelNoteInput", "Step two");
  await page.waitForSelector("#reelSaveState.saved");
  await page.evaluate(() => document.getElementById("reelNoteInput")?.blur());
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/annotations/") && r.request().method() === "PATCH" && r.status() === 200),
    page.keyboard.press("Control+z"),
  ]);
  await page.waitForFunction(() => document.getElementById("reelNoteInput")?.value === "Step one");
  await page.fill("#reelNoteInput", "Step two");
  await Promise.all([
    page.waitForResponse((r) => r.url().includes("/annotations/") && r.request().method() === "PATCH" && r.status() === 200),
    page.keyboard.press("Enter"),
  ]);
  const undoReAnns = (await read()).annotations.filter((a) => a.targetType === "reel" && a.targetId === reelId);
  assert.equal(undoReAnns.some((a) => a.text === "Step two"), true, "Re-typing undone text must persist");

  // 3. Videos: clearing text during in-flight POST deletes the annotation once POST completes
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "reelNoteInput");
  let releaseDelPost;
  postHeld = new Promise((resolve) => { releaseDelPost = resolve; });
  holdNextPost = true;
  await page.fill("#reelNoteInput", "Ephemeral reel note");
  await page.waitForTimeout(520); // triggers delayed POST
  await page.fill("#reelNoteInput", "");
  const delReelPromise = page.waitForResponse((r) => r.url().includes("/annotations/") && r.request().method() === "DELETE" && r.status() === 200);
  await page.keyboard.press("Enter");
  releaseDelPost();
  await delReelPromise;
  assert.equal((await read()).annotations.some((a) => a.text === "Ephemeral reel note"), false, "Cleared mid-POST reel note must be deleted");

  // 4. Copy: clearing text during in-flight POST also deletes the annotation once POST completes
  await open("texts", textId);
  await page.locator("#textDocBody .doc-sent").first().click();
  await page.click("#vaModeText");
  await page.waitForSelector("#vaTextNote");
  let releaseCopyPost;
  postHeld = new Promise((resolve) => { releaseCopyPost = resolve; });
  holdNextPost = true;
  await page.fill("#vaTextNote", "Ephemeral copy note");
  await page.waitForTimeout(520); // triggers delayed POST
  await page.fill("#vaTextNote", "");
  const delCopyPromise = page.waitForResponse((r) => r.url().includes("/annotations/") && r.request().method() === "DELETE" && r.status() === 200);
  await page.keyboard.press("Enter");
  releaseCopyPost();
  await delCopyPromise;
  await page.unroute("**/annotations");
  assert.equal((await read()).annotations.some((a) => a.text === "Ephemeral copy note"), false, "Cleared mid-POST copy note must be deleted");

  // 5. Delayed mic permission: approving reel or navigating Design AC-03 -> AC-02 before Allow must NOT mutate wrong status/item
  await page.addInitScript(() => {
    window.__pendingMic = [];
    window.__stoppedTracks = 0;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => new Promise((resolve) => {
          window.__pendingMic.push(() => resolve({
            getTracks: () => [{ stop() { window.__stoppedTracks += 1; } }],
          }));
        }),
      },
    });
    window.MediaRecorder = class FakeMediaRecorder {
      static isTypeSupported() { return true; }
      constructor() { this.state = "inactive"; this.mimeType = "audio/webm"; }
      start() { this.state = "recording"; }
      stop() {
        if (this.state === "inactive") return;
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["fake"], { type: this.mimeType }) });
        setTimeout(() => this.onstop?.(), 10);
      }
    };
  });

  await open("reels", reelId);
  await page.keyboard.press("g");
  await page.waitForFunction(() => window.__pendingMic.length === 1);
  // Approve the reel BEFORE granting mic permission
  await action("PATCH", "/reels/" + reelId, () => page.click('[data-reel-st="approved_draft"]'));
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "approved_draft");
  await page.evaluate(() => window.__pendingMic.shift()());
  await page.waitForTimeout(180);
  assert.equal((await read()).reels.find((r) => r.id === reelId).status, "approved_draft", "Delayed mic Allow must not downgrade approved_draft");
  await page.keyboard.press("Escape");

  // Design: press G on AC-03, navigate in-page to AC-02, THEN grant mic permission -> tracks stopped, AC-02 & AC-03 untouched
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-03`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#stageHost");
  await page.keyboard.press("g");
  await page.waitForFunction(() => window.__pendingMic.length === 1);
  // Close drawer so ArrowLeft navigates to AC-02 in-page
  await page.keyboard.press("i");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => location.search.includes("item=AC-02") || document.querySelector("#hudStrip")?.textContent?.includes("2/3"));
  const beforeStopped = await page.evaluate(() => window.__stoppedTracks);
  await page.evaluate(() => window.__pendingMic.shift()());
  await page.waitForTimeout(180);
  assert.ok((await page.evaluate(() => window.__stoppedTracks)) > beforeStopped, "Stale mic stream must be stopped immediately");
  const bundleItems = (await read()).bundles[0].items;
  assert.equal(bundleItems.find((i) => i.id === "AC-02").decision, "pending", "Navigating before mic Allow must not mutate AC-02");
  assert.equal(bundleItems.find((i) => i.id === "AC-03").decision, "pending", "Navigating before mic Allow must not mutate AC-03");

  // 6. Mobile 390x844 Design Mosaic (AC-02 needs_changes): #designDecisionTab must not overlap any mosaic action buttons or top HUD
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/?project=${project}&mode=design&review=onboarding-v2&item=AC-02`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#stageHost eyeball-inspector");
  await action("POST", "/bundles/onboarding-v2/decision", () => page.click("#btnAdjust"));
  await page.click("#btnCloseDrawer");
  await page.waitForSelector("#designDecisionTab");
  // Switch lens to Mosaic Grid (Arena view with ★ / × buttons)
  await page.evaluate(() => {
    const eb = document.querySelector("#stageHost eyeball-inspector");
    eb?.setState?.({ lens: "mosaic", mosaicMode: "grid" }, "test");
  });
  await page.waitForTimeout(150);
  const overlap = await page.evaluate(() => {
    const tab = document.getElementById("designDecisionTab");
    if (!tab) return { error: "missing tab" };
    const tr = tab.getBoundingClientRect();
    const hits = [];
    const check = (name, el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      const inter = !(tr.right <= r.left || tr.left >= r.right || tr.bottom <= r.top || tr.top >= r.bottom);
      if (inter) hits.push({ name, tab: tr.toJSON(), el: r.toJSON() });
    };
    check("hudStrip", document.getElementById("hudStrip"));
    check("toolsTrigger", document.querySelector(".tools-trigger"));
    check("recQuickBtn", document.querySelector(".rec-quick-btn"));
    const eb = document.querySelector("#stageHost eyeball-inspector");
    const sr = eb?.shadowRoot;
    if (sr) {
      sr.querySelectorAll(".eb-mosaic-pane:not([hidden]) .eb-mosaic-head").forEach((el, i) => check(`mosaicHead[${i}]`, el));
      sr.querySelectorAll(".eb-mosaic-pane:not([hidden]) .eb-mosaic-act").forEach((el, i) => check(`mosaicAct[${i}]`, el));
    }
    return { tabRect: tr.toJSON(), mosaicActCount: sr?.querySelectorAll(".eb-mosaic-pane:not([hidden]) .eb-mosaic-act").length || 0, hits };
  });
  assert.ok(overlap.mosaicActCount >= 2, `Expected visible mosaic action buttons, saw ${overlap.mosaicActCount}`);
  assert.deepEqual(overlap.hits, [], `Mobile mosaic tab overlapped interactive controls: ${JSON.stringify(overlap)}`);
});

test("Chromium: Updates Inbox in Portfolio HQ steps item-by-item across projects and modes with live SSE", async t => {
  const { page, origin, projectsDir } = await review(t);

  // Create a second project with unread Copy updates + mark 1 Design item and 1 Video unread in acme-demo
  createProject({ id: "beta-app", name: "Beta App", primaryColor: "#2563eb" }, projectsDir);
  upsertText("beta-app", {
    id: "beta-unchanged",
    title: "Beta Non-Updated Doc",
    body: "Should be skipped by the updates queue.",
  }, projectsDir);
  upsertText("beta-app", {
    id: "beta-release-note",
    title: "Beta Release Note",
    body: "Initial body.",
  }, projectsDir);
  // Mark beta-unchanged read, and push an agent round-2 update on beta-release-note + acme-demo reel + AC-03
  await fetch(`${origin}/api/projects/beta-app/seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ targetType: "text_doc", targetId: "beta-unchanged", unread: false }),
  });
  await fetch(`${origin}/api/projects/${project}/seen`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ targetType: "bundle_item", bundleId: "onboarding-v2", targetId: "AC-03", unread: true }),
  });
  await new Promise((r) => setTimeout(r, 25));
  upsertReel(project, {
    id: reelId,
    script: "Round 2 punchier hook.",
    agentNote: "Tightened opening beat for r2",
  }, projectsDir);
  await new Promise((r) => setTimeout(r, 25));
  upsertText("beta-app", {
    id: "beta-release-note",
    title: "Beta Release Note",
    body: "Updated body for round 2.",
    agentNote: "Clarified pricing sentence",
  }, projectsDir);

  // 1. Open Portfolio HQ -> blue dot on #btnHq + #hqUpdatesInbox ordered newest first (Beta Copy -> Acme Video -> Acme Design)
  await page.goto(`${origin}/?mode=hq`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#hqUpdatesInbox");
  assert.equal(await page.locator("#btnHq.has-unread .hq-btn-dot").count(), 1);
  const inboxRows = await page.locator("#hqUpdatesInbox [data-hq-update-key]").evaluateAll((els) =>
    els.map((el) => ({ key: el.dataset.hqUpdateKey, text: el.textContent.trim() }))
  );
  assert.equal(inboxRows.length, 3, `Expected 3 unread updates, saw: ${JSON.stringify(inboxRows)}`);
  assert.equal(inboxRows[0].key, "texts::beta-app::text:beta-release-note");
  assert.match(inboxRows[0].text, /Clarified pricing sentence/);
  assert.equal(inboxRows[1].key, `reels::${project}::${reelId}`);
  assert.match(inboxRows[1].text, /Tightened opening beat for r2/);
  assert.equal(inboxRows[2].key, `design::${project}::onboarding-v2::AC-03`);

  // 2. Click first update -> enters Updates Queue (1/3) on Beta App Copy
  await page.click('[data-hq-update-key="texts::beta-app::text:beta-release-note"]');
  await page.waitForSelector("#updatesQueueBar:not([hidden])");
  assert.equal(await page.locator(".app.in-updates-queue").count(), 1);
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "1/3");
  assert.equal(await page.locator("#btnTextCounter").textContent(), "1/3");
  assert.match(page.url(), /project=beta-app&mode=texts&text=text%3Abeta-release-note/);

  // 3. Wait past 1.5s auto-mark-seen -> item stays on screen (1/3) while remaining unread drops to 2
  await page.waitForFunction(() => /2 unread left|2 restantes/i.test(document.querySelector("#updatesQueueBar .uq-rem")?.textContent || ""), { timeout: 6000 });
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "1/3");
  assert.match(page.url(), /text%3Abeta-release-note/);

  // 4. ArrowRight crosses project + mode straight to Acme Video (skipping beta-unchanged!)
  await page.keyboard.press("ArrowRight");
  await page.waitForSelector("#reelPlayer");
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "2/3");
  assert.equal(await page.locator("#btnReelCounter").textContent(), "2/3");
  assert.match(page.url(), new RegExp(`project=${project}&mode=reels&reel=${reelId}`));

  // 5. ArrowLeft goes cleanly BACK to the already-read Beta Copy item (1/3)
  await page.keyboard.press("ArrowLeft");
  await page.waitForSelector("#textDocSheet");
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "1/3");
  assert.match(page.url(), /project=beta-app&mode=texts&text=text%3Abeta-release-note/);

  // 6. Step forward twice -> lands on Acme Design AC-03 (3/3)
  await page.keyboard.press("ArrowRight");
  await page.waitForSelector("#reelPlayer");
  await page.keyboard.press("ArrowRight");
  await page.waitForSelector("#stageHost");
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "3/3");
  assert.match(page.url(), new RegExp(`project=${project}&mode=design&review=onboarding-v2&item=AC-03`));

  // 7. Brand-new unread r2 update arriving via SSE appends as 3/4 WITHOUT jumping off AC-03
  upsertText("beta-app", {
    id: "beta-unchanged",
    title: "Beta Live SSE Update",
    body: "Arrived while reviewing queue (r2).",
    agentNote: "Fresh agent reply",
  }, projectsDir);
  await page.waitForFunction(() => document.querySelector("#updatesQueueBar .uq-pos")?.textContent === "3/4", { timeout: 6000 });
  assert.match(page.url(), /item=AC-03/);

  // 8. Pressing A on Design AC-03 approves it AND auto-advances across project+mode to 4/4 (Beta Live SSE Update)
  await page.keyboard.press("a");
  await page.waitForSelector("#textDocSheet");
  assert.equal(await page.locator("#updatesQueueBar .uq-pos").textContent(), "4/4");
  assert.match(page.url(), /project=beta-app&mode=texts&text=text%3Abeta-unchanged/);

  // 9. Mobile 390x844: #updatesQueueBar never overlaps #main stage content, and Exit returns cleanly to normal nav
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  const barCheck = await page.evaluate(() => {
    const bar = document.getElementById("updatesQueueBar").getBoundingClientRect();
    const main = document.getElementById("main").getBoundingClientRect();
    return { barBottom: bar.bottom, mainTop: main.top, barHeight: bar.height };
  });
  assert.ok(barCheck.barHeight >= 24 && barCheck.barBottom <= barCheck.mainTop + 1, `Queue bar overlapped #main: ${JSON.stringify(barCheck)}`);

  await page.click("#btnUqExit");
  await page.waitForSelector("#updatesQueueBar", { state: "hidden" });
  assert.equal(await page.locator(".app.in-updates-queue").count(), 0);
});
