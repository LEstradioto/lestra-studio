import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import zlib from "node:zlib";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, loadBundle, loadBundleItemDetail, saveBundleDecision } from "../packages/core/bundles.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { createState } from "../packages/server/state.mjs";

const require = createRequire(import.meta.url);
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0ioAAAAASUVORK5CYII=",
  "base64"
);
const TINY_PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-perf-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLargeBundleFixture(t, itemCount = 20) {
  const dir = tempDir(t);
  const projectsDir = path.join(dir, "projects");
  const srcDir = path.join(dir, "src-bundle");
  fs.mkdirSync(path.join(srcDir, "antes"), { recursive: true });
  fs.mkdirSync(path.join(srcDir, "depois"), { recursive: true });
  createProject({ id: "acme", name: "Acme" }, projectsDir);

  const items = [];
  for (let i = 1; i <= itemCount; i++) {
    const id = `screen-${String(i).padStart(2, "0")}`;
    fs.writeFileSync(path.join(srcDir, "antes", `${id}.png`), TINY_PNG);
    fs.writeFileSync(path.join(srcDir, "depois", `${id}.png`), TINY_PNG_B);
    fs.writeFileSync(path.join(srcDir, "depois", `${id}.aria.json`), JSON.stringify({ role: "main", name: id }));
    fs.writeFileSync(path.join(srcDir, "depois", `${id}.dom.json`), JSON.stringify({ tag: "main", id }));
    items.push({
      id,
      title: `Screen ${i}`,
      surface: "Web",
      beforeImage: `antes/${id}.png`,
      afterImage: `depois/${id}.png`,
      dimensions: { before: { width: 1200, height: 1000 }, after: { width: 1200, height: 1024 } },
      bands: {
        version: 1,
        heightA: 1000,
        heightB: 1024,
        virtualCanvasHeight: 1024,
        netDeltaHeight: 24,
        totalDeltaY: 24,
        matchedRatio: 0.9,
        markers: [{ y: 400, deltaY: 24 }],
        bands: [
          { type: "matched", yA: 0, hA: 400, yB: 0, hB: 400, dy: 0 },
          { type: "inserted", yA: 400, hA: 0, yB: 400, hB: 24, dy: 24 },
          { type: "matched", yA: 400, hA: 600, yB: 424, hB: 600, dy: 24 },
        ],
      },
      eval: {
        diffPct: 1.5,
        domFindings: [
          {
            type: "style-shift",
            property: "height",
            selector: ".hero",
            severity: "medium",
            before: { tag: "section", text: "Old hero", styles: { height: "400px" } },
            after: { tag: "section", text: "New hero", styles: { height: "424px" } },
            examples: Array.from({ length: 10 }, (_, k) => ({ node: `div.${k}`, huge: "x".repeat(120) })),
          },
        ],
      },
    });
  }
  fs.writeFileSync(
    path.join(srcDir, "review-bundle.json"),
    JSON.stringify({ id: "large-run", title: "Large Regression", kind: "regression", items })
  );
  importBundle("acme", srcDir, { id: "large-run" }, projectsDir);
  return { dir, projectsDir, srcDir };
}

function rawHttpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
}

test("sidecar and image hash caches invalidate immediately on in-place file edits", (t) => {
  const { projectsDir } = makeLargeBundleFixture(t, 4);
  const b1 = loadBundle("acme", "large-run", projectsDir);
  const b2 = loadBundle("acme", "large-run", projectsDir);
  assert.equal(b1.items[0].pairHash, b2.items[0].pairHash);

  const ariaPath = path.join(projectsDir, "acme", "bundles", "large-run", "depois", "screen-01.aria.json");
  fs.writeFileSync(ariaPath, JSON.stringify({ role: "main", name: "screen-01-changed", extra: true }));
  const b3 = loadBundle("acme", "large-run", projectsDir);
  assert.notEqual(b3.items[0].pairHash, b2.items[0].pairHash, "in-place .aria.json change must update pairHash");

  const domPath = path.join(projectsDir, "acme", "bundles", "large-run", "depois", "screen-01.dom.json");
  fs.writeFileSync(domPath, JSON.stringify({ tag: "main", id: "screen-01", changed: 1 }));
  const b4 = loadBundle("acme", "large-run", projectsDir);
  assert.notEqual(b4.items[0].pairHash, b3.items[0].pairHash, "in-place .dom.json change must update pairHash");

  const imgPath = path.join(projectsDir, "acme", "bundles", "large-run", "depois", "screen-01.png");
  fs.writeFileSync(imgPath, Buffer.concat([TINY_PNG_B, Buffer.from("x")]));
  const b5 = loadBundle("acme", "large-run", projectsDir);
  assert.notEqual(b5.items[0].pairHash, b4.items[0].pairHash, "in-place PNG change must update pairHash");
});

