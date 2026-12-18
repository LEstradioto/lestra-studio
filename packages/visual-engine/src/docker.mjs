import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const IMAGE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const PLATFORM_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALLOWED_RUNNERS = new Set(["", "local", "docker", "remote"]);
const DOCKER_SIZE_RE = /^\d+(?:[bkmg]|kb|mb|gb)?$/i;
const DOCKER_SWAP_RE = /^(?:-1|\d+(?:[bkmg]|kb|mb|gb)?)$/i;
const DOCKER_CPUS_RE = /^\d+(?:\.\d+)?$/;
const DOCKER_NETWORK_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const DOCKER_ADD_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}:(?:host-gateway|[0-9a-fA-F.:]+)$/;
const DOCKER_DNS_RE = /^[0-9a-fA-F.:]+$/;
const DOCKER_ENV_RE = /^([A-Za-z_][A-Za-z0-9_]{0,63})=([^\0\r\n]*)$/;
const RESERVED_ENV_KEYS = new Set(["PW_PATH", "PW_VER", "LD_PRELOAD", "NODE_OPTIONS", "PATH"]);
const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const ALLOWED_EXTRA_ARG_VALIDATORS = new Map([
  ["--shm-size", (v) => DOCKER_SIZE_RE.test(v)],
  ["--memory", (v) => DOCKER_SIZE_RE.test(v)],
  ["-m", (v) => DOCKER_SIZE_RE.test(v)],
  ["--memory-swap", (v) => DOCKER_SWAP_RE.test(v)],
  ["--cpus", (v) => DOCKER_CPUS_RE.test(v) && Number(v) > 0],
  ["--network", (v) => DOCKER_NETWORK_RE.test(v) && v.toLowerCase() !== "host" && !v.toLowerCase().startsWith("container:")],
  ["--add-host", (v) => DOCKER_ADD_HOST_RE.test(v)],
  ["--dns", (v) => DOCKER_DNS_RE.test(v)],
  ["--env", (v) => {
    const m = DOCKER_ENV_RE.exec(v);
    return Boolean(m && !RESERVED_ENV_KEYS.has(m[1].toUpperCase()));
  }],
  ["-e", (v) => {
    const m = DOCKER_ENV_RE.exec(v);
    return Boolean(m && !RESERVED_ENV_KEYS.has(m[1].toUpperCase()));
  }],
]);

export function validateDockerExtraArgs(extraArgs = []) {
  if (!Array.isArray(extraArgs)) {
    throw new Error("Invalid docker.extraArgs: expected an array of allowed Docker option strings");
  }
  const normalized = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const token = extraArgs[i];
    if (typeof token !== "string" || !token.length || token.includes("\0")) {
      throw new Error("Invalid docker.extraArgs: expected non-empty strings without NUL bytes");
    }
    const eqIdx = token.indexOf("=");
    let flag;
    let value;
    if (eqIdx > 0) {
      flag = token.slice(0, eqIdx);
      value = token.slice(eqIdx + 1);
    } else {
      flag = token;
      if (!ALLOWED_EXTRA_ARG_VALIDATORS.has(flag)) {
        throw new Error(
          `Disallowed docker.extraArgs entry "${token}". Allowed flags: ${[...ALLOWED_EXTRA_ARG_VALIDATORS.keys()].join(", ")}`
        );
      }
      if (i + 1 >= extraArgs.length || typeof extraArgs[i + 1] !== "string" || !extraArgs[i + 1].length) {
        throw new Error(`Invalid docker.extraArgs: flag "${flag}" requires a value`);
      }
      value = extraArgs[++i];
    }
    const check = ALLOWED_EXTRA_ARG_VALIDATORS.get(flag);
    if (!check) {
      throw new Error(
        `Disallowed docker.extraArgs flag "${flag}". Allowed flags: ${[...ALLOWED_EXTRA_ARG_VALIDATORS.keys()].join(", ")}`
      );
    }
    if (!value || value.includes("\0") || !check(value)) {
      throw new Error(`Invalid value "${value}" for docker.extraArgs flag "${flag}"`);
    }
    normalized.push(flag, value);
  }
  return normalized;
}

