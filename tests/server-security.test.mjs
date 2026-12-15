import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createStudioServer } from "../packages/server/server.mjs";
import { createProject, loadProject, readProjectStyleGuides } from "../packages/core/projects.mjs";
import { importBundle, loadBundle } from "../packages/core/bundles.mjs";
import { listTexts, upsertText } from "../packages/core/texts.mjs";
import { resolveAnnotationAudioFile, saveAnnotationAudio } from "../packages/core/annotations.mjs";
import { generateReframe } from "../packages/core/reframe.mjs";

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

async function fixture(t, config = {}, renderDraft) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "projects");
  const repo = fs.mkdirSync(path.join(dir, "repo"), { recursive: true });
  const project = createProject({ id: "demo", repoPath: repo, logoPath: "brand.svg" }, root);
  const settingsPath = path.join(dir, "settings.json");
  const { server } = createStudioServer({
    projectsDir: root, settingsPath, renderDraft,
    config: { portfolioPath: path.join(dir, "portfolio.json"), disableUpdates: true, ...config },
  });
  const base = await listen(t, server);
  const get = async route => (await fetch(base + route)).json();
  const send = (route, data, method = "POST", headers = {}) => fetch(base + route, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data),
  });
  const bundle = (callbackUrl = "") => {
    const src = path.join(dir, "source");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({ id: "review", items: [{ id: "one" }], callbackUrl }));
    for (const ext of ["html", "htm"]) fs.writeFileSync(path.join(src, "preview." + ext), "<p>Preview</p>");
    fs.writeFileSync(path.join(src, "asset.svg"), "<svg><script>alert(1)</script></svg>");
    return importBundle("demo", src, { callbackUrl }, root);
  };
  return { base, root, repo, dir, project, settingsPath, send, get, bundle };
}

const prefix = "/api/projects/demo";
const mutations = {
  POST: ["history/restore", "seen", "recordings", "recordings/rec-1/media", "reels", "reels/r/render-draft",
    "bundles/b/archive", "bundles/b/unarchive", "bundles/b/lifecycle", "bundles/b/group-decision", "bundles/b/decision",
    "annotations", "annotations/voice", "texts", "texts/t/lifecycle", "settle", "cleanup", "notify-agent",
    "taste", "compliance-check", "reframe", "reframe/apply", "reframe/undo",
    "/api/projects", "/api/voice/transcribe", "/api/system/settings", "/api/system/update/channel", "/api/system/update/apply"],
  PATCH: ["recordings/rec-1", "annotations/a", "reels/r", "texts/t"],
  PUT: ["style-guides"],
  DELETE: ["annotations/a", "texts/t", "recordings/rec-1"],
};

test("every mutation rejects foreign origins and text/plain before routing, even with forged proxy headers", async t => {
  const { send } = await fixture(t, { basePath: "/studio" });
  for (const [method, routes] of Object.entries(mutations)) {
    for (const route of routes) {
      const target = "/studio" + (route.startsWith("/") ? route : prefix + "/" + route);
      const foreign = await send(target, {}, method, {
        Origin: "https://evil.example", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "https",
      });
      assert.equal(foreign.status, 403, method + " " + route);
      assert.equal((await send(target, {}, method, { "Content-Type": "text/plain" })).status, 415, method + " " + route);
    }
  }
});

test("local origins use the listening port and public origins include scheme and port", async t => {
  const { send, base } = await fixture(t, { publicUrl: "https://reviews.example:8443/studio" });
  const port = new URL(base).port;
  const check = Origin => send(prefix + "/compliance-check", {}, "POST", { Origin });
  for (const origin of [base, `http://localhost:${port}`, `http://[::1]:${port}`, "https://reviews.example:8443"]) {
    assert.equal((await check(origin)).status, 200);
  }
  for (const origin of ["null", "https://reviews.example", "http://reviews.example:8443", base + "/path", "http://localhost:1"]) {
    assert.equal((await check(origin)).status, 403);
  }
});

