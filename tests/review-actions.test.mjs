import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { addAnnotation } from "../packages/core/annotations.mjs";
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
