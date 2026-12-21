import { newId } from "../core/storage.mjs";
import {
  appendTasteRule, checkCompliance, loadProject, readProjectGuideDocs, readProjectStyleGuides,
  updateProjectStyleGuides
} from "../core/projects.mjs";
import { setReelSeen, updateReelStatus, upsertReel } from "../core/reels.mjs";
import {
  archiveBundle, cleanupProjectBundles, listArchivedBundles, loadBundleItemDetail, saveBundleDecision,
  saveBundleGroupDecision, saveBundleBatchDecision, setBundleItemSeen, setBundleLifecycle, unarchiveBundle
} from "../core/bundles.mjs";
import { addAnnotation, deleteAnnotation, restoreDeletedAnnotation, resolveAnnotation, saveAnnotationAudio } from "../core/annotations.mjs";
import { createRecording, deleteRecording, getRecording, listRecordings, patchRecording } from "../core/recordings.mjs";
import { getProjectHistory, recordProjectActivity, restoreHistoryItem } from "../core/history.mjs";
import { settleProject } from "../core/settle.mjs";
import { cleanupResolvedTexts, deleteText, setTextLifecycle, setTextSeen, updateTextDecision, upsertText } from "../core/texts.mjs";
import { applyReframe, generateReframe, undoReframe } from "../core/reframe.mjs";
import { loadCanvasLayout, patchCanvasLayout } from "../core/canvas-layout.mjs";
import { sendJson, readJsonBody, readBody } from "./http.mjs";
import { audioExtFromMime } from "./stt.mjs";
import {
  checkpointRecordingRoute, finalizeRecordingRoute, uploadRecording, uploadRecordingChunk,
} from "./upload.mjs";
import { notifyAgent } from "./notify.mjs";
import { deliveryRoute, feedbackReadyRoute } from "./reel-review.mjs";

