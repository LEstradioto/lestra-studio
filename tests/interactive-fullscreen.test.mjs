import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";
import { importBundle } from "../packages/core/bundles.mjs";
import { acmeServer } from "./acme-server.mjs";

function makeInteractiveBundleDir(tmpRoot, { versionLabel = "v1" } = {}) {
  const dir = path.join(tmpRoot, `bundle-${versionLabel}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({
    schemaVersion: 2,
    id: "interactive-proof",
    title: "Interactive Proof",
    items: [
      {
        id: "panel-1",
        title: `Interactive Panel ${versionLabel}`,
        previewHtml: "index.html",
        previewViewport: "fit",
      },
    ],
  }, null, 2));
  fs.writeFileSync(path.join(dir, "index.html"), `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
  body { margin: 0; font-family: sans-serif; padding: 16px; }
  .lb { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.85); color: #fff; padding: 24px; }
  .lb.open { display: block; }
</style></head>
<body>
  <h1 id="ver">${versionLabel}</h1>
  <button id="selectBtn" type="button" onclick="window.__selected = 'item-7'; document.getElementById('sel').textContent = 'item-7'">Select 7</button>
  <span id="sel">item-1</span>
  <button id="openLbBtn" type="button" onclick="document.getElementById('lb').classList.add('open')">Ampliar</button>
  <div id="lb" class="lb">
    <button id="closeLbBtn" type="button" onclick="document.getElementById('lb').classList.remove('open')">Fechar (Esc)</button>
  </div>
  <script>
    window.__bootId = Math.random().toString(36).slice(2);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") document.getElementById("lb").classList.remove("open");
    });
  </script>
</body>
</html>`);
  return dir;
}

test("Chromium: interactive HTML fullscreen survives internal lightbox, Escape, SSE updates, Approve, and Exit without reloading iframe", async (t) => {
  const { origin, projectsDir } = await acmeServer(t);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-fs-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const v1Dir = makeInteractiveBundleDir(tmp, { versionLabel: "v1" });
  importBundle("acme-demo", v1Dir, { bundleId: "interactive-proof" }, projectsDir);

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

  await page.goto(`${origin}/?project=acme-demo&mode=design&review=interactive-proof&item=panel-1`, { waitUntil: "networkidle" });
  await page.waitForSelector("#interactiveFrame");
  const frame = page.frameLocator("#interactiveFrame");
  await frame.locator("#ver").waitFor({ state: "visible" });
  assert.equal(await frame.locator("#ver").textContent(), "v1");

  // Track exact DOM node identity and verify requestFullscreen is never hijacked.
  await page.evaluate(() => {
    window.__initialFrame = document.getElementById("interactiveFrame");
    window.__reqFsCalls = 0;
    const orig = Element.prototype.requestFullscreen;
    Element.prototype.requestFullscreen = function (...args) {
      window.__reqFsCalls += 1;
      return orig ? orig.apply(this, args) : Promise.resolve();
    };
  });

  // 1. Change internal iframe state BEFORE entering fullscreen, then enter fullscreen.
  await frame.locator("#selectBtn").click();
  assert.equal(await frame.locator("#sel").textContent(), "item-7");
  await page.click("#btnInteractiveFullscreen");
  await page.waitForSelector("#interactiveStage.fs");
  await page.waitForSelector("#interactiveFsPill");

  const afterEnter = await page.evaluate(() => {
    const stage = document.getElementById("interactiveStage");
    const r = stage.getBoundingClientRect();
    return {
      sameFrameNode: document.getElementById("interactiveFrame") === window.__initialFrame,
      reqFsCalls: window.__reqFsCalls,
      fsEl: document.fullscreenElement,
      box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
  });
  assert.equal(afterEnter.sameFrameNode, true, "Entering fullscreen must NOT detach/reload #interactiveFrame");
  assert.equal(afterEnter.reqFsCalls, 0, "Interactive fullscreen must NOT hijack OS requestFullscreen()");
  assert.equal(afterEnter.fsEl, null);
  assert.deepEqual(afterEnter.box, { x: 0, y: 0, w: 1440, h: 900 });
  assert.equal(await frame.locator("#sel").textContent(), "item-7");

  // 2. Open internal lightbox inside iframe, then press Escape inside iframe.
  await frame.locator("#openLbBtn").click();
  assert.equal(await frame.locator("#lb.open").count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await frame.locator("#lb.open").count(), 0, "Escape inside iframe must close internal lightbox");
  assert.equal(await page.locator("#interactiveStage.fs").count(), 1, "Escape inside iframe must NOT exit Studio fullscreen");

  // 3. Synthetic browser fullscreenchange must NOT drop interactive fullscreen.
  await page.evaluate(() => document.dispatchEvent(new Event("fullscreenchange")));
  assert.equal(await page.locator("#interactiveStage.fs").count(), 1);

  // 4. Open lightbox again and trigger BOTH a real live SSE snapshot AND Approve in #interactiveFsPill.
  await frame.locator("#openLbBtn").click();
  assert.equal(await frame.locator("#lb.open").count(), 1);

  const textRes = await fetch(`${origin}/api/projects/acme-demo/texts`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ title: "Background Agent Note", body: "Triggers live SSE snapshot." }),
  });
  assert.equal(textRes.status, 201);
  await page.waitForTimeout(250);

  await page.click('#interactiveFsPill [data-dec="approved"]');
  await page.waitForFunction(() => document.querySelector('#interactiveFsPill [data-dec="approved"]')?.classList.contains("on"));

  const afterLiveSync = await page.evaluate(() => ({
    sameFrameNode: document.getElementById("interactiveFrame") === window.__initialFrame,
    inFs: Boolean(document.querySelector("#interactiveStage.fs")),
  }));
  assert.equal(afterLiveSync.sameFrameNode, true, "SSE snapshot & Approve must NOT reload #interactiveFrame");
  assert.equal(afterLiveSync.inFs, true, "SSE snapshot & Approve must keep fullscreen active");
  assert.equal(await frame.locator("#lb.open").count(), 1, "Internal lightbox must stay open across SSE & Approve");
  assert.equal(await frame.locator("#sel").textContent(), "item-7");

  // 5. Explicit Exit keeps iframe state intact while leaving fullscreen.
  await page.click("#btnExitInteractiveFs");
  await page.waitForFunction(() => !document.querySelector("#interactiveStage.fs"));
  assert.equal(await page.evaluate(() => document.getElementById("interactiveFrame") === window.__initialFrame), true);
  assert.equal(await frame.locator("#sel").textContent(), "item-7");

  // 6. Re-entering fullscreen and importing r2 with new HTML reloads cleanly to v2 while staying in fullscreen.
  await page.click("#btnInteractiveFullscreen");
  await page.waitForSelector("#interactiveStage.fs");
  const v2Dir = makeInteractiveBundleDir(tmp, { versionLabel: "v2" });
  importBundle("acme-demo", v2Dir, { bundleId: "interactive-proof", note: "Updated HTML v2" }, projectsDir);
  // Trigger refresh via SSE/state fetch so the updated bundle reaches the open page cleanly.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(
    () => document.getElementById("interactiveFrame")?.getAttribute("title")?.includes("v2"),
    { timeout: 8000 }
  );
  await frame.locator("#ver").waitFor({ state: "visible" });
  assert.equal(await frame.locator("#ver").textContent(), "v2");
  assert.equal(await page.locator("#interactiveStage.fs").count(), 1);

  assert.deepEqual(errors, []);
});
