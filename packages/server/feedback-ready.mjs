import { agentCallbackTransport } from "../core/config.mjs";
import { buildGlobalFeedbackPreview, commitProjectTurn } from "../core/feedback-turns.mjs";
import { PROJECTS_DIR, loadStudioConfig, newId } from "../core/storage.mjs";
import { callbackTarget, deliver, deliverCommand } from "./notify.mjs";

export { buildGlobalFeedbackPreview };

export async function commitGlobalFeedbackTurn(input, { projectsDir = PROJECTS_DIR, config = loadStudioConfig() } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !["projectIds", "note", "dryRun"].includes(key))) {
    throw Object.assign(new Error("Invalid feedback turn request"), { statusCode: 400 });
  }
  const { projectIds, note: rawNote = "", dryRun = false } = input;
  if (typeof dryRun !== "boolean" || typeof rawNote !== "string" || rawNote.trim().length > 2000) {
    throw Object.assign(new Error("Invalid note or dryRun"), { statusCode: 400 });
  }
  const note = rawNote.trim();
  const preview = buildGlobalFeedbackPreview(projectsDir, config, { projectIds, note, readOnly: dryRun });
  if (dryRun) return { ok: true, dryRun, preview };
  if (!preview.pendingProjects.length) return { ok: true, committed: false, batchId: null, results: [], preview };

  const batchId = newId("batch");
  const committedAt = new Date().toISOString();
  const transport = agentCallbackTransport(config);
  const results = [];
  for (const project of preview.pendingProjects) {
    const { projectId, name: projectName, currentRevision: feedbackRevision, routes, messageText, counts, summary } = project;
    const turnId = newId("turn");
    const metadata = { batchId, turnId, committedAt, projectId, projectName, note };
    const turn = { ...metadata, feedbackRevision, transport, routes, messageText, counts, summary };
    try {
      const committed = await commitProjectTurn(turn, projectsDir, async route => {
        if (transport === "pull") return;
        const payload = {
          event: "studio.feedback_ready", turnId: turn.turnId, batchId: turn.batchId,
          committedAt: turn.committedAt, note: turn.note, ...route,
        };
        if (transport === "webhook") {
          await deliver(callbackTarget(config, []), config.agentCallbackToken, payload);
        } else {
          await deliverCommand(config.agentCallbackCommand, payload, config.agentCallbackTimeoutMs);
        }
      });
      if (committed) results.push({ ...turn, committed, delivered: transport !== "pull" });
    } catch (err) {
      results.push({ ...turn, committed: false, delivered: false, error: err.message });
    }
  }
  const batchIds = [...new Set(results.map(r => r.batchId).filter(Boolean))];
  const effectiveBatchId = batchIds.length === 1 ? batchIds[0]
    : results.some(r => r.batchId === batchId) ? batchId : null;
  const effectiveMessageText = results.length ? results.map(r => r.messageText).filter(Boolean).join("\n\n") : preview.messageText;
  return { ok: results.every(r => !r.error), committed: results.some(r => r.committed), batchId: effectiveBatchId,
    transport, results, preview, messageText: effectiveMessageText };
}