export function validateWsEndpoint(raw) {
  const value = String(raw || "").trim();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid wsEndpoint: "${raw}" (expected ws:// or wss:// URL)`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Invalid wsEndpoint protocol "${parsed.protocol}": expected ws:// or wss://`);
  }
  return parsed.toString();
}

export function validateDockerImage(raw) {
  const value = String(raw || "").trim();
  if (!value || value.startsWith("-") || !IMAGE_REF_RE.test(value)) {
    throw new Error(`Invalid Docker image reference: "${raw}"`);
  }
  return value;
}

export function normalizeCaptureRuntime(raw = {}, overrides = {}) {
  const rawDocker = raw?.docker;
  const rawCapture = raw?.capture && typeof raw.capture === "object" && !Array.isArray(raw.capture) ? raw.capture : {};
  const runnerHint = String(raw?.runner ?? rawCapture.mode ?? "").trim().toLowerCase();
  if (!ALLOWED_RUNNERS.has(runnerHint)) {
    throw new Error(`Invalid capture runner/mode: "${raw?.runner ?? rawCapture.mode}" (expected "local", "docker", or "remote")`);
  }

  const overrideWs = typeof overrides?.wsEndpoint === "string" && overrides.wsEndpoint.trim() ? overrides.wsEndpoint.trim() : "";
  const configWs = typeof raw?.wsEndpoint === "string" && raw.wsEndpoint.trim()
    ? raw.wsEndpoint.trim()
    : typeof rawCapture.wsEndpoint === "string" && rawCapture.wsEndpoint.trim()
      ? rawCapture.wsEndpoint.trim()
      : "";

  const dockerObj = rawDocker && typeof rawDocker === "object" && !Array.isArray(rawDocker) ? rawDocker : {};
  const overrideImage = typeof overrides?.dockerImage === "string" && overrides.dockerImage.trim()
    ? overrides.dockerImage.trim()
    : "";
  const overrideDockerOn = overrides?.docker === true || Boolean(overrideImage);
  const overrideDockerOff = overrides?.docker === false;
  const configDockerOn = Boolean(rawDocker === true || dockerObj.enabled === true || runnerHint === "docker");

  if (overrideWs && overrideDockerOn) {
    throw new Error("Specify either --ws-endpoint or --docker / --docker-image, not both.");
  }
  if (overrideDockerOff && (overrideImage || overrideWs)) {
    throw new Error("Cannot combine --local (docker: false) with --docker-image or --ws-endpoint.");
  }
  if (!overrideWs && !overrideDockerOn && !overrideDockerOff && configWs && configDockerOn) {
    throw new Error("Visual config cannot enable both wsEndpoint and docker mode at the same time.");
  }

  const rawConcurrency = overrides?.concurrency ?? raw?.concurrency ?? rawCapture.concurrency ?? 1;
  const concurrency = Number(rawConcurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error(`Invalid concurrency: ${rawConcurrency} (expected integer between 1 and 16)`);
  }

  const rawExpose = overrides?.exposeNetwork ?? dockerObj.exposeNetwork ?? rawCapture.exposeNetwork ?? raw?.exposeNetwork;
  const rawHostAlias = overrides?.hostAlias ?? dockerObj.hostAlias ?? rawCapture.hostAlias ?? raw?.hostAlias ?? null;
  const hostAlias = rawHostAlias ? String(rawHostAlias).trim() : null;
  if (hostAlias && (!/^[a-zA-Z0-9.-]{1,253}$/.test(hostAlias) || hostAlias.startsWith("-"))) {
    throw new Error(`Invalid hostAlias: "${rawHostAlias}"`);
  }

  const resolveExpose = () => {
    if (rawExpose === undefined || rawExpose === null) return hostAlias ? "" : "<loopback>";
    const str = String(rawExpose).trim();
    return str.toLowerCase() === "none" ? "" : str;
  };

  let mode = "local";
  let effectiveWs = "";
  if (overrideWs) {
    mode = "remote";
    effectiveWs = overrideWs;
  } else if (overrideDockerOn) {
    mode = "docker";
  } else if (overrideDockerOff) {
    mode = "local";
  } else if (configWs) {
    mode = "remote";
    effectiveWs = configWs;
  } else if (configDockerOn) {
    mode = "docker";
  } else if (runnerHint === "remote") {
    throw new Error('Capture runner "remote" requires wsEndpoint.');
  }

  if (mode === "remote") {
    const wsEndpoint = validateWsEndpoint(effectiveWs);
    return {
      mode: "remote",
      wsEndpoint,
      image: null,
      exposeNetwork: resolveExpose(),
      hostAlias,
      platform: null,
      extraArgs: [],
      concurrency,
    };
  }

  if (mode === "docker") {
    const rawImage = overrideImage || (typeof dockerObj.image === "string" && dockerObj.image.trim() ? dockerObj.image.trim() : "");
    const image = rawImage ? validateDockerImage(rawImage) : null;
    const rawPlatform = overrides?.platform ?? dockerObj.platform ?? null;
    const platform = rawPlatform ? String(rawPlatform).trim() : null;
    if (platform && !PLATFORM_RE.test(platform)) {
      throw new Error(`Invalid Docker platform: "${rawPlatform}"`);
    }
    const extraArgs = validateDockerExtraArgs(dockerObj.extraArgs === undefined ? [] : dockerObj.extraArgs);
    return {
      mode: "docker",
      wsEndpoint: null,
      image,
      exposeNetwork: resolveExpose(),
      hostAlias,
      platform,
      extraArgs,
      concurrency,
    };
  }

  return {
    mode: "local",
    wsEndpoint: null,
    image: null,
    exposeNetwork: "",
    hostAlias: null,
    platform: null,
    extraArgs: [],
    concurrency,
  };
}

