import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDockerReady,
  connectOrLaunchBrowser,
  defaultDockerImageForPlaywright,
  normalizeCaptureRuntime,
  resolvePlaywright,
  resolvePlaywrightVersion,
  rewriteLoopbackUrl,
  runVisualSuite,
  startDockerPlaywrightServer,
  validateDockerImage,
  validateWsEndpoint,
} from "../packages/visual-engine/src/index.mjs";
import { createProject } from "../packages/core/projects.mjs";

const STUDIO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function makeMockChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="margin:0;padding:32px;background:#ffffff;color:#111827;font-family:sans-serif">
      <header style="height:48px;background:#0f172a;color:#fff;padding:8px">Nav</header>
      <main><h1>Route ${pathname}</h1><p>Deterministic capture check.</p></main>
    </body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("normalizeCaptureRuntime handles local, docker, remote, precedence, and validation", () => {
  const def = normalizeCaptureRuntime({});
  assert.deepEqual(def, {
    mode: "local",
    wsEndpoint: null,
    image: null,
    exposeNetwork: "",
    hostAlias: null,
    platform: null,
    extraArgs: [],
    concurrency: 1,
  });

  const dockerBool = normalizeCaptureRuntime({ docker: true, concurrency: 4 });
  assert.equal(dockerBool.mode, "docker");
  assert.equal(dockerBool.exposeNetwork, "<loopback>");
  assert.equal(dockerBool.concurrency, 4);

  const dockerRunner = normalizeCaptureRuntime({
    runner: "docker",
    docker: { image: "mcr.microsoft.com/playwright:v1.62.1-noble", platform: "linux/amd64", extraArgs: ["--shm-size=2g", "-e", "TZ=UTC"] },
  });
  assert.equal(dockerRunner.mode, "docker");
  assert.equal(dockerRunner.image, "mcr.microsoft.com/playwright:v1.62.1-noble");
  assert.equal(dockerRunner.platform, "linux/amd64");
  assert.deepEqual(dockerRunner.extraArgs, ["--shm-size", "2g", "-e", "TZ=UTC"]);

  const hostAliasDefault = normalizeCaptureRuntime({ docker: { enabled: true, hostAlias: "host.docker.internal" } });
  assert.equal(hostAliasDefault.hostAlias, "host.docker.internal");
  assert.equal(hostAliasDefault.exposeNetwork, "");

  const disableExpose = normalizeCaptureRuntime({ docker: true }, { exposeNetwork: "none" });
  assert.equal(disableExpose.exposeNetwork, "");

  // CLI overrides beat config defaults cleanly.
  const wsOverridesDocker = normalizeCaptureRuntime({ docker: true }, { wsEndpoint: "ws://127.0.0.1:4555/abc" });
  assert.equal(wsOverridesDocker.mode, "remote");
  assert.equal(wsOverridesDocker.wsEndpoint, "ws://127.0.0.1:4555/abc");

  const dockerOverridesWs = normalizeCaptureRuntime({ wsEndpoint: "ws://127.0.0.1:4555/" }, { docker: true });
  assert.equal(dockerOverridesWs.mode, "docker");

  const localOverridesDocker = normalizeCaptureRuntime({ docker: true }, { docker: false });
  assert.equal(localOverridesDocker.mode, "local");

  // Conflicts and malformed inputs fail fast.
  assert.throws(() => normalizeCaptureRuntime({}, { docker: true, wsEndpoint: "ws://127.0.0.1:3000/" }), /not both/);
  assert.throws(() => normalizeCaptureRuntime({ docker: true, wsEndpoint: "ws://127.0.0.1:3000/" }), /both wsEndpoint and docker/);
  assert.throws(() => normalizeCaptureRuntime({}, { docker: false, dockerImage: "img:1" }), /Cannot combine/);
  assert.throws(() => normalizeCaptureRuntime({ runner: "cloud" }), /Invalid capture runner/);
  assert.throws(() => normalizeCaptureRuntime({ runner: "remote" }), /requires wsEndpoint/);
  assert.throws(() => validateWsEndpoint("http://127.0.0.1:3000/"), /expected ws:\/\/ or wss:\/\//);
  assert.throws(() => validateDockerImage("--privileged"), /Invalid Docker image/);
  assert.throws(() => validateDockerImage("img;rm -rf /"), /Invalid Docker image/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, platform: "-bad" } }), /Invalid Docker platform/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: [""] } }), /Invalid docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["a\0b"] } }), /Invalid docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["--privileged"] } }), /Disallowed docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["--rm=false"] } }), /Disallowed docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["--name=sample"] } }), /Disallowed docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["canary:1"] } }), /Disallowed docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["--network=host"] } }), /Invalid value/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["-e", "PW_PATH=/override"] } }), /Invalid value/);
  assert.throws(() => normalizeCaptureRuntime({ docker: { enabled: true, extraArgs: ["-v", "/:/host"] } }), /Disallowed docker\.extraArgs/);
  assert.throws(() => normalizeCaptureRuntime({ concurrency: 0 }), /Invalid concurrency/);
  assert.throws(() => normalizeCaptureRuntime({ concurrency: 17 }), /Invalid concurrency/);
  assert.throws(() => normalizeCaptureRuntime({ docker: true, hostAlias: "-bad" }), /Invalid hostAlias/);
});

