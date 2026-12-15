import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const demo = path.join(root, "scripts/run-demo.mjs");
const run = promisify(execFile);

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-test-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

async function isolatedServer(t) {
  const dir = temporaryDirectory(t);
  const packages = path.join(dir, "packages");
  const web = path.join(packages, "web");
  const inspector = path.join(packages, "inspector/src");
  for (const name of ["core", "server"]) {
    fs.cpSync(path.join(root, "packages", name), path.join(packages, name), { recursive: true });
  }
  fs.mkdirSync(path.join(web, "modules/design"), { recursive: true });
  fs.mkdirSync(path.join(inspector, "nested"), { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), "<html><head></head></html>");
  const { createStudioServer } = await import(pathToFileURL(path.join(packages, "server/server.mjs")));
  const { server } = createStudioServer({
    projectsDir: path.join(dir, "projects"),
    config: { basePath: "/apps/lestra-studio", port: 0, pollIntervalMs: 40 },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { web, inspector, origin: `http://127.0.0.1:${server.address().port}` };
}

test("web assets under the base path support GET and HEAD with exact MIME and cache headers", async t => {
  const { web, origin } = await isolatedServer(t);
  const prefix = "/apps/lestra-studio";
  const redirect = await fetch(origin + prefix + "?mode=guide", { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), prefix + "/?mode=guide");
  assert.equal((await fetch(origin + redirect.headers.get("location"))).status, 200);

  for (const [file, body, type] of [
    ["tokens.css", ":root { color: navy }", "text/css; charset=utf-8"],
    ["modules/design/view.mjs", "export const view = 1;", "application/javascript; charset=utf-8"],
    ["app.js", "export {};", "application/javascript; charset=utf-8"],
    ["icon.svg", "<svg/>", "image/svg+xml"],
    ["manifest.json", "{}", "application/json; charset=utf-8"],
  ]) {
    fs.writeFileSync(path.join(web, file), body);
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(origin + prefix + "/web/" + file, { method });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), type);
      assert.equal(response.headers.get("cache-control"), "no-cache");
      assert.equal(Number(response.headers.get("content-length")), Buffer.byteLength(body));
      assert.equal(await response.text(), method === "GET" ? body : "");
    }
  }
});