export function rewriteLoopbackUrl(rawUrl, hostAlias) {
  if (!rawUrl || !hostAlias) return rawUrl;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return rawUrl;
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return rawUrl;
  parsed.hostname = hostAlias;
  return parsed.toString();
}

function readPlaywrightPackageVersion(dir) {
  let cur = dir;
  for (let depth = 0; depth < 3; depth++) {
    const pkgFile = path.join(cur, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if ((pkg?.name === "playwright" || pkg?.name === "playwright-core") && typeof pkg.version === "string" && VERSION_RE.test(pkg.version)) {
          return pkg.version;
        }
      } catch {}
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function resolvePlaywrightVersion({ cwd = process.cwd(), playwrightPath = null } = {}) {
  const roots = [];
  const explicit = playwrightPath || process.env.LESTRA_PLAYWRIGHT_PATH || "";
  if (explicit) {
    const resolved = path.isAbsolute(explicit) ? explicit : path.resolve(cwd, explicit);
    const dir = fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? path.dirname(resolved) : resolved;
    const direct = readPlaywrightPackageVersion(dir);
    if (direct) return direct;
    roots.push(dir);
  }
  roots.push(cwd, STUDIO_ROOT);

  for (const dir of roots) {
    try {
      const req = createRequire(path.join(dir, "__pw_ver__.cjs"));
      for (const pkg of ["playwright/package.json", "playwright-core/package.json"]) {
        try {
          const pkgPath = req.resolve(pkg);
          const version = JSON.parse(fs.readFileSync(pkgPath, "utf8"))?.version;
          if (typeof version === "string" && VERSION_RE.test(version)) return version;
        } catch {}
      }
    } catch {}
  }
  return null;
}

export function defaultDockerImageForPlaywright(pwVersion) {
  if (!pwVersion || !VERSION_RE.test(pwVersion)) {
    throw new Error(
      "Could not detect installed Playwright version for default Docker image. " +
      'Pass --docker-image (for example "mcr.microsoft.com/playwright:v1.62.1-noble").'
    );
  }
  return `mcr.microsoft.com/playwright:v${pwVersion}-noble`;
}

export function checkDockerReady({ execFileSyncImpl = execFileSync } = {}) {
  try {
    const out = execFileSyncImpl("docker", ["info", "--format", "{{.ServerVersion}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 8000,
    });
    return { ok: true, serverVersion: String(out || "").trim() };
  } catch (err) {
    const msg = String(err?.stderr || err?.message || err);
    if (err?.code === "ENOENT") {
      throw new Error(
        "Docker CLI not found on PATH. Install Docker Desktop / Colima / OrbStack, " +
        "or omit --docker to use local Playwright capture."
      );
    }
    throw new Error(
      `Docker daemon is not reachable (${msg.trim().split(/\r?\n/)[0] || "unavailable"}). ` +
      "Start Docker Desktop / Colima / OrbStack, or omit --docker for local Playwright capture."
    );
  }
}

function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function mapContainerWsEndpoint(rawWs, localPort) {
  const parsed = new URL(rawWs);
  parsed.hostname = "127.0.0.1";
  parsed.port = String(localPort);
  return parsed.toString();
}

export async function startDockerPlaywrightServer({
  image,
  playwrightVersion = null,
  platform = null,
  extraArgs = [],
  startupTimeoutMs = 90000,
  spawnImpl = spawn,
  execFileSyncImpl = execFileSync,
  execFileImpl = execFile,
  port = null,
} = {}) {
  checkDockerReady({ execFileSyncImpl });
  const resolvedImage = image ? validateDockerImage(image) : defaultDockerImageForPlaywright(playwrightVersion);
  const safeExtraArgs = validateDockerExtraArgs(extraArgs);
  const resolvedPlatform = platform ? String(platform).trim() : null;
  if (resolvedPlatform && !PLATFORM_RE.test(resolvedPlatform)) {
    throw new Error(`Invalid Docker platform: "${platform}"`);
  }
  const pwVer = playwrightVersion && VERSION_RE.test(playwrightVersion) ? playwrightVersion : "";
  const localPort = port || (await findFreeLoopbackPort());
  const containerName = `lestra-studio-vrt-${crypto.randomBytes(6).toString("hex")}`;
  const wsPath = `/${crypto.randomBytes(16).toString("hex")}`;

  const containerCmd = [
    'if [ -x /app/node_modules/.bin/playwright ]; then exec /app/node_modules/.bin/playwright run-server --port 3000 --host 0.0.0.0 --path "$PW_PATH";',
    'elif command -v playwright >/dev/null 2>&1; then exec playwright run-server --port 3000 --host 0.0.0.0 --path "$PW_PATH";',
    'elif [ -n "$PW_VER" ]; then exec npx --yes "playwright@$PW_VER" run-server --port 3000 --host 0.0.0.0 --path "$PW_PATH";',
    'else exec npx --yes playwright run-server --port 3000 --host 0.0.0.0 --path "$PW_PATH"; fi',
  ].join(" ");

  const args = [
    "run", "--rm", "--init", "--ipc=host",
    "--name", containerName,
    "--add-host=host.docker.internal:host-gateway",
    "-p", `127.0.0.1:${localPort}:3000`,
    "-e", `PW_PATH=${wsPath}`,
    ...(resolvedPlatform ? ["--platform", resolvedPlatform] : []),
    ...(pwVer ? ["-e", `PW_VER=${pwVer}`] : []),
    ...safeExtraArgs,
    resolvedImage,
    "sh", "-lc", containerCmd,
  ];

  const child = spawnImpl("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
  let stopped = false;

  const onSigInt = () => handleSignal("SIGINT");
  const onSigTerm = () => handleSignal("SIGTERM");

  function handleSignal(sig) {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    if (!stopped) {
      stopped = true;
      try {
        execFileSyncImpl("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 5000 });
      } catch {}
    }
    if (process.listenerCount(sig) === 0) {
      try { process.kill(process.pid, sig); } catch {}
    }
  }

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    try {
      await new Promise((resolve) => {
        execFileImpl("docker", ["rm", "-f", containerName], { timeout: 10000 }, () => resolve());
      });
    } catch {}
    try {
      if (child && !child.killed && child.exitCode === null) child.kill("SIGTERM");
    } catch {}
  };

  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);

  const wsEndpoint = await new Promise((resolve, reject) => {
    let settled = false;
    let logs = "";
    const cleanupListeners = () => {
      child.stdout?.off?.("data", onData);
      child.stderr?.off?.("data", onData);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      if (err) {
        stop().finally(() => reject(err));
      } else {
        resolve(value);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(
        `Timed out waiting for Playwright server inside Docker image "${resolvedImage}" after ${startupTimeoutMs}ms.` +
        (logs.trim() ? ` Container output: ${logs.trim().slice(-400)}` : "")
      ));
    }, startupTimeoutMs);
    timer.unref?.();

    const onData = (chunk) => {
      const text = String(chunk || "");
      logs = (logs + text).slice(-32768);
      const m = /Listening on (ws:\/\/\S+)\s/i.exec(logs);
      if (m) {
        try {
          finish(null, mapContainerWsEndpoint(m[1], localPort));
        } catch (err) {
          finish(err);
        }
      }
    };

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => finish(new Error(`Failed to spawn docker: ${err?.message || err}`)));
    child.on("exit", (code, signal) => {
      if (!settled) {
        finish(new Error(
          `Docker Playwright server exited early (code=${code ?? "null"}, signal=${signal ?? "none"}) for image "${resolvedImage}".` +
          (logs.trim() ? ` Output: ${logs.trim().slice(-400)}` : "")
        ));
      }
    });
  });

  return {
    mode: "docker",
    image: resolvedImage,
    containerName,
    wsEndpoint,
    stop,
  };
}