test("rewriteLoopbackUrl rewrites only loopback hosts while preserving port and path", () => {
  assert.equal(
    rewriteLoopbackUrl("http://127.0.0.1:3000/pricing?plan=pro", "host.docker.internal"),
    "http://host.docker.internal:3000/pricing?plan=pro"
  );
  assert.equal(
    rewriteLoopbackUrl("http://localhost:4173/home", "host.docker.internal"),
    "http://host.docker.internal:4173/home"
  );
  assert.equal(
    rewriteLoopbackUrl("https://staging.example.com/home", "host.docker.internal"),
    "https://staging.example.com/home"
  );
  assert.equal(rewriteLoopbackUrl("http://127.0.0.1:3000/", null), "http://127.0.0.1:3000/");
});

test("resolvePlaywrightVersion and defaultDockerImageForPlaywright resolve local Playwright semver", () => {
  const version = resolvePlaywrightVersion({ cwd: STUDIO_ROOT });
  assert.match(String(version), /^\d+\.\d+\.\d+/);
  assert.equal(defaultDockerImageForPlaywright(version), `mcr.microsoft.com/playwright:v${version}-noble`);
  assert.throws(() => defaultDockerImageForPlaywright(""), /Could not detect installed Playwright version/);
});

test("checkDockerReady returns server version or actionable error when Docker is missing/stopped", () => {
  const ok = checkDockerReady({ execFileSyncImpl: () => "27.4.1\n" });
  assert.deepEqual(ok, { ok: true, serverVersion: "27.4.1" });

  assert.throws(
    () => checkDockerReady({
      execFileSyncImpl: () => {
        const e = new Error("spawn docker ENOENT");
        e.code = "ENOENT";
        throw e;
      },
    }),
    /Docker CLI not found/
  );

  assert.throws(
    () => checkDockerReady({
      execFileSyncImpl: () => {
        const e = new Error("Cannot connect to the Docker daemon");
        e.stderr = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock";
        throw e;
      },
    }),
    /Docker daemon is not reachable/
  );
});

test("startDockerPlaywrightServer spawns safe args, handles split stdout chunks, and cleans up idempotently", async () => {
  let spawnedCmd = null;
  let spawnedArgs = null;
  const rmCalls = [];
  const child = makeMockChild();

  const serverPromise = startDockerPlaywrightServer({
    image: "mcr.microsoft.com/playwright:v1.62.1-noble",
    playwrightVersion: "1.62.1",
    platform: "linux/amd64",
    extraArgs: ["--shm-size=1g"],
    port: 49123,
    execFileSyncImpl: () => "27.4.1",
    execFileImpl: (cmd, args, _opts, cb) => {
      rmCalls.push([cmd, args]);
      cb?.(null, "", "");
    },
    spawnImpl: (cmd, args) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      // Split the listening URL right in the middle of the port & token across two chunks.
      setTimeout(() => child.stdout.emit("data", "Listening on ws://0.0.0.0:30"), 5);
      setTimeout(() => child.stdout.emit("data", "00/secretpath99\n"), 15);
      return child;
    },
  });

  const started = await serverPromise;
  assert.equal(spawnedCmd, "docker");
  assert.equal(started.wsEndpoint, "ws://127.0.0.1:49123/secretpath99");
  assert.equal(started.image, "mcr.microsoft.com/playwright:v1.62.1-noble");
  assert.ok(spawnedArgs.includes("--rm"));
  assert.ok(spawnedArgs.includes("--init"));
  assert.ok(spawnedArgs.includes("--ipc=host"));
  assert.ok(spawnedArgs.includes("127.0.0.1:49123:3000"));
  assert.ok(spawnedArgs.includes("--platform"));
  assert.ok(spawnedArgs.includes("linux/amd64"));
  assert.ok(spawnedArgs.includes("PW_VER=1.62.1"));
  assert.ok(spawnedArgs.some((a) => /^PW_PATH=\/[0-9a-f]{32}$/.test(a)));
  assert.ok(spawnedArgs.includes("--shm-size"));
  assert.ok(spawnedArgs.includes("1g"));
  assert.equal(spawnedArgs[spawnedArgs.length - 4], "mcr.microsoft.com/playwright:v1.62.1-noble");

  await started.stop();
  await started.stop(); // idempotent
  assert.equal(rmCalls.length, 1);
  assert.deepEqual(rmCalls[0], ["docker", ["rm", "-f", started.containerName]]);
  assert.equal(child.killed, true);
});