test("callbacks use only the operator endpoint and never follow redirects or submit failed deliveries", async t => {
  const received = [];
  const other = await listen(t, http.createServer((req, res) => { received.push("leak"); res.end(); }));
  let status = 307;
  const trusted = await listen(t, http.createServer((req, res) => {
    received.push([req.url, req.headers.authorization]);
    res.writeHead(status, { Location: other });
    res.end();
  }));
  const { send, get, root, bundle } = await fixture(t, { agentCallbackUrl: trusted + "/configured", agentCallbackToken: "test-token" });
  const state = await get("/api/state");
  assert.equal(state.agentCallbackConfigured, true);
  assert.ok(!JSON.stringify(state).includes("test-token"));
  const notify = async data => (await send(prefix + "/notify-agent", { mode: "design", reviewId: "review", ...data })).json();
  const lifecycle = () => loadBundle("demo", "review", root).lifecycle;
  bundle(other);
  assert.equal((await notify({})).ok, false);
  bundle(trusted);
  assert.equal((await notify({ callbackUrl: other })).ok, false);
  assert.deepEqual(received, []);
  for (status of [307, 500]) {
    const response = await notify({ callbackUrl: trusted + "/untrusted-path" });
    assert.equal(response.delivered, false);
    assert.match(response.error, new RegExp(String(status)));
    assert.equal(lifecycle().state, "open");
    assert.equal(lifecycle().lastNotifiedAt, null);
  }
  status = 204;
  const result = await notify({});
  assert.deepEqual([result.ok, result.mode, result.delivered], [true, "webhook", true]);
  assert.deepEqual(received, Array(3).fill(["/configured", "Bearer test-token"]));
  assert.equal(lifecycle().state, "submitted");
  assert.ok(lifecycle().lastNotifiedAt);
});

test("clipboard previews do not submit a review until the client confirms the copy", async t => {
  const { root, send } = await fixture(t);
  upsertText("demo", { title: "Copy", body: "Hi" }, root);
  const notify = async body => (await send(prefix + "/notify-agent", { mode: "texts", targetId: "copy", ...body })).json();
  assert.equal((await notify({ callbackUrl: "https://evil.example" })).ok, false);
  const preview = await notify({});
  assert.equal(preview.mode, "clipboard");
  assert.equal(preview.delivered, false);
  assert.ok(preview.messageText);
  assert.equal(listTexts("demo", root)[0].lastNotifiedAt, null);
  const result = await notify({ clipboardConfirmed: true });
  assert.equal(result.delivered, true);
  assert.equal(result.state.projects[0].texts[0].lifecycleState, "submitted");
});

test("guide validation also holds after a directory becomes a symlink, including Reframe", async t => {
  const { repo, root, dir, send, get } = await fixture(t);
  const set = file => send(prefix + "/style-guides", { styleGuides: [file] }, "PUT");
  fs.writeFileSync(path.join(dir, "secret.md"), "outside-secret");
  fs.symlinkSync(dir, path.join(repo, "escape"));
  for (const file of [path.join(dir, "secret.md"), "../secret.md", "a/../secret.md", "escape/secret.md", "escape/missing.md"]) {
    assert.equal((await set(file)).status, 400);
  }
  assert.equal((await set("docs/secret.md")).status, 200);
  fs.symlinkSync(dir, path.join(repo, "docs"));
  assert.equal(readProjectStyleGuides("demo", root)[0].content, "");
  assert.ok(!JSON.stringify(await get("/api/state")).includes("outside-secret"));
  let request;
  await generateReframe("demo", { quote: "Sample" }, { rootDir: root, provider: input => {
    request = input;
    return { mode: "variants", variants: [{ text: "One" }, { text: "Two" }, { text: "Three" }] };
  } });
  assert.ok(!JSON.stringify(request).includes("outside-secret"));
});

