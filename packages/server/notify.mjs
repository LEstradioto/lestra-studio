import { spawn } from "node:child_process";
import { tokenizeCommand } from "../core/command.mjs";
import { agentCallbackTransport, clampCallbackTimeoutMs } from "../core/config.mjs";
import { buildStudioUrls } from "../core/storage.mjs";
import { listAnnotations } from "../core/annotations.mjs";
import { loadBundle, setBundleLifecycle } from "../core/bundles.mjs";
import { loadProject } from "../core/projects.mjs";
import { resolveProjectThread } from "../core/portfolio.mjs";
import { listReels, updateReelStatus } from "../core/reels.mjs";
import { listTexts, setTextLifecycle } from "../core/texts.mjs";
import { sendJson } from "./http.mjs";

const MAX_OUTPUT_BYTES = 8192;

export function callbackTarget(config, hints) {
  const rawUrl = String(config?.agentCallbackUrl || "").trim();
  const url = rawUrl && new URL(rawUrl);
  if (url && (!["http:", "https:"].includes(url.protocol) || url.username || url.password)) {
    throw new Error("Invalid agent callback configuration");
  }
  for (const hint of hints) {
    if (hint && (!url || new URL(hint).origin !== url.origin)) throw new Error("Untrusted callback origin");
  }
  // Even a same-origin hint cannot choose which endpoint receives the token.
  return url;
}

export async function deliver(url, token, payload) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, {
    method: "POST", headers, body: JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
}

function sanitizeOutput(buf) {
  const clean = buf.toString("utf8").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > 240 ? clean.slice(0, 237) + "..." : clean;
}