test("startDockerPlaywrightServer rejects and cleans up on early exit or timeout", async () => {
  const rmCalls = [];
  await assert.rejects(
    () => startDockerPlaywrightServer({
      image: "mcr.microsoft.com/playwright:v1.62.1-noble",
      port: 49124,
      execFileSyncImpl: () => "27.4.1",
      execFileImpl: (cmd, args, _opts, cb) => { rmCalls.push(args); cb?.(null); },
      spawnImpl: () => {
        const c = makeMockChild();
        setTimeout(() => {
          c.stderr.emit("data", "pull access denied\n");
          c.emit("exit", 125, null);
        }, 5);
        return c;
      },
    }),
    /exited early \(code=125.*pull access denied/
  );
  assert.equal(rmCalls.length, 1);

  await assert.rejects(
    () => startDockerPlaywrightServer({
      image: "mcr.microsoft.com/playwright:v1.62.1-noble",
      port: 49125,
      startupTimeoutMs: 40,
      execFileSyncImpl: () => "27.4.1",
      execFileImpl: (cmd, args, _opts, cb) => { rmCalls.push(args); cb?.(null); },
      spawnImpl: () => makeMockChild(),
    }),
    /Timed out waiting for Playwright server/
  );
  assert.equal(rmCalls.length, 2);
});

test("connectOrLaunchBrowser passes exposeNetwork and redacts WS tokens on version mismatch", async () => {
  let receivedOpts = null;
  const fakeBrowser = { close: async () => {} };
  const ok = await connectOrLaunchBrowser(
    {
      chromium: {
        connect: async (ws, opts) => {
          receivedOpts = { ws, opts };
          return fakeBrowser;
        },
      },
    },
    "chromium",
    { wsEndpoint: "ws://127.0.0.1:49000/super-secret-token", exposeNetwork: "<loopback>", playwrightVersion: "1.62.1" }
  );
  assert.equal(ok, fakeBrowser);
  assert.deepEqual(receivedOpts, {
    ws: "ws://127.0.0.1:49000/super-secret-token",
    opts: { exposeNetwork: "<loopback>" },
  });

  await assert.rejects(
    () => connectOrLaunchBrowser(
      {
        chromium: {
          connect: async () => {
            throw new Error("Playwright version mismatch: client 1.62.1 vs server 1.49.1");
          },
        },
      },
      "chromium",
      { wsEndpoint: "ws://user:pass@127.0.0.1:49000/top-secret-path", playwrightVersion: "1.62.1" }
    ),
    (err) => {
      assert.match(err.message, /Host Playwright is v1\.62\.1/);
      assert.match(err.message, /ws:\/\/127\.0\.0\.1:49000/);
      assert.doesNotMatch(err.message, /top-secret-path/);
      assert.doesNotMatch(err.message, /user:pass/);
      return true;
    }
  );
});

test("real Playwright WebSocket E2E: runVisualSuite works over dockerLauncher + concurrency=2 and stops server cleanly", async (t) => {
  const pw = await resolvePlaywright({ cwd: STUDIO_ROOT });
  const app = await startFixtureServer();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-docker-e2e-"));
  t.after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let stopCount = 0;
  let capturedDockerOpts = null;
  const result = await runVisualSuite({
    config: {
      title: "Docker E2E Suite",
      baseUrl: app.baseUrl,
      baselinesDir: path.join(tmpDir, "baselines"),
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 800, height: 600 }],
      scenarios: [
        { id: "home", path: "/" },
        { id: "pricing", path: "/pricing" },
        { id: "about", path: "/about" },
      ],
    },
    outDir: path.join(tmpDir, "out"),
    docker: true,
    dockerImage: "mcr.microsoft.com/playwright:v1.62.1-noble",
    concurrency: 2,
    sampleDelayMs: 10,
    dockerLauncher: async (opts) => {
      capturedDockerOpts = opts;
      const srv = await pw.chromium.launchServer({ headless: true });
      return {
        mode: "docker",
        image: opts.image,
        containerName: "test-docker-e2e",
        wsEndpoint: srv.wsEndpoint(),
        stop: async () => {
          stopCount++;
          await srv.close();
        },
      };
    },
  });

  assert.equal(stopCount, 1, "Docker server must stop immediately after captures finish");
  assert.equal(capturedDockerOpts.image, "mcr.microsoft.com/playwright:v1.62.1-noble");
  assert.equal(result.ok, true);
  assert.deepEqual(result.capture, {
    mode: "docker",
    image: "mcr.microsoft.com/playwright:v1.62.1-noble",
    platform: "linux",
    concurrency: 2,
  });
  assert.equal(result.bundle.run.captureMode, "docker");
  assert.equal(result.bundle.run.captureImage, "mcr.microsoft.com/playwright:v1.62.1-noble");
  assert.equal(result.bundle.run.capturePlatform, "linux");
  assert.equal(result.counts.total, 3);
  assert.equal(result.counts.new, 3);
  assert.equal(result.counts.captureError, 0);
  // Real Playwright connection error to a dead loopback port must NOT leak the WS path token in diagnostics or bundle.
  const deadResult = await runVisualSuite({
    config: {
      title: "Dead WS Redaction Test",
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 800, height: 600 }],
      scenarios: [{ id: "home", url: "data:text/html,<h1>Hi</h1>", allowBlank: true }],
    },
    outDir: path.join(tmpDir, "dead-ws-out"),
    wsEndpoint: "ws://127.0.0.1:1/TOP_SECRET_CANARY_TOKEN?k=secret",
  });
  assert.equal(deadResult.counts.captureError, 1);
  assert.doesNotMatch(JSON.stringify(deadResult.diagnostics), /TOP_SECRET_CANARY_TOKEN|k=secret/);
  assert.doesNotMatch(JSON.stringify(deadResult.bundle), /TOP_SECRET_CANARY_TOKEN|k=secret/);

  // Supplying browserLauncher: pw with docker mode MUST still invoke dockerLauncher (never silently fall back to local macOS launch).
  let dockerStartWithPw = 0;
  const dockerWithPw = await runVisualSuite({
    config: {
      title: "Docker With PW Launcher",
      baseUrl: app.baseUrl,
      baselinesDir: path.join(tmpDir, "baselines-pw"),
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 800, height: 600 }],
      scenarios: [{ id: "home", path: "/" }],
    },
    outDir: path.join(tmpDir, "out-pw"),
    dockerImage: "mcr.microsoft.com/playwright:v1.62.1-noble",
    dockerPlatform: "linux/arm64",
    browserLauncher: pw,
    sampleDelayMs: 10,
    dockerLauncher: async (opts) => {
      dockerStartWithPw++;
      const srv = await pw.chromium.launchServer({ headless: true });
      return {
        mode: "docker",
        image: opts.image,
        containerName: "test-docker-pw",
        wsEndpoint: srv.wsEndpoint(),
        stop: async () => srv.close(),
      };
    },
  });
  assert.equal(dockerStartWithPw, 1, "dockerLauncher must still run when browserLauncher is supplied");
  assert.equal(dockerWithPw.capture.platform, "linux/arm64");
  assert.equal(dockerWithPw.bundle.run.capturePlatform, "linux/arm64");
  assert.equal(dockerWithPw.counts.captureError, 0);

  // connectOrLaunchBrowser refuses docker/remote mode if wsEndpoint is absent (for both object and function launchers).
  await assert.rejects(
    () => connectOrLaunchBrowser(pw, "chromium", { mode: "docker", wsEndpoint: null }),
    /Missing wsEndpoint for docker capture mode/
  );
  await assert.rejects(
    () => connectOrLaunchBrowser(() => { throw new Error("should not be called"); }, "chromium", { mode: "docker", wsEndpoint: null }),
    /Missing wsEndpoint for docker capture mode/
  );

  // Functional browserLauncher in remote mode must also redact WS secrets on connect failure.
  const fnDeadResult = await runVisualSuite({
    config: {
      title: "Functional Launcher WS Redaction",
      browsers: ["chromium"],
      viewports: [{ name: "desktop", width: 800, height: 600 }],
      scenarios: [{ id: "home", url: "data:text/html,<h1>Hi</h1>", allowBlank: true }],
    },
    outDir: path.join(tmpDir, "fn-dead-ws-out"),
    wsEndpoint: "ws://127.0.0.1:1/FN_CANARY_SECRET",
    browserLauncher: (name, session) => pw[name].connect(session.wsEndpoint),
  });
  assert.equal(fnDeadResult.counts.captureError, 1);
  assert.doesNotMatch(JSON.stringify(fnDeadResult.diagnostics), /FN_CANARY_SECRET/);
  assert.doesNotMatch(JSON.stringify(fnDeadResult.bundle), /FN_CANARY_SECRET/);

  // dockerLauncher returning missing/null wsEndpoint must fail fast (never run functional browserLauncher natively) and still stop().
  let badDockerStopped = 0;
  let fnCalled = false;
  await assert.rejects(
    () => runVisualSuite({
      config: {
        title: "Bad Docker Launcher",
        browsers: ["chromium"],
        viewports: [{ name: "desktop", width: 800, height: 600 }],
        scenarios: [{ id: "home", url: "data:text/html,<h1>Hi</h1>", allowBlank: true }],
      },
      outDir: path.join(tmpDir, "bad-docker-out"),
      dockerImage: "mcr.microsoft.com/playwright:v1.62.1-noble",
      dockerPlatform: "linux/arm64",
      browserLauncher: () => { fnCalled = true; return pw.chromium.launch({ headless: true }); },
      dockerLauncher: async () => ({
        mode: "docker",
        image: "mcr.microsoft.com/playwright:v1.62.1-noble",
        wsEndpoint: null,
        stop: async () => { badDockerStopped++; },
      }),
    }),
    /Invalid wsEndpoint/
  );
  assert.equal(fnCalled, false, "functional browserLauncher must never run when docker wsEndpoint is missing");
  assert.equal(badDockerStopped, 1, "docker server must still be stopped on invalid wsEndpoint");
});