export async function projectRoute(req, res, url, projectId, sub, context) {
  const { projectsDir, config, reframeProvider, renderDraft, transcribeAudioBuffer, state } = context;
  const { currentRecordingSettings, broadcast: broadcastAll, renderingJobs, buildFullState } = state;
  const broadcast = (reason, opts = {}) => broadcastAll(reason, { projectId, ...opts });
  const proj = loadProject(projectId, projectsDir);
  if (!proj) return sendJson(res, 404, { error: `Project not found: ${projectId}` });

  function activity(kind, label, target, { restoreKind, restoreId, meta } = {}) {
    const { targetType, targetId, mode, bundleId, itemId } = target;
    recordProjectActivity(projectId, {
      kind, label, targetType, targetId, mode, bundleId, itemId: itemId || (targetType === "bundle_item" ? targetId : null),
      canRestore: Boolean(restoreKind && restoreId), restoreKind, restoreId, meta,
    }, projectsDir);
  }
  if (req.method === "GET" && sub === "/history") {
    return sendJson(res, 200, { ok: true, ...getProjectHistory(projectId, projectsDir) });
  }
  if (req.method === "POST" && sub === "/history/restore") {
    const restored = restoreHistoryItem(projectId, await readJsonBody(req), projectsDir);
    return sendJson(res, 200, { ok: true, restored, state: broadcast("history_restored") });
  }
  // Spatial Canvas: positions and board-only ink. Review data keeps its own routes.
  if (sub === "/canvas-layout" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, layout: loadCanvasLayout(projectId, projectsDir) });
  }
  if (sub === "/canvas-layout" && req.method === "PATCH") {
    const layout = patchCanvasLayout(projectId, await readJsonBody(req), projectsDir);
    return sendJson(res, 200, { ok: true, layout, state: broadcast("canvas_layout_updated") });
  }
  if (req.method === "POST" && sub === "/seen") {
    const { targetType, targetId, bundleId, unread = false } = await readJsonBody(req);
    if (typeof targetId !== "string" || !targetId.trim() || typeof unread !== "boolean") {
      return sendJson(res, 400, { error: "Expected a targetId and optional boolean unread" });
    }
    if (targetType === "bundle_item") {
      if (typeof bundleId !== "string" || !bundleId.trim()) return sendJson(res, 400, { error: "Missing bundleId" });
      setBundleItemSeen(projectId, bundleId, targetId, unread, projectsDir);
    } else if (targetType === "reel") {
      setReelSeen(projectId, targetId, unread, projectsDir);
    } else if (targetType === "text_doc") {
      setTextSeen(projectId, targetId, unread, projectsDir);
    } else {
      return sendJson(res, 400, { error: "Invalid targetType" });
    }
    return sendJson(res, 200, { ok: true, state: broadcast("item_seen_updated") });
  }
  if (sub === "/recordings" && req.method === "GET") {
    return sendJson(res, 200, { recordings: listRecordings(projectId, Object.fromEntries(url.searchParams), projectsDir) });
  }
  if (sub === "/recordings" && req.method === "POST") {
    const body = await readJsonBody(req, 80 * 1024 * 1024);
    const recording = createRecording(projectId, body, projectsDir, currentRecordingSettings());
    if (recording.inProgress) {
      return sendJson(res, 201, { ok: true, recording, state: broadcast("recording_started") });
    }
    const { agentPacket } = getRecording(projectId, recording.id, projectsDir);
    activity("recording_created", "Recording created", recording);
    return sendJson(res, 201, { ok: true, recording, agentPacket, state: broadcast("recording_created") });
  }
  const rec = /^\/recordings\/([^/]+)(\/media\/chunk|\/media|\/checkpoint|\/finalize)?$/.exec(sub);
  if (rec) {
    const id = decodeURIComponent(rec[1]);
    const action = rec[2] || "";
    if (action === "/media/chunk" && req.method === "POST") return await uploadRecordingChunk(req, res, projectId, id, context);
    if (action === "/media" && req.method === "POST") return await uploadRecording(req, res, projectId, id, context);
    if (action === "/checkpoint" && req.method === "POST") return await checkpointRecordingRoute(req, res, projectId, id, context);
    if (action === "/finalize" && req.method === "POST") return await finalizeRecordingRoute(req, res, projectId, id, context);
    if (!action && req.method === "GET") {
      const { meta, agentPacket } = getRecording(projectId, id, projectsDir);
      return sendJson(res, 200, { ok: true, recording: meta, meta, agentPacket });
    }
    if (!action && req.method === "PATCH") {
      const patch = await readJsonBody(req);
      const recording = patchRecording(projectId, id, patch, projectsDir, { agentVariant: currentRecordingSettings().recordingAgentVariant });
      if (recording.status === "resolved" && recording.projectId === projectId) activity("recording_resolved", "Recording resolved", recording, { restoreKind: "recording", restoreId: id });
      return sendJson(res, 200, { ok: true, recording, state: broadcast("recording_updated") });
    }
    if (!action && req.method === "DELETE") {
      deleteRecording(projectId, id, projectsDir);
      activity("recording_deleted", "Recording deleted", { targetType: "recording", targetId: id });
      return sendJson(res, 200, { ok: true, id, state: broadcast("recording_deleted") });
    }
  }

  // Reels
  function reelStatus(reel) {
    activity("reel_status", `Video · ${reel.status}`, { targetType: "reel", targetId: reel.id }, {
      ...(reel.status === "discarded" && { restoreKind: "reel", restoreId: reel.id }),
      meta: { status: reel.status },
    });
  }
  if (req.method === "POST" && sub === "/reels") {
    const body = await readJsonBody(req);
    const reel = upsertReel(projectId, body, projectsDir);
    if (body.status) reelStatus(reel);
    const state = broadcast("reel_upserted");
    return sendJson(res, 201, { ok: true, reel, state });
  }
  const mReelPatch = /^\/reels\/([^/]+)$/.exec(sub);
  if (req.method === "PATCH" && mReelPatch) {
    const reelId = decodeURIComponent(mReelPatch[1]);
    const body = await readJsonBody(req);
    const reel = updateReelStatus(projectId, reelId, body, projectsDir);
    if (body.status) reelStatus(reel);
    const state = broadcast("reel_updated");
    return sendJson(res, 200, { ok: true, reel, state });
  }
  const mReelReady = /^\/reels\/([^/]+)\/feedback-ready$/.exec(sub);
  if (req.method === "POST" && mReelReady) {
    return feedbackReadyRoute(res, projectId, decodeURIComponent(mReelReady[1]), await readJsonBody(req), context);
  }
  const mReelDelivery = /^\/reels\/([^/]+)\/delivery$/.exec(sub);
  if (["GET", "HEAD"].includes(req.method) && mReelDelivery) {
    return await deliveryRoute(req, res, url, projectId, decodeURIComponent(mReelDelivery[1]), context);
  }
  const mReelRender = /^\/reels\/([^/]+)\/render-draft$/.exec(sub);
  if (req.method === "POST" && mReelRender) {
    const reelId = decodeURIComponent(mReelRender[1]);
    const jobKey = `${projectId}/${reelId}`;
    if (renderingJobs.get(jobKey)?.status === "rendering") {
      return sendJson(res, 202, { ok: true, status: "already_rendering", state: buildFullState() });
    }
    const job = { startedAt: new Date().toISOString(), status: "rendering" };
    renderingJobs.set(jobKey, job);
    const state = broadcast("render_started");
    void (async () => {
      try {
        const render = renderDraft ?? (await import("../video-engine/render-draft.mjs")).renderReelDraft;
        await render(projectId, reelId, { rootDir: projectsDir, config });
        renderingJobs.delete(jobKey);
      } catch (error) {
        job.status = "failed";
        job.error = String(error?.message || "Draft rendering failed").slice(0, 1200);
      }
      broadcast("render_finished");
    })();
    return sendJson(res, 202, { ok: true, status: "rendering", jobKey, state });
  }

  // Design bundles
  if (req.method === "GET" && sub === "/bundles/archived") {
    const archived = listArchivedBundles(projectId, projectsDir).map(({ dir, ...rest }) => rest);
    return sendJson(res, 200, { ok: true, archived });
  }
  const mBundleItemDetail = /^\/bundles\/([^/]+)\/items\/([^/]+)\/detail$/.exec(sub);
  if (req.method === "GET" && mBundleItemDetail) {
    const bundleId = decodeURIComponent(mBundleItemDetail[1]);
    const itemId = decodeURIComponent(mBundleItemDetail[2]);
    const detail = loadBundleItemDetail(projectId, bundleId, itemId, projectsDir);
    if (!detail) return sendJson(res, 404, { error: "Bundle item not found" });
    return sendJson(res, 200, { ok: true, bundleId, ...detail });
  }
  const mBundleArchive = /^\/bundles\/([^/]+)\/archive$/.exec(sub);
  if (req.method === "POST" && mBundleArchive) {
    const bundleId = decodeURIComponent(mBundleArchive[1]);
    const body = await readJsonBody(req);
    const { dir, ...archived } = archiveBundle(projectId, bundleId, { reason: body.reason || "" }, projectsDir);
    activity("bundle_archived", "Review archived", { targetType: "bundle", targetId: bundleId, bundleId },
      { restoreKind: "bundle", restoreId: bundleId });
    const state = broadcast("bundle_archived");
    return sendJson(res, 200, { ok: true, archived, state });
  }
  const mBundleUnarchive = /^\/bundles\/([^/]+)\/unarchive$/.exec(sub);
  if (req.method === "POST" && mBundleUnarchive) {
    const bundleId = decodeURIComponent(mBundleUnarchive[1]);
    const { dir, ...bundle } = unarchiveBundle(projectId, bundleId, projectsDir);
    activity("bundle_unarchived", "Review restored", { targetType: "bundle", targetId: bundleId, bundleId });
    const state = broadcast("bundle_unarchived");
    return sendJson(res, 200, { ok: true, bundle, state });
  }
  const mBundleLifecycle = /^\/bundles\/([^/]+)\/lifecycle$/.exec(sub);
  if (req.method === "POST" && mBundleLifecycle) {
    const bundleId = decodeURIComponent(mBundleLifecycle[1]);
    const body = await readJsonBody(req);
    const updated = setBundleLifecycle(projectId, bundleId, body, projectsDir);
    const state = broadcast("bundle_lifecycle");
    return sendJson(res, 200, { ok: true, lifecycle: updated.lifecycle, state });
  }
  const mBatchDec = /^\/bundles\/([^/]+)\/batch-decision$/.exec(sub);
  if (req.method === "POST" && mBatchDec) {
    try {
      const bundleId = decodeURIComponent(mBatchDec[1]);
      const result = saveBundleBatchDecision(projectId, bundleId, await readJsonBody(req), projectsDir, {
        mirrorLegacyDecisions: config.mirrorLegacyDecisions,
      });
      activity("bundle_batch_decision", "Batch decision", { targetType: "bundle", targetId: bundleId, bundleId },
        { meta: { batchKind: result.batchKind, status: result.status, count: result.updatedIds.length } });
      return sendJson(res, 200, { ...result, state: broadcast("bundle_batch_decision") });
    } catch (err) {
      const { code, staleItemIds, changedItemIds, invalidItemIds } = err;
      return sendJson(res, err.statusCode || 400, {
        ok: false, error: err.message, code, staleItemIds, changedItemIds, invalidItemIds,
      });
    }
  }
  const mGroupDec = /^\/bundles\/([^/]+)\/group-decision$/.exec(sub);
  if (req.method === "POST" && mGroupDec) {
    try {
      const bundleId = decodeURIComponent(mGroupDec[1]);
      const body = await readJsonBody(req);
      const { bundle, ...result } = saveBundleGroupDecision(projectId, bundleId, body, projectsDir, {
        mirrorLegacyDecisions: config.mirrorLegacyDecisions,
      });
      activity("group_decision", "Group decision", { targetType: "bundle", targetId: bundleId, bundleId },
        { meta: { groupId: result.groupId, status: result.status || "restore" } });
      return sendJson(res, 200, { ok: true, ...result, state: broadcast("bundle_group_decision") });
    } catch (err) {
      const { code, staleItemIds, changedItemIds, invalidItemIds } = err;
      return sendJson(res, err.statusCode || 400, {
        ok: false, error: err.message, code, staleItemIds, changedItemIds, invalidItemIds,
      });
    }
  }
  const mBundleDec = /^\/bundles\/([^/]+)\/decision$/.exec(sub);
  if (req.method === "POST" && mBundleDec) {
    const bundleId = decodeURIComponent(mBundleDec[1]);
    let updated;
    try {
      const body = await readJsonBody(req);
      updated = saveBundleDecision(projectId, bundleId, body.itemId, body, projectsDir, {
        mirrorLegacyDecisions: config.mirrorLegacyDecisions,
      });
      activity("decision", "Design decision", { targetType: "bundle_item", targetId: body.itemId, bundleId },
        { meta: { status: body.status } });
    } catch (err) {
      return sendJson(res, err.statusCode || 400, {
        ok: false, error: err.message, code: err.code || "INVALID_DECISION",
      });
    }
    const state = broadcast("bundle_decision");
    return sendJson(res, 200, { ok: true, counts: updated.counts, technicalPolishApproved: updated.technicalPolishApproved, state });
  }

  // Annotations (voice/text + timestamps + spatial pins + text quote anchors)
  if (req.method === "POST" && sub === "/annotations") {
    // A 4 MiB frame takes over 5 MiB in base64, before the surrounding JSON.
    const body = await readJsonBody(req, 8 * 1024 * 1024);
    const ann = addAnnotation(projectId, body, projectsDir);
    activity("annotation_added", "Annotation added", ann);
    const state = broadcast("annotation_added");
    return sendJson(res, 201, { ok: true, annotation: ann, state });
  }
  if (req.method === "POST" && sub === "/annotations/voice") {
    const audioBuf = await readBody(req, 20 * 1024 * 1024);
    if (!audioBuf.length) return sendJson(res, 400, { ok: false, error: "Empty audio" });
    const rawMeta = String(req.headers["x-annotation-meta"] || "");
    let meta = {};
    if (rawMeta) {
      try {
        meta = JSON.parse(Buffer.from(rawMeta, "base64").toString("utf8"));
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid annotation metadata" });
      }
    }
    const annId = newId("ann");
    const rawMime = String(req.headers["content-type"] || "audio/mp4").split(";")[0].trim().toLowerCase() || "audio/mp4";
    const ext = audioExtFromMime(rawMime);
    const audioFile = saveAnnotationAudio(projectId, annId, audioBuf, ext, projectsDir);
    const stt = await transcribeAudioBuffer(audioBuf, rawMime);
    const text = stt.ok && stt.text ? stt.text : "(Audio saved · transcription unavailable)";
    const ann = addAnnotation(
      projectId,
      {
        id: annId,
        targetType: meta.targetType || "text_doc",
        targetId: meta.targetId || "",
        bundleId: meta.bundleId || null,
        timeSec: meta.timeSec,
        pin: meta.pin || null,
        quote: meta.quote || null,
        text,
        source: "voice",
        audioFile,
        audioMime: rawMime,
        durationMs: meta.durationMs,
        provider: stt.provider,
      },
      projectsDir
    );
    activity("annotation_added", "Annotation added", ann);
    const state = broadcast("annotation_added");
    return sendJson(res, 201, { ok: true, transcribed: stt.ok, annotation: ann, state });
  }
  const restore = /^\/annotations\/([^/]+)\/restore$/.exec(sub);
  if (req.method === "POST" && restore) {
    const out = restoreDeletedAnnotation(projectId, decodeURIComponent(restore[1]), projectsDir);
    const state = broadcast("annotation_restored");
    return sendJson(res, 200, { ok: true, ...out, state });
  }
  const mAnnPatch = /^\/annotations\/([^/]+)$/.exec(sub);
  if (req.method === "PATCH" && mAnnPatch) {
    const annId = decodeURIComponent(mAnnPatch[1]);
    const body = await readJsonBody(req);
    const ann = resolveAnnotation(projectId, annId, body, projectsDir);
    if (ann.status === "resolved" && (body.status || (body.text === undefined && body.timeSec === undefined))) {
      activity("annotation_resolved", "Annotation resolved", ann, { restoreKind: "annotation", restoreId: annId });
    }
    if (body.promoteToTaste) activity("rule_promoted", "Annotation promoted to rule", ann);
    const state = broadcast("annotation_updated");
    return sendJson(res, 200, { ok: true, annotation: ann, state });
  }
  if (req.method === "DELETE" && mAnnPatch) {
    const annId = decodeURIComponent(mAnnPatch[1]);
    const out = deleteAnnotation(projectId, annId, projectsDir, { strokeOnly: url.searchParams.has("strokeOnly") });
    activity("annotation_deleted", "Annotation deleted", { targetType: "annotation", targetId: annId });
    const state = broadcast("annotation_deleted");
    return sendJson(res, 200, { ok: true, ...out, state });
  }

  // Texts (copy, scripts, articles for text-anchored voice annotations)
  if (req.method === "POST" && sub === "/texts") {
    const body = await readJsonBody(req);
    const doc = upsertText(projectId, body, projectsDir);
    const state = broadcast("text_upserted");
    return sendJson(res, 201, { ok: true, text: doc, state });
  }
  const mTextLifecycle = /^\/texts\/([^/]+)\/lifecycle$/.exec(sub);
  if (req.method === "POST" && mTextLifecycle) {
    const textId = decodeURIComponent(mTextLifecycle[1]);
    const body = await readJsonBody(req);
    const doc = setTextLifecycle(projectId, textId, body, projectsDir);
    const state = broadcast("text_lifecycle");
    return sendJson(res, 200, { ok: true, text: doc, state });
  }
  const mTextDel = /^\/texts\/([^/]+)$/.exec(sub);
  if (req.method === "PATCH" && mTextDel) {
    const textId = decodeURIComponent(mTextDel[1]);
    const body = await readJsonBody(req);
    const doc = updateTextDecision(projectId, textId, body, projectsDir);
    if (body.decision !== undefined) {
      const lblMap = { approved: "Text approved", needs_changes: "Text needs changes", rejected: "Text rejected", pending: "Text decision reopened" };
      activity("text_decision", `${lblMap[doc.decision] || "Text updated"}: ${doc.title || textId}`, { targetType: "text_doc", targetId: textId }, {
        canRestore: doc.decision === "rejected",
        restoreKind: doc.decision === "rejected" ? "text" : null,
        restoreId: doc.decision === "rejected" ? textId : null,
        meta: { decision: doc.decision },
      });
    }
    const state = broadcast("text_updated");
    return sendJson(res, 200, { ok: true, text: doc, state });
  }
  if (req.method === "DELETE" && mTextDel) {
    const textId = decodeURIComponent(mTextDel[1]);
    const out = deleteText(projectId, textId, projectsDir);
    const state = broadcast("text_deleted");
    return sendJson(res, 200, { ok: true, ...out, state });
  }

  if (req.method === "GET" && sub === "/guide-docs") {
    return sendJson(res, 200, { ok: true, guideDocs: readProjectGuideDocs(projectId, projectsDir) });
  }
  if (req.method === "POST" && sub === "/settle") {
    const result = settleProject(projectId, await readJsonBody(req), projectsDir, currentRecordingSettings());
    if (!result.dryRun) {
      const { bundlesArchived, reelsArchived, textsArchived, recordingsArchived } = result;
      activity("settle", "Project settled", { targetType: "project", targetId: projectId },
        { meta: { bundlesArchived, reelsArchived, textsArchived, recordingsArchived } });
    }
    const state = result.dryRun ? buildFullState() : broadcast("project_settled");
    return sendJson(res, 200, { ...result, state });
  }

  // Style guides (hybrid: project.json styleGuides + taste-rules.md)
  if (req.method === "GET" && sub === "/style-guides") {
    const styleGuides = readProjectStyleGuides(projectId, projectsDir);
    return sendJson(res, 200, { ok: true, styleGuides });
  }
  if (req.method === "PUT" && sub === "/style-guides") {
    const body = await readJsonBody(req);
    const updated = updateProjectStyleGuides(projectId, body.styleGuides || [], projectsDir);
    const state = broadcast("style_guides_updated");
    return sendJson(res, 200, { ok: true, styleGuides: updated.styleGuides, state });
  }

  // Lifecycle cleanup (archives ONLY resolved items; never touches open/submitted/taste/project/styleGuides)
  if (req.method === "POST" && sub === "/cleanup") {
    const body = await readJsonBody(req);
    const dryRun = Boolean(body.dryRun);
    const keepMedia = Boolean(body.keepMedia);
    const bRes = cleanupProjectBundles(projectId, { dryRun, keepMedia }, projectsDir);
    const tRes = cleanupResolvedTexts(projectId, { dryRun }, projectsDir);
    const state = dryRun ? buildFullState() : broadcast("project_cleanup");
    return sendJson(res, 200, { ok: true, ...bRes, ...tRes, state });
  }

  if (req.method === "POST" && sub === "/notify-agent") {
    return notifyAgent(res, projectId, await readJsonBody(req), context);
  }

  // Taste rules + compliance check
  if (req.method === "POST" && sub === "/taste") {
    const body = await readJsonBody(req);
    const updated = appendTasteRule(projectId, body.rule, projectsDir);
    const state = broadcast("taste_added");
    return sendJson(res, 201, { ok: true, tasteRules: updated.tasteRules, state });
  }
  if (req.method === "POST" && sub === "/compliance-check") {
    const body = await readJsonBody(req);
    return sendJson(res, 200, checkCompliance(proj, body.text || ""));
  }

  // Reframe
  if (req.method === "POST" && sub === "/reframe") {
    const body = await readJsonBody(req);
    const result = await generateReframe(projectId, body, {
      config,
      provider: reframeProvider,
      rootDir: projectsDir,
    });
    return sendJson(res, 200, result);
  }
  if (req.method === "POST" && sub === "/reframe/apply") {
    const body = await readJsonBody(req);
    const result = applyReframe(projectId, body, projectsDir);
    activity("reframe_applied", "Reframe applied", result);
    const state = broadcast("reframe_applied");
    return sendJson(res, 200, { ...result, state });
  }
  if (req.method === "POST" && sub === "/reframe/undo") {
    const body = await readJsonBody(req);
    const result = undoReframe(projectId, body.undoId, projectsDir);
    activity("reframe_undone", "Reframe undone", result);
    const state = broadcast("reframe_undone");
    return sendJson(res, 200, { ...result, state });
  }
  return sendJson(res, 404, { error: "Project route not found" });
}