test("gzipped /api/state, ?ifRevision short-circuit, gzipped SSE and deferred item detail endpoint", async (t) => {
  const { projectsDir } = makeLargeBundleFixture(t, 20);
  const { server } = createStudioServer({ projectsDir, config: { port: 0, pollIntervalMs: 5000 } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // 1. Gzipped /api/state compresses large payload & defers bands.bands / heavy domFindings.examples
  const gzRes = await rawHttpGet(`${origin}/api/state`, { "Accept-Encoding": "gzip" });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers["content-encoding"], "gzip");
  assert.match(String(gzRes.headers.vary || ""), /Accept-Encoding/i);
  const plainBuf = zlib.gunzipSync(gzRes.body);
  assert.ok(gzRes.body.length < plainBuf.length / 2, `expected >2x compression (${gzRes.body.length} vs ${plainBuf.length})`);
  const snap = JSON.parse(plainBuf.toString("utf8"));
  const firstItem = snap.projects[0].bundles[0].items[0];
  assert.equal(firstItem.bands.deferred, true);
  assert.equal(firstItem.bands.bandCount, 3);
  assert.equal(firstItem.bands.bands, undefined);
  assert.equal(firstItem.eval.detailDeferred, true);
  assert.equal(firstItem.eval.domFindings[0].examples, undefined);
  assert.equal(typeof firstItem.eval.domFindings[0].before, "string");

  // 2. Identity fallback returns uncompressed identical JSON
  const idRes = await rawHttpGet(`${origin}/api/state`, { "Accept-Encoding": "identity" });
  assert.equal(idRes.status, 200);
  assert.equal(idRes.headers["content-encoding"], undefined);
  assert.equal(JSON.parse(idRes.body.toString("utf8")).revision, snap.revision);

  // 3. ?ifRevision short-circuits to tiny { unchanged: true }
  const unchRes = await rawHttpGet(
    `${origin}/api/state?ifRevision=${encodeURIComponent(snap.revision)}&ifUiVersion=${encodeURIComponent(snap.uiVersion)}`,
    { "Accept-Encoding": "gzip" }
  );
  assert.equal(unchRes.status, 200);
  const unchBody = unchRes.headers["content-encoding"] === "gzip"
    ? zlib.gunzipSync(unchRes.body).toString("utf8")
    : unchRes.body.toString("utf8");
  assert.ok(unchBody.length < 160, `expected tiny unchanged payload, got ${unchBody.length} bytes`);
  assert.deepEqual(JSON.parse(unchBody), { unchanged: true, revision: snap.revision, uiVersion: snap.uiVersion });

  // 4. Item detail endpoint hydrates full bands & rejects traversal
  const detRes = await fetch(`${origin}/api/projects/acme/bundles/large-run/items/screen-01/detail`);
  assert.equal(detRes.status, 200);
  const det = await detRes.json();
  assert.equal(det.ok, true);
  assert.equal(det.bands.bands.length, 3);
  assert.equal(det.eval.domFindings[0].examples.length, 10);

  for (const badPath of [
    "/api/projects/acme/bundles/%2e%2e/items/screen-01/detail",
    "/api/projects/acme/bundles/large-run/items/missing-id/detail",
  ]) {
    const bad = await rawHttpGet(`${origin}${badPath}`);
    assert.ok(bad.status === 400 || bad.status === 404, `expected 400/404 for ${badPath}, got ${bad.status}`);
  }

  // 5. Gzipped SSE streams hello + live mutation and cleans up on abort
  await new Promise((resolve, reject) => {
    const req = http.get(`${origin}/api/events`, { headers: { "Accept-Encoding": "gzip" } }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-encoding"], "gzip");
      const gunzip = zlib.createGunzip();
      res.pipe(gunzip);
      let buf = "";
      let triggered = false;
      gunzip.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!triggered && buf.includes("event: state") && buf.includes('"reason":"hello"')) {
          triggered = true;
          fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: origin },
            body: JSON.stringify({ itemId: "screen-01", status: "approved", expectedPairHash: firstItem.pairHash }),
          }).catch(reject);
        }
        if (buf.includes('"reason":"bundle_decision"')) {
          req.destroy();
          resolve();
        }
      });
      gunzip.on("error", (err) => {
        if (!req.destroyed) reject(err);
      });
    });
    req.on("error", (err) => {
      if (!req.destroyed) reject(err);
    });
  });

  // Verify ?ifRevision now returns full updated state & health stays 200 after SSE abort
  const changedRes = await fetch(`${origin}/api/state?ifRevision=${encodeURIComponent(snap.revision)}`);
  const changed = await changedRes.json();
  assert.equal(changed.unchanged, undefined);
  assert.notEqual(changed.revision, snap.revision);
  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
});