function runCli(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: STUDIO_ROOT, env, encoding: "utf8", timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

test("real CLI vrt test --ws-endpoint --concurrency 2 imports remote capture bundle and rejects bad flags", async (t) => {
  const pw = await resolvePlaywright({ cwd: STUDIO_ROOT });
  const app = await startFixtureServer();
  const pwServer = await pw.chromium.launchServer({ headless: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-vrt-cli-ws-"));
  const dataDir = path.join(tmpDir, "studio-projects");
  const repoDir = path.join(tmpDir, "product");
  fs.mkdirSync(path.join(repoDir, ".studio"), { recursive: true });
  t.after(async () => {
    await pwServer.close();
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  createProject({ id: "ws-demo", name: "WS Demo", repoPath: repoDir }, dataDir);
  const configPath = path.join(repoDir, "visual.config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    title: "Remote WS Suite",
    baseUrl: app.baseUrl,
    browsers: ["chromium"],
    viewports: [{ name: "desktop", width: 800, height: 600 }],
    scenarios: [
      { id: "home", path: "/" },
      { id: "docs", path: "/docs" },
    ],
  }, null, 2));

  const env = { ...process.env, STUDIO_DATA_DIR: dataDir };
  const okRun = await runCli(
    [
      "bin/studio.mjs", "vrt", "test",
      "--project", "ws-demo",
      "--config", configPath,
      "--ws-endpoint", pwServer.wsEndpoint(),
      "--concurrency", "2",
      "--id", "ws-bundle",
      "--json",
    ],
    env
  );
  assert.equal(okRun.status, 0, okRun.stderr || okRun.stdout);
  const parsed = JSON.parse(okRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.capture.mode, "remote");
  assert.equal(parsed.capture.concurrency, 2);
  assert.equal(parsed.counts.total, 2);
  assert.equal(parsed.counts.captureError, 0);

  // Flag conflict checks fail cleanly with non-zero status.
  const bad1 = await runCli(
    ["bin/studio.mjs", "vrt", "test", "--project", "ws-demo", "--config", configPath, "--docker", "--local"],
    env
  );
  assert.equal(bad1.status, 1);
  assert.match(bad1.stderr, /Cannot combine --local/);

  const bad2 = await runCli(
    ["bin/studio.mjs", "vrt", "test", "--project", "ws-demo", "--config", configPath, "--docker", "bad-val"],
    env
  );
  assert.equal(bad2.status, 1);
  assert.match(bad2.stderr, /does not take a value/);

  const bad3 = await runCli(
    ["bin/studio.mjs", "vrt", "test", "--project", "ws-demo", "--config", configPath, "--ws-endpoint", "--json"],
    env
  );
  assert.equal(bad3.status, 1);
  assert.match(bad3.stderr, /Usage:/);
});