test("web assets reject unsafe paths, unsupported extensions and escaping symlinks", async t => {
  const { web, origin } = await isolatedServer(t);
  fs.symlinkSync("../server/server.mjs", path.join(web, "link.mjs"));
  fs.symlinkSync("index.html", path.join(web, "page.js"));
  fs.writeFileSync(path.join(web, "notes.md"), "notes");
  for (const rel of ["../server/server.mjs", "../api/health", "%2e%2e/api/health", "x%5cy.css", "x%00.css", "index.html", "link.mjs", "page.js", "notes.md", "missing.css"]) {
    // http.get preserves literal dot segments on the wire.
    const status = await new Promise((resolve, reject) => {
      http.get(origin, { path: "/web/" + rel }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 404, rel);
  }
});

test("each UI source changes the version and the disk poller broadcasts nested edits", async t => {
  const { web, inspector, origin } = await isolatedServer(t);
  async function version() {
    return (await (await fetch(origin + "/api/health")).json()).uiVersion;
  }
  let previous = await version();
  for (const file of [
    path.join(web, "index.html"), path.join(web, "tokens.css"), path.join(web, "modules/design/view.mjs"),
    path.join(inspector, "nested/style.css"), path.join(inspector, "nested/shell.html"), path.join(inspector, "nested/view.js"),
  ]) {
    fs.appendFileSync(file, "\n/* update */");
    const next = await version();
    assert.notEqual(next, previous, file);
    previous = next;
  }
  fs.writeFileSync(path.join(web, "notes.md"), "ignored");
  assert.equal(await version(), previous);
  const page = await fetch(origin);
  assert.equal(page.headers.get("x-studio-version"), previous);
  assert.ok((await page.text()).includes(previous));

  const response = await fetch(origin + "/api/events", { signal: AbortSignal.timeout(5000) });
  let sawInitial = false;
  let frames = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    frames += chunk;
    let boundary;
    while ((boundary = frames.indexOf("\n\n")) >= 0) {
      const frame = frames.slice(0, boundary);
      frames = frames.slice(boundary + 2);
      if (!frame.startsWith("event: snapshot\ndata: ")) continue;
      const snapshot = JSON.parse(frame.split("\ndata: ")[1]);
      if (!sawInitial) {
        assert.equal(snapshot.uiVersion, previous);
        fs.appendFileSync(path.join(web, "modules/design/view.mjs"), "\nexport {};");
        sawInitial = true;
      } else {
        assert.notEqual(snapshot.uiVersion, previous);
        assert.equal(snapshot.uiVersion, await version());
        return;
      }
    }
  }
  assert.fail("Missing updated SSE snapshot");
});

test("demo --check validates the disposable fixture through HTTP and removes its copy", async t => {
  const dir = temporaryDirectory(t);
  const { stdout } = await run(process.execPath, [demo, "--check"], { env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir } });
  assert.match(stdout, /Acme demo PASS.*3 guides, 3 design items, variants A\/B, billing preview, 2 reels, 2 texts/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("interactive demo opens on the pending navigation variants and cleans up with an active SSE client", { timeout: 10000 }, async t => {
  const dir = temporaryDirectory(t);
  const home = temporaryDirectory(t);
  const hostSettings = path.join(home, "host.json");
  const config = JSON.stringify({ language: "pt-BR", recordingDefaultScope: "screen" });
  fs.writeFileSync(hostSettings, config);
  const portfolio = path.join(home, ".config", "lestra-studio");
  fs.mkdirSync(portfolio, { recursive: true });
  fs.writeFileSync(path.join(portfolio, "portfolio.json"), JSON.stringify({ companies: [{ id: "host-only" }] }));
  const child = spawn(process.execPath, [demo, "--port", "0"], {
    env: { ...process.env, HOME: home, STUDIO_LOCAL_CONFIG_PATH: hostSettings, STUDIO_AGENT_CALLBACK_URL: "https://example.invalid",
      TMPDIR: dir, TMP: dir, TEMP: dir }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const [line] = await once(lines, "line");
  const url = new URL(line.split(" · ")[1]);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.searchParams.get("item"), "AC-02");
  const state = await (await fetch(new URL("/api/state", url))).json();
  assert.equal(state.projects.length, 1);
  assert.equal(state.agentCallbackConfigured, false);
  assert.equal(state.language, "en");
  assert.equal(state.recordingSettings.recordingDefaultScope, "stage");
  assert.equal(state.projects[0].reels[0].draftReady, true);
  assert.deepEqual(state.hq.companies.map(c => c.id), ["acme-demo"]);
  const post = (route, body) => fetch(new URL(route, url), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const notification = await (await post("/api/projects/acme-demo/notify-agent", {
    mode: "design", reviewId: "onboarding-v2", targetId: "AC-02",
  })).json();
  assert.equal(notification.delivered, false);
  assert.equal(new URL(notification.payload.urls.local).origin, url.origin);
  const settings = await (await post("/api/system/settings", { language: "pt-BR" })).json();
  assert.equal(settings.state.language, "pt-BR");
  assert.equal((await post("/api/system/update/channel", { channel: "nightly" })).status, 403);
  assert.equal((await post("/api/system/update/apply", { dryRun: true })).status, 403);
  assert.equal(fs.readFileSync(hostSettings, "utf8"), config);
  assert.equal(fs.realpathSync(state.projects[0].repoPath).startsWith(fs.realpathSync(dir) + path.sep), true);
  const events = await fetch(new URL("/api/events", url));
  assert.equal(events.status, 200);
  child.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("interactive demo refuses live Studio port 4215", async () => {
  await assert.rejects(run(process.execPath, [demo, "--port", "4215"]), /excluding the live Studio port 4215/);
});