test("Chromium: 7 tabs share 1 SSE connection with leader failover, single-request Approve, deferred bands and strip reuse", async (t) => {
  const { chromium } = require(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const { projectsDir } = makeLargeBundleFixture(t, 20);

  let activeSse = 0;
  let maxActiveSse = 0;
  let totalSseOpens = 0;
  const { server } = createStudioServer({ projectsDir, config: { port: 0, pollIntervalMs: 5000 } });
  server.on("request", (req, res) => {
    if ((req.url || "").split("?")[0] === "/api/events") {
      activeSse += 1;
      totalSseOpens += 1;
      maxActiveSse = Math.max(maxActiveSse, activeSse);
      res.once("close", () => { activeSse = Math.max(0, activeSse - 1); });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/?project=acme&mode=design&review=large-run`;

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  // Open 7 tabs simultaneously (previously deadlocked Chrome's 6-socket HTTP/1.1 pool)
  const pages = [];
  for (let i = 0; i < 7; i++) {
    const p = await ctx.newPage();
    await p.goto(url, { waitUntil: "domcontentloaded" });
    await p.waitForSelector("#designDock [data-dec='approved']", { timeout: 10000 });
    pages.push(p);
  }
  await pages[0].waitForTimeout(400);
  assert.equal(activeSse, 1, `expected 1 shared SSE connection across 7 tabs, got ${activeSse}`);
  assert.equal(maxActiveSse, 1, `max concurrent SSE across 7 tabs should stay 1, got ${maxActiveSse}`);

  // Single-request Approve on follower tab 7 (index 6): no follow-up GET /api/state!
  const follower = pages[6];
  const stateGets = [];
  follower.on("request", (r) => {
    if (r.method() === "GET" && new URL(r.url()).pathname === "/api/state") stateGets.push(r.url());
  });
  await follower.click("#designDock [data-dec='approved']");
  await follower.waitForFunction(() => document.querySelector("#btnDesignCounter")?.textContent?.includes("2/20"), { timeout: 5000 });
  await follower.waitForTimeout(250);
  assert.equal(stateGets.length, 0, `Approve should apply res.state without extra GET /api/state (got ${stateGets.length})`);

  // Leader tab 1 and another follower tab 6 both receive the approval live via BroadcastChannel
  await pages[0].waitForFunction(() => document.querySelector("#btnReview .rev-prog")?.textContent?.trim() === "1/20", { timeout: 5000 });
  await pages[5].waitForFunction(() => document.querySelector("#btnReview .rev-prog")?.textContent?.trim() === "1/20", { timeout: 5000 });

  // Leader failover: close tab 1 and verify another tab takes over SSE and delivers server mutations
  await pages[0].close();
  await pages[1].waitForTimeout(500);
  assert.equal(activeSse, 1, `expected automatic SSE leader failover to keep 1 active SSE, got ${activeSse}`);
  assert.ok(totalSseOpens >= 2, "expected a follower to open a new EventSource after leader closed");

  // Trigger a server-side decision via HTTP and assert remaining follower tab 6 gets it live
  const stNow = await (await fetch(`${origin}/api/state`)).json();
  const item2 = stNow.projects[0].bundles[0].items.find((i) => i.id === "screen-02");
  await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-02", status: "approved", expectedPairHash: item2.pairHash }),
  });
  await pages[5].waitForFunction(() => document.querySelector("#btnReview .rev-prog")?.textContent?.trim() === "2/20", { timeout: 5000 });

  // Filmstrip DOM reuse & delegated click on tab 2
  const workPage = pages[1];
  await workPage.keyboard.press("q");
  await workPage.waitForSelector("#designStripTrack .fs-tile");
  await workPage.evaluate(() => { window.__trackRef = document.getElementById("designStripTrack"); });
  await workPage.click('#designDock [data-nav="1"]');
  const reused = await workPage.evaluate(() => window.__trackRef === document.getElementById("designStripTrack"));
  assert.equal(reused, true, "filmstrip track DOM node must be reused across pagination");
  await workPage.click('#designStripTrack [data-design-idx="4"]');
  await workPage.waitForFunction(() => document.querySelector("#btnDesignCounter")?.textContent?.includes("5/20"), { timeout: 5000 });

  // Deferred bands hydration on pressing B
  const detailReqs = [];
  workPage.on("request", (r) => {
    if (r.url().includes("/detail")) detailReqs.push(r.url());
  });
  await workPage.click("#btnToolBands");
  await workPage.waitForFunction(() => {
    const insp = document.getElementById("designInspector");
    return insp?.shadowRoot?.querySelector(".eb-root")?.dataset?.bandAligned === "true" &&
      insp.shadowRoot.querySelectorAll(".eb-band-slice").length === 3;
  }, { timeout: 5000 });
  assert.equal(detailReqs.length, 1, "expected 1 on-demand /detail fetch when activating deferred bands");

  // Mid-click pointerdown defers background SSE DOM replacement until pointerup
  await workPage.evaluate(() => {
    window.__approveBtn = document.querySelector('#designDock [data-dec="approved"]');
    window.__approveBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 1 }));
  });
  const item6 = stNow.projects[0].bundles[0].items.find((i) => i.id === "screen-06");
  await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-06", status: "approved", expectedPairHash: item6.pairHash }),
  });
  await workPage.waitForTimeout(300);
  const survivedPointerDown = await workPage.evaluate(() => window.__approveBtn === document.querySelector('#designDock [data-dec="approved"]'));
  assert.equal(survivedPointerDown, true, "background SSE must not destroy dock button while pointerdown is active");
  await workPage.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1 }));
  });
  await workPage.waitForFunction(() => document.querySelector("#btnReview .rev-prog")?.textContent?.trim() === "3/20", { timeout: 5000 });
});

test("thermos regressions: ?ifRevision catches sidecar/guide/doc edits, concurrent GET does not suppress SSE, gzip SSE bounds backpressure, and detail clones safely", async (t) => {
  const { projectsDir } = makeLargeBundleFixture(t, 20);
  // Add a local styleGuide and custom doc inside project dir (no repoPath)
  const projDir = path.join(projectsDir, "acme");
  fs.writeFileSync(path.join(projDir, "local-guide.md"), "# Guide v1\n");
  fs.writeFileSync(path.join(projDir, "custom-doc.md"), "# Doc v1\n");
  const projJson = JSON.parse(fs.readFileSync(path.join(projDir, "project.json"), "utf8"));
  projJson.styleGuides = ["local-guide.md"];
  projJson.docs = ["custom-doc.md"];
  fs.writeFileSync(path.join(projDir, "project.json"), JSON.stringify(projJson, null, 2));

  // Mutating loadBundleItemDetail return must not pollute SPEC_CACHE
  const detCopy = loadBundleItemDetail("acme", "large-run", "screen-01", projectsDir);
  detCopy.bands.heightA = 9999;
  detCopy.eval.domFindings[0].severity = "low";
  const reloaded = loadBundle("acme", "large-run", projectsDir);
  assert.equal(reloaded.items[0].bands.heightA, 1000);
  assert.equal(reloaded.items[0].eval.domFindings[0].severity, "medium");

  // Boot isolated server with fast poll (80ms)
  const { server } = createStudioServer({ projectsDir, config: { port: 0, pollIntervalMs: 80 } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // Prime cache
  const s0 = await (await fetch(`${origin}/api/state`)).json();
  const s0Unch = await (await fetch(`${origin}/api/state?ifRevision=${s0.revision}&ifUiVersion=${s0.uiVersion}`)).json();
  assert.equal(s0Unch.unchanged, true);

  // 1. In-place .dom.json edit immediately busts ?ifRevision and invalidates approval
  const item1 = s0.projects[0].bundles[0].items[0];
  await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-01", status: "approved", expectedPairHash: item1.pairHash }),
  });
  const s1 = await (await fetch(`${origin}/api/state`)).json();
  fs.writeFileSync(
    path.join(projectsDir, "acme", "bundles", "large-run", "depois", "screen-01.dom.json"),
    JSON.stringify({ tag: "main", id: "screen-01", changed: "dom-v2" })
  );
  const afterDom = await (await fetch(`${origin}/api/state?ifRevision=${s1.revision}&ifUiVersion=${s1.uiVersion}`)).json();
  assert.equal(afterDom.unchanged, undefined, "in-place .dom.json edit must bust ?ifRevision");
  assert.equal(afterDom.projects[0].bundles[0].items[0].decision, "pending");

  // 2. Local styleGuide and custom doc edits immediately bust ?ifRevision
  fs.writeFileSync(path.join(projDir, "local-guide.md"), "# Guide v2 updated\n");
  const afterGuide = await (await fetch(`${origin}/api/state?ifRevision=${afterDom.revision}&ifUiVersion=${afterDom.uiVersion}`)).json();
  assert.equal(afterGuide.unchanged, undefined, "local styleGuide edit must bust ?ifRevision");
  assert.ok(afterGuide.projects[0].guideDocs.some((d) => d.content.includes("Guide v2 updated")));

  fs.writeFileSync(path.join(projDir, "custom-doc.md"), "# Doc v2 updated\n");
  const afterDoc = await (await fetch(`${origin}/api/state?ifRevision=${afterGuide.revision}&ifUiVersion=${afterGuide.uiVersion}`)).json();
  assert.equal(afterDoc.unchanged, undefined, "custom doc edit must bust ?ifRevision");
  assert.ok(afterDoc.projects[0].guideDocs.some((d) => d.content.includes("Doc v2 updated")));

  // 3. Concurrent GET /api/state after external disk write does NOT suppress SSE broadcast
  await new Promise((resolve, reject) => {
    const req = http.get(`${origin}/api/events`, { headers: { "Accept-Encoding": "gzip" } }, (res) => {
      const gunzip = zlib.createGunzip();
      res.pipe(gunzip);
      let buf = "";
      let triggered = false;
      const timer = setTimeout(() => { req.destroy(); reject(new Error("SSE poll broadcast suppressed after concurrent GET")); }, 2000);
      gunzip.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!triggered && buf.includes('"reason":"hello"')) {
          triggered = true;
          const curItem2 = afterDoc.projects[0].bundles[0].items[1];
          saveBundleDecision("acme", "large-run", "screen-02", { status: "rejected", comment: "core write", expectedPairHash: curItem2.pairHash }, projectsDir);
          // Fire concurrent GET before next 80ms poll!
          fetch(`${origin}/api/state`).catch(reject);
        }
        if (buf.includes('"reason":"poll"') && buf.includes('"comment":"core write"')) {
          clearTimeout(timer);
          req.destroy();
          resolve();
        }
      });
    });
    req.on("error", (err) => { if (!req.destroyed) reject(err); });
  });

  // 4. Gzip SSE backpressure bounds memory via snapshot coalescing
  const st = createState({ projectsDir, config: { pollIntervalMs: 60000 }, basePrefix: "" });
  let releaseWrite = null;
  let writtenBytes = 0;
  const blockedRes = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk, _enc, cb) {
      writtenBytes += chunk.length;
      if (!releaseWrite) releaseWrite = cb; // stall downstream completely
      else cb();
    },
  });
  blockedRes.writeHead = () => {};
  blockedRes.flushHeaders = () => {};
  const fakeReq = { headers: { "accept-encoding": "gzip" }, on() {} };
  st.subscribe(fakeReq, blockedRes);
  for (let i = 0; i < 120; i++) {
    st.broadcast("burst", { force: true });
  }
  assert.ok(blockedRes.writableLength < 256 * 1024, `expected bounded backpressure buffer, got ${blockedRes.writableLength} bytes`);
  assert.ok(writtenBytes < 256 * 1024, `expected coalesced writes while stalled, got ${writtenBytes} bytes`);
  blockedRes.emit("close");
});

test("Chromium thermos regressions: delayed HTTP cannot revert newer SSE, re-imported bands update live, nerd bar shows deferred bands, long press survives SSE", async (t) => {
  const { chromium } = require(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const { projectsDir, srcDir } = makeLargeBundleFixture(t, 20);
  const { server } = createStudioServer({ projectsDir, config: { port: 0, pollIntervalMs: 5000 } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = `${origin}/?project=acme&mode=design&review=large-run`;

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();

  // 1. Delayed HTTP Approve on item 1 must NOT overwrite a newer SSE rejection + comment on item 2
  let releaseDelayedApprove = null;
  let delayedOnce = false;
  await page.route("**/bundles/large-run/decision", async (route) => {
    const req = route.request();
    const post = req.postDataJSON?.() || {};
    if (!delayedOnce && post.itemId === "screen-01" && post.status === "approved") {
      delayedOnce = true;
      const upstream = await route.fetch();
      const body = await upstream.body();
      await new Promise((r) => { releaseDelayedApprove = r; });
      await route.fulfill({ response: upstream, body });
      return;
    }
    await route.continue();
  });

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#designDock [data-dec='approved']");
  const snap0 = await (await fetch(`${origin}/api/state`)).json();
  const item2Hash = snap0.projects[0].bundles[0].items[1].pairHash;

  // Trigger Approve on item 1 (response held in proxy)
  const clickPromise = page.click("#designDock [data-dec='approved']");
  await page.waitForFunction(() => Boolean(document.querySelector('#designDock [data-dec="approved"]')?.getAttribute("aria-busy")), { timeout: 5000 });
  // While item 1's response is held, another client rejects item 2 with a comment
  const rejRes = await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-02", status: "rejected", comment: "keep note 2", expectedPairHash: item2Hash }),
  });
  assert.equal(rejRes.status, 200);
  await page.waitForTimeout(250);
  // Release the older delayed HTTP response from item 1
  releaseDelayedApprove();
  await clickPromise;
  await page.waitForTimeout(250);
  // Item 2 must still be rejected with "keep note 2" in both UI state and disk!
  const onDisk = loadBundle("acme", "large-run", projectsDir);
  assert.equal(onDisk.items[1].decision, "rejected");
  assert.equal(onDisk.items[1].comment, "keep note 2");
  const uiItem2 = await page.evaluate(() => {
    const prog = document.querySelector("#btnReview .rev-prog")?.textContent?.trim();
    return prog;
  });
  assert.equal(uiItem2, "2/20", `delayed HTTP response must not roll back newer SSE state (got ${uiItem2})`);

  // 2. Nerd bar displays Bands metric even when bands are deferred (before pressing B)
  await page.click("#btnNerdMetrics");
  await page.waitForSelector("#nerdMetricsBar");
  const nerdText = await page.locator("#nerdMetricsBar").innerText();
  assert.match(nerdText, /ΔY \+24px/i, `expected Bands metric in nerd bar on deferred bundle, got: ${nerdText}`);

  // 3. Re-importing bundle with changed band alignment (400 -> 550px, same images) updates Inspector live
  await page.click("#btnToolBands");
  await page.waitForFunction(() => document.getElementById("designInspector")?.shadowRoot?.querySelectorAll(".eb-band-slice").length === 3);
  const specPath = path.join(srcDir, "review-bundle.json");
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  for (const it of spec.items) {
    it.bands.heightB = 1150;
    it.bands.virtualCanvasHeight = 1150;
    it.bands.netDeltaHeight = 150;
    it.bands.totalDeltaY = 150;
    it.bands.bands = [
      { type: "matched", yA: 0, hA: 550, yB: 0, hB: 550, dy: 0 },
      { type: "inserted", yA: 550, hA: 0, yB: 550, hB: 150, dy: 150 },
      { type: "matched", yA: 550, hA: 450, yB: 700, hB: 450, dy: 150 },
    ];
  }
  fs.writeFileSync(specPath, JSON.stringify(spec));
  importBundle("acme", srcDir, { id: "large-run" }, projectsDir);
  // Trigger fresh state push via a benign GET + SSE poll or API reload
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(() => {
    const bar = document.getElementById("nerdMetricsBar")?.innerText || "";
    const lbl = document.getElementById("designInspector")?.shadowRoot?.querySelector(".eb-band-lbl")?.textContent || "";
    return bar.includes("+150px") && lbl.includes("+150px");
  }, { timeout: 6000 });

  // 4. Long 1.1s press on dock button survives mid-press SSE without losing DOM node
  const snapNow = await (await fetch(`${origin}/api/state`)).json();
  const item10 = snapNow.projects[0].bundles[0].items[9];
  await page.evaluate(() => {
    window.__longBtn = document.querySelector('#designDock [data-dec="approved"]');
    window.__longBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 7, buttons: 1 }));
  });
  await page.waitForTimeout(850);
  await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-10", status: "approved", expectedPairHash: item10.pairHash }),
  });
  await page.waitForTimeout(350);
  const survivedLongPress = await page.evaluate(() => window.__longBtn === document.querySelector('#designDock [data-dec="approved"]'));
  assert.equal(survivedLongPress, true, "1.2s long press must not lose button DOM node to mid-press SSE");
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 7 }));
  });
});

test("thermos round-2 regressions: bundles/README.md does not ENOTDIR, idle stalled SSE closes on timeout, and pendingState seq blocks stale HTTP", async (t) => {
  const { chromium } = require(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const { projectsDir } = makeLargeBundleFixture(t, 6);

  // 1. Non-directory file inside bundles/ and recordings/ must never cause ENOTDIR
  fs.writeFileSync(path.join(projectsDir, "acme", "bundles", "README.md"), "# Notes\n");
  fs.mkdirSync(path.join(projectsDir, "acme", "recordings"), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, "acme", "recordings", "README.md"), "# Recs\n");

  const { server } = createStudioServer({ projectsDir, config: { port: 0, pollIntervalMs: 5000 } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stateRes = await fetch(`${origin}/api/state`);
  assert.equal(stateRes.status, 200);
  const snap0 = await stateRes.json();
  assert.equal(snap0.projects[0].bundles.length, 1);

  // 2. Idle stalled real TCP SSE client destroys server socket on timeout (both identity and gzip)
  const stallSrv = createStudioServer({
    projectsDir,
    config: { port: 0, pollIntervalMs: 60000, ssePingIntervalMs: 40, sseStallTimeoutMs: 120 },
  }).server;
  let lastSrvSock = null;
  let lastSrvRes = null;
  stallSrv.on("connection", (s) => { lastSrvSock = s; });
  stallSrv.on("request", (_req, res) => { lastSrvRes = res; });
  stallSrv.listen(0, "127.0.0.1");
  await once(stallSrv, "listening");
  t.after(() => new Promise((resolve) => {
    stallSrv.close(resolve);
    stallSrv.closeAllConnections();
  }));
  const stallPort = stallSrv.address().port;
  // Make payload incompressible and larger than macOS loopback TCP send+recv buffers (~2 MB)
  const bigDesc = crypto.randomBytes(3 * 1024 * 1024).toString("base64");
  const projJsonPath = path.join(projectsDir, "acme", "project.json");
  const projMeta = JSON.parse(fs.readFileSync(projJsonPath, "utf8"));
  projMeta.tagline = bigDesc;
  fs.writeFileSync(projJsonPath, JSON.stringify(projMeta));
  for (const enc of ["identity", "gzip"]) {
    lastSrvSock = null;
    lastSrvRes = null;
    const sock = net.connect(stallPort, "127.0.0.1", () => {
      sock.pause();
      sock.write(`GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:${stallPort}\r\nAccept-Encoding: ${enc}\r\n\r\n`);
    });
    const deadline = Date.now() + 1500;
    while ((!lastSrvSock?.destroyed || !lastSrvRes?.destroyed) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const destroyed = Boolean(lastSrvSock?.destroyed && lastSrvRes?.destroyed);
    sock.destroy();
    assert.equal(destroyed, true, `stalled TCP SSE server socket (${enc}) must be destroyed on timeout`);
  }
  projMeta.tagline = "";
  fs.writeFileSync(projJsonPath, JSON.stringify(projMeta));

  // 3. Delayed HTTP Approve while pointerDownInMain holds newer SSE in ui.pendingState must preserve newer comment
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseDelayed = null;
  let held = false;
  await page.route("**/bundles/large-run/decision", async (route) => {
    const post = route.request().postDataJSON?.() || {};
    if (!held && post.itemId === "screen-01" && post.status === "approved") {
      held = true;
      const upstream = await route.fetch();
      const body = await upstream.body();
      await new Promise((r) => { releaseDelayed = r; });
      await route.fulfill({ response: upstream, body });
      return;
    }
    await route.continue();
  });
  await page.goto(`${origin}/?project=acme&mode=design&review=large-run`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#designDock [data-dec='approved']");

  const clickPromise = page.click("#designDock [data-dec='approved']");
  await page.waitForFunction(() => Boolean(document.querySelector('#designDock [data-dec="approved"]')?.getAttribute("aria-busy")), { timeout: 5000 });
  // Hold pointerdown in #main so the incoming SSE rejection goes into ui.pendingState
  await page.evaluate(() => {
    document.querySelector('#designDock [data-nav="1"]').dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId: 9, buttons: 1 })
    );
  });
  const item2Hash = snap0.projects[0].bundles[0].items[1].pairHash;
  const rejRes = await fetch(`${origin}/api/projects/acme/bundles/large-run/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ itemId: "screen-02", status: "rejected", comment: "keep pending note 2", expectedPairHash: item2Hash }),
  });
  assert.equal(rejRes.status, 200);
  await page.waitForTimeout(250);
  // Release older HTTP response BEFORE pointerup!
  releaseDelayed();
  await clickPromise;
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 9 }));
  });
  await page.waitForTimeout(250);
  const prog = await page.locator("#btnReview .rev-prog").innerText();
  assert.equal(prog.trim(), "2/6", `expected promoted pendingState (2/6), got ${prog}`);
  const onDisk = loadBundle("acme", "large-run", projectsDir);
  assert.equal(onDisk.items[1].decision, "rejected");
  assert.equal(onDisk.items[1].comment, "keep pending note 2");
});