function redactWsEndpoint(raw) {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "ws-endpoint";
  }
}

export function redactWsSecrets(text, wsEndpoint) {
  let out = String(text || "");
  if (wsEndpoint) {
    const safeTarget = redactWsEndpoint(wsEndpoint);
    out = out.split(wsEndpoint).join(safeTarget);
    try {
      const parsed = new URL(wsEndpoint);
      const withoutCreds = `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
      out = out.split(withoutCreds).join(safeTarget);
      if (parsed.password) out = out.split(parsed.password).join("[redacted]");
      if (parsed.username) out = out.split(`${parsed.username}:`).join("[redacted]:");
      if (parsed.search) out = out.split(parsed.search).join("");
      if (parsed.pathname && parsed.pathname.length >= 6) {
        out = out.split(parsed.pathname).join("/[redacted]");
      }
    } catch {}
  }
  return out.replace(/\b(wss?:\/\/)([^\s"'`<>]+)/gi, (_m, _proto, rest) => redactWsEndpoint(`${_proto}${rest}`));
}

export async function connectOrLaunchBrowser(launcher, browserName, runtimeSession = {}) {
  const needsRemoteConnect = Boolean(
    runtimeSession?.wsEndpoint ||
    runtimeSession?.mode === "docker" ||
    runtimeSession?.mode === "remote"
  );
  if (needsRemoteConnect && !runtimeSession?.wsEndpoint) {
    throw new Error(`Missing wsEndpoint for ${runtimeSession.mode} capture mode`);
  }
  const wrapConnectError = (err) => {
    const msg = redactWsSecrets(err?.message || err, runtimeSession?.wsEndpoint);
    const safeTarget = redactWsEndpoint(runtimeSession?.wsEndpoint);
    if (/version|mismatch|protocol|incompatible/i.test(msg)) {
      const hint = runtimeSession?.playwrightVersion
        ? `Host Playwright is v${runtimeSession.playwrightVersion}. Use matching image "mcr.microsoft.com/playwright:v${runtimeSession.playwrightVersion}-noble" or pass --playwright-path pointing to the container's Playwright version.`
        : "Ensure the host Playwright package version matches the Docker Playwright server version.";
      return new Error(`Failed to connect to ${browserName} at ${safeTarget}: ${msg}. ${hint}`);
    }
    return new Error(`Failed to connect to ${browserName} at ${safeTarget}: ${msg}`);
  };

  if (typeof launcher === "function") {
    try {
      return await launcher(browserName, runtimeSession);
    } catch (err) {
      if (needsRemoteConnect) throw wrapConnectError(err);
      throw err;
    }
  }
  const browserType = launcher?.[browserName];
  if (needsRemoteConnect) {
    if (!browserType || typeof browserType.connect !== "function") {
      throw new Error(`Browser launcher does not provide "${browserName}.connect()" for remote/Docker capture`);
    }
    const connectOpts = {};
    if (runtimeSession.exposeNetwork) connectOpts.exposeNetwork = runtimeSession.exposeNetwork;
    try {
      return await browserType.connect(runtimeSession.wsEndpoint, connectOpts);
    } catch (err) {
      throw wrapConnectError(err);
    }
  }
  if (!browserType || typeof browserType.launch !== "function") {
    throw new Error(`Browser launcher does not provide "${browserName}.launch()"`);
  }
  return browserType.launch({ headless: true });
}