function terminateTree(child, signal) {
  if (process.platform !== "win32" && Number.isInteger(child.pid) && child.pid > 0) {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  try { child.kill(signal); } catch {}
}

function trimThread(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function deliverCommand(commandStr, payload, timeoutMs = 25000) {
  const argv = tokenizeCommand(commandStr, "agentCallbackCommand");
  if (!argv.length) throw new Error("Invalid agent callback configuration");
  const [bin, ...args] = argv;
  const limitMs = clampCallbackTimeoutMs(timeoutMs);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
      env: { ...process.env },
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let settleTimer = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (settleTimer) clearTimeout(settleTimer);
    };

    const failTimeout = () => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateTree(child, "SIGKILL");
      reject(new Error(`Callback command timed out (${Math.max(1, Math.round(limitMs / 1000))}s)`));
    };

    const timer = setTimeout(() => {
      if (settled || timedOut) return;
      timedOut = true;
      terminateTree(child, "SIGTERM");
      killTimer = setTimeout(() => {
        terminateTree(child, "SIGKILL");
        // Guarantee promise settles even if a descendant re-opened a descriptor.
        settleTimer = setTimeout(failTimeout, 250);
        settleTimer.unref?.();
      }, 500);
      killTimer.unref?.();
    }, limitMs);

    child.stdout.on("data", (chunk) => {
      if (outBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - outBytes);
      outChunks.push(slice);
      outBytes += slice.length;
    });
    child.stderr.on("data", (chunk) => {
      if (errBytes >= MAX_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_OUTPUT_BYTES - errBytes);
      errChunks.push(slice);
      errBytes += slice.length;
    });
    child.stdin.on("error", () => {});

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Could not run callback command (${bin}): ${err.message}`));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        cleanup();
        return resolve();
      }
      if (timedOut) return failTimeout();
      settled = true;
      cleanup();
      const detail = sanitizeOutput(Buffer.concat(errChunks)) || sanitizeOutput(Buffer.concat(outChunks));
      const status = code !== null ? `exit ${code}` : `signal ${signal || "unknown"}`;
      reject(new Error(`Callback command failed (${status}${detail ? `: ${detail}` : ""})`));
    });

    try {
      child.stdin.end(JSON.stringify(payload) + "\n");
    } catch {}
  });
}

export async function notifyAgent(res, projectId, body, { projectsDir, config, state }) {
  const mode = body.mode || "design";
  if (!["design", "texts", "reels"].includes(mode)) throw new Error("Invalid feedback mode");
  const reviewId = String(body.reviewId || body.bundleId || "").trim();
  const targetId = String(body.targetId || "").trim();
  const id = mode === "design" ? reviewId : targetId;
  const target = mode === "design" ? loadBundle(projectId, id, projectsDir)
    : (mode === "texts" ? listTexts : listReels)(projectId, projectsDir).find(item => item.id === id);
  if (!target) return sendJson(res, 404, { ok: false, error: "Review target not found" });

  const project = loadProject(projectId, projectsDir);
  const defaultThread = resolveProjectThread(project || projectId, config);
  const designItem = mode === "design" && targetId ? target.items?.find(i => i.id === targetId) : null;
  const note = String(body.note || "").trim();
  const urls = buildStudioUrls({
    project: projectId, mode, ...(mode === "design" ? { review: id, item: targetId }
      : mode === "texts" ? { text: "text:" + id } : { reel: id }),
  }, config);
  const notes = listAnnotations(projectId, { status: "open" }, projectsDir)
    .filter(a => mode === "design" ? a.bundleId === id : a.targetId === id);
  const counts = target.counts;
  const details = mode === "design"
    ? `${counts.approved} approved, ${counts.needsChanges} need changes, ${counts.rejected} rejected, ${counts.pending} pending`
    : target.status || target.decision;
  const summary = `${target.title} (${id}) · ${details} · ${notes.length} open notes`;
  const feedbackCommand = `node bin/studio.mjs feedback --project ${projectId} --json`;
  const messageText = [`[Lestra Studio] ${summary}`, note, urls.local, urls.public, feedbackCommand].filter(Boolean).join("\n");
  const payload = {
    event: "studio.review_submitted", projectId, projectName: project?.name || projectId, mode,
    reviewId: reviewId || null, targetId: targetId || null,
    sourceThreadId: trimThread(body.sourceThreadId) || trimThread(designItem?.sourceThreadId) ||
      trimThread(target.sourceThreadId) || defaultThread.threadId || null,
    summary, note, urls, feedbackCommand, messageText, sentAt: new Date().toISOString(),
  };

  const confirmed = body.clipboardConfirmed === true;
  const configuredTransport = agentCallbackTransport(config);
  const transport = !confirmed && configuredTransport !== "pull" ? configuredTransport : "clipboard";
  const result = { mode: transport, transport, messageText, payload };
  let url;
  try {
    url = callbackTarget(config, [body.callbackUrl, target.callbackUrl]);
  } catch {
    return sendJson(res, 400, { ...result, ok: false, delivered: false, error: "Untrusted callback URL", state: state.buildFullState() });
  }
  if (transport === "webhook" || transport === "command") {
    try {
      if (transport === "webhook") await deliver(url, config.agentCallbackToken, payload);
      else await deliverCommand(config.agentCallbackCommand, payload, config.agentCallbackTimeoutMs);
    } catch (error) {
      return sendJson(res, 200, {
        ...result, ok: false, delivered: false, error: error.message, deliveryError: error.message, state: state.buildFullState(),
      });
    }
  }
  const delivered = confirmed || transport === "webhook" || transport === "command";
  if (delivered) {
    const lastNotifiedAt = new Date().toISOString();
    if (mode === "reels") updateReelStatus(projectId, id, { lastNotifiedAt }, projectsDir);
    else {
      const submit = mode === "design" ? setBundleLifecycle : setTextLifecycle;
      submit(projectId, id, { state: "submitted", lastNotifiedAt }, projectsDir);
    }
  }
  return sendJson(res, 200, { ...result, ok: true, delivered,
    state: delivered ? state.broadcast("agent_notified") : state.buildFullState() });
}
