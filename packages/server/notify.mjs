import { buildStudioUrls } from "../core/storage.mjs";
import { listAnnotations } from "../core/annotations.mjs";
import { loadBundle, setBundleLifecycle } from "../core/bundles.mjs";
import { listReels, updateReelStatus } from "../core/reels.mjs";
import { listTexts, setTextLifecycle } from "../core/texts.mjs";
import { sendJson } from "./http.mjs";

export function callbackTarget(config, hints) {
  const url = config.agentCallbackUrl && new URL(config.agentCallbackUrl);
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

export async function notifyAgent(res, projectId, body, { projectsDir, config, state }) {
  const mode = body.mode || "design";
  if (!["design", "texts", "reels"].includes(mode)) throw new Error("Invalid feedback mode");
  const reviewId = String(body.reviewId || body.bundleId || "").trim();
  const targetId = String(body.targetId || "").trim();
  const id = mode === "design" ? reviewId : targetId;
  const target = mode === "design" ? loadBundle(projectId, id, projectsDir)
    : (mode === "texts" ? listTexts : listReels)(projectId, projectsDir).find(item => item.id === id);
  if (!target) return sendJson(res, 404, { ok: false, error: "Review target not found" });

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
    event: "studio.review_submitted", projectId, mode, reviewId: reviewId || null, targetId: targetId || null,
    sourceThreadId: body.sourceThreadId || target.sourceThreadId || null, summary, note, urls,
    feedbackCommand, messageText, sentAt: new Date().toISOString(),
  };

  const confirmed = body.clipboardConfirmed === true;
  const transport = config.agentCallbackUrl && !confirmed ? "webhook" : "clipboard";
  const result = { mode: transport, transport, messageText, payload };
  let url;
  try {
    url = callbackTarget(config, [body.callbackUrl, target.callbackUrl]);
  } catch {
    return sendJson(res, 400, { ...result, ok: false, delivered: false, error: "Untrusted callback URL", state: state.buildFullState() });
  }
  if (transport === "webhook") {
    try {
      await deliver(url, config.agentCallbackToken, payload);
    } catch (error) {
      return sendJson(res, 200, {
        ...result, ok: false, delivered: false, error: error.message, deliveryError: error.message, state: state.buildFullState(),
      });
    }
  }
  const delivered = confirmed || transport === "webhook";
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