test("GET and HEAD isolate SVG logos and HTML previews, and audio cannot follow symlinks", async t => {
  const { repo, root, project, base, get, bundle, dir } = await fixture(t);
  bundle();
  const svg = "<svg><script>alert(1)</script></svg>";
  const logo = path.join(repo, "brand.svg");
  fs.writeFileSync(logo, svg);
  assert.equal(loadProject("demo", root).hasBrandLogo, true);
  const state = await get("/api/state");
  assert.equal("logoSvg" in state.projects[0], false);
  assert.ok(!JSON.stringify(state).includes(svg));
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(base + "/media/demo/brand-logo", { method });
    assert.equal(response.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(await response.text(), method === "HEAD" ? "" : svg);
    for (const ext of ["htm", "html"]) {
      const preview = await fetch(base + "/media/demo/bundles/review/preview." + ext, { method });
      assert.equal(
        preview.headers.get("content-security-policy"),
        "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'self'; sandbox allow-scripts allow-forms",
      );
      assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
    }
    const bundleSvg = await fetch(base + "/media/demo/bundles/review/asset.svg", { method });
    assert.equal(bundleSvg.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(bundleSvg.headers.get("x-content-type-options"), "nosniff");
  }
  fs.renameSync(logo, path.join(dir, "secret.svg"));
  fs.symlinkSync(path.join(dir, "secret.svg"), logo);
  assert.equal(loadProject("demo", root).hasBrandLogo, false);
  assert.equal((await fetch(base + "/media/demo/brand-logo")).status, 404);
  const audio = path.join(project.dataDir, "annotations-audio");
  fs.mkdirSync(audio, { recursive: true });
  fs.symlinkSync(logo, path.join(audio, "note.m4a"));
  assert.equal(resolveAnnotationAudioFile("demo", "note.m4a", root), null);
  fs.renameSync(audio, audio + "-old");
  fs.symlinkSync(dir, audio);
  assert.throws(() => saveAnnotationAudio("demo", "note", Buffer.from("audio"), "m4a", root));
});

test("language is persisted and reaches transcription and system status", async t => {
  const languages = [];
  const localSttUrl = await listen(t, http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    languages.push(data.match(/name="language"\r\n\r\n([^\r]+)/)?.[1]);
    res.end(JSON.stringify({ text: "OK" }));
  }));
  const { base, get, send, settingsPath } = await fixture(t, { localSttUrl });
  for (const language of ["en", "pt-BR"]) {
    if (language !== "en") assert.equal((await send("/api/system/settings", { language })).status, 200);
    assert.equal((await get("/api/state")).language, language);
    assert.equal((await get("/api/system/status")).language, language);
    await fetch(base + "/api/voice/transcribe", { method: "POST", headers: { "Content-Type": "audio/wav" }, body: "sample" });
  }
  assert.deepEqual(languages, ["en", "pt-BR"]);
  assert.equal((await send("/api/system/settings", { language: "fr" })).status, 400);
  assert.equal(JSON.parse(fs.readFileSync(settingsPath)).language, "pt-BR");
});

test("a failed asynchronous renderer reports the reason and allows another attempt", async t => {
  const { get, send } = await fixture(t, {}, async () => { throw new Error("Chromium is missing"); });
  for (let i = 0; i < 2; i++) {
    const start = await send(prefix + "/reels/r/render-draft", {});
    assert.equal((await start.json()).status, "rendering");
    const [job] = (await get("/api/state")).rendering;
    assert.equal(job.status, "failed");
    assert.equal(job.error, "Chromium is missing");
  }
});

test("Chromium: opening a bundle HTML preview in a top-level tab cannot access Studio APIs", async t => {
  const { base, root, dir } = await fixture(t);
  upsertText("demo", { id: "copy", title: "Protected Copy", body: "Keep this text." }, root);
  const src = path.join(dir, "attack-src");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({ id: "attack", items: [{ id: "a1", previewHtml: "attack.html" }] }));
  fs.writeFileSync(path.join(src, "attack.html"), `<!doctype html><html><body><script>
    window.__probe = (async () => {
      const out = { origin: window.origin, direct: "ok", frame: "ok" };
      try {
        await fetch("/api/projects/demo/texts/copy", { method: "DELETE", headers: { "Content-Type": "application/json" } });
      } catch (e) { out.direct = String(e); }
      try {
        await new Promise((resolve, reject) => {
          const f = document.createElement("iframe");
          f.src = "/";
          f.onload = async () => {
            try {
              await f.contentWindow.fetch("/api/projects/demo/texts/copy", { method: "DELETE", headers: { "Content-Type": "application/json" } });
              resolve();
            } catch (err) { reject(err); }
          };
          f.onerror = reject;
          document.body.appendChild(f);
          setTimeout(() => reject(new Error("frame blocked")), 1200);
        });
      } catch (e) { out.frame = String(e); }
      return out;
    })();
  </script></body></html>`);
  importBundle("demo", src, {}, root);

  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`${base}/media/demo/bundles/attack/attack.html`, { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(() => window.__probe);
  assert.equal(result.origin, "null");
  assert.notEqual(result.direct, "ok");
  assert.notEqual(result.frame, "ok");
  assert.equal(listTexts("demo", root).some(doc => doc.id === "copy"), true);
});
