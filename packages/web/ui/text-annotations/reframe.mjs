import { applyResultState, applyState, refreshState } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Reframe panel markup shared by the text and script annotation sessions
import { esc, projPath, send, toast, ui } from "../../core/context.mjs";
import { pushUndo, showUndoBar } from "../../core/undo.mjs";
import { ic } from "../icons.mjs";
import { reportAgentNotification } from "../review-cards.mjs";

export function renderReframePanelHtml(rf, { prefix = "rf", showPreviewBox = false } = {}) {
  const hasDeepT3 = Boolean(rf?.sourceThreadId || rf?.callbackUrl);
  if (!rf || rf.status === "loading") {
    return `<div style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--ink-2)">
      <span class="va-rec-dot" style="background:var(--accent)"></span>
      <span>${tr("generating3ContrastingRewrites")}</span>
    </div>
    <div style="display:flex;gap:6px">
      <button type="button" class="btn" id="${prefix}Cancel" style="flex:1;justify-content:center">${tr("cancel")}</button>
    </div>`;
  }
  if (rf.status === "error") {
    const isSourceConflict = rf.errorCode === "REFRAME_SOURCE_CONFLICT";
    return `<div class="alert" style="font-size:12px">${esc(rf.error || tr("couldNotGenerateRewrites"))}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap">
      ${isSourceConflict
        ? `<button type="button" class="btn primary" id="${prefix}ApplyStudioOnly" style="flex:1;justify-content:center">${tr("applyInStudioOnly", { icon: ic("check") })}</button>`
        : `<button type="button" class="btn primary" id="${prefix}Retry" style="flex:1;justify-content:center">${tr("tryAgain", { icon: ic("refresh") })}</button>`}
      ${hasDeepT3 ? `<button type="button" class="btn" id="${prefix}DeepT3" title="${tr("sendPassageToTheOriginalT3Thread")}">${tr("deepT3", { icon: ic("zap") })}</button>` : ""}
      <button type="button" class="btn" id="${prefix}Cancel">${tr("close")}</button>
    </div>`;
  }
  if (rf.status === "clarify") {
    const qs = rf.questions || [];
    const answers = rf.answers || {};
    const firstUnansweredIdx = qs.findIndex((q) => !answers[q.id]);
    const answeredCount = qs.filter((q) => Boolean(answers[q.id])).length;
    return `
      ${rf.reason ? `<div class="rf-rationale">${esc(rf.reason)}</div>` : ""}
      ${qs.map((q, qi) => `
        <div class="rf-q">
          <div class="rf-q-title">${esc(q.prompt)}</div>
          <div class="rf-q-opts">
            ${(q.options || []).map((opt, oi) => {
              const on = answers[q.id] === opt;
              const showKey = qi === (firstUnansweredIdx >= 0 ? firstUnansweredIdx : 0);
              return `<button type="button" class="rf-chip ${on ? "on" : ""}" data-rf-q="${esc(q.id)}" data-rf-opt="${esc(opt)}">${showKey ? `<kbd>${oi + 1}</kbd>` : ""}${esc(opt)}</button>`;
            }).join("")}
          </div>
        </div>
      `).join("")}
      <div style="display:flex;gap:6px;align-items:center;padding-top:2px;flex-wrap:wrap">
        <button type="button" class="btn" id="${prefix}SkipClarify" style="flex:1;justify-content:center">${tr("skipAndGenerate3Rewrites", { icon: ic("sparkles") })}</button>
        ${answeredCount > 0 ? `<button type="button" class="btn primary" id="${prefix}SubmitClarify">${tr("generate", { answeredCount, second: qs.length })}</button>` : ""}
        <button type="button" class="btn" id="${prefix}Cancel">${tr("cancel")}</button>
      </div>`;
  }
  const variants = rf.variants || [];
  const activeIdx = Math.max(0, Math.min(rf.activeIdx || 0, Math.max(0, variants.length - 1)));
  const activeVar = variants[activeIdx] || null;
  const applying = rf.status === "applying";
  return `
    <div class="rf-tabs" role="tablist" aria-label="${tr("reframeVariations")}">
      ${variants.map((v, idx) => {
        const label = esc(v.label || tr("reframeOption", { n: idx + 1 }));
        return `<button type="button" role="tab" aria-selected="${idx === activeIdx}" class="rf-tab ${idx === activeIdx ? "on" : ""}" data-rf-idx="${idx}" title="${label}"><kbd>${idx + 1}</kbd><span class="rf-lbl">${label}</span></button>`;
      }).join("")}
    </div>
    ${showPreviewBox && activeVar ? `<div class="rf-preview-box">${esc(activeVar.text)}</div>` : ""}
    ${activeVar?.rationale ? `<div class="rf-rationale">${esc(activeVar.rationale)}</div>` : ""}
    ${activeVar?.compliance?.ok === false ? `<div class="alert" style="font-size:11.5px">${tr("compliance", { value: activeVar.compliance.violations.map((v) => esc(v.message)).join(" · ") })}</div>` : ""}
    <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
      <button type="button" class="btn primary" id="${prefix}Apply" ${applying || !activeVar ? "disabled" : ""} style="flex:1;justify-content:center">${ic("check")} ${applying ? tr("applying") : tr("apply")}</button>
      <button type="button" class="btn" id="${prefix}Cancel" ${applying ? "disabled" : ""}>${tr("cancel")}</button>
      ${hasDeepT3 ? `<button type="button" class="btn" id="${prefix}DeepT3" title="${tr("escalateThisPassageToTheOriginalT3")}">${ic("zap")} T3</button>` : ""}
    </div>`;
}

const REFRAME_UNDO_MS = 45000; // the server keeps a Reframe undo token this long

export function offerReframeUndo({ projectId, undoId, label = "", appliedToSourceFile = false }) {
  if (!undoId || !projectId) return;
  const message = () => tr("reframeApplied", { first: label ? ` (${label})` : "", second: appliedToSourceFile ? " " + tr("fileUpdated") : "" });
  const entry = pushUndo({
    mode: ui.mode,
    label: message,
    ttlMs: REFRAME_UNDO_MS,
    undo: async () => {
      const res = await send(`/api/projects/${encodeURIComponent(projectId)}/reframe/undo`, "POST", { undoId });
      toast(res.restoredSourceFile ? tr("reframeUndoneTextAndFileRestored") : tr("reframeUndone"));
      await applyResultState(res);
    },
  });
  showUndoBar(entry, message, REFRAME_UNDO_MS);
}

// Reframe actions on a session: request variants, answer clarifying questions, apply or escalate to T3.

export async function requestReframe(session, { answers = [], forceVariants = false } = {}) {
  if (!session.draft?.quote?.exact) return;
  session.restoreBaseDom();
  ui.reframing = true;
  session.recState = "reframe";
  const metaThread = session.reframe?.sourceThreadId || session.sourceMeta?.sourceThreadId || "";
  const metaCb = session.reframe?.callbackUrl || session.sourceMeta?.callbackUrl || "";
  session.reframe = {
    status: "loading",
    runId: null,
    bodyHash: "",
    variants: [],
    activeIdx: 0,
    questions: [],
    answers: {},
    reason: "",
    error: "",
    sourceThreadId: metaThread,
    callbackUrl: metaCb,
  };
  session.renderOverlay();
  try {
    const res = await send(projPath(session.proj, "/reframe"), "POST", {
      targetType: session.targetType,
      targetId: session.targetId,
      quote: session.draft.quote,
      answers,
      forceVariants,
    });
    if (!session.draft || session.recState !== "reframe") return;
    if (res.mode === "clarify") {
      session.reframe = {
        status: "clarify",
        runId: res.runId,
        bodyHash: res.bodyHash || "",
        reason: res.reason || "",
        questions: res.questions || [],
        answers: {},
        variants: [],
        activeIdx: 0,
        error: "",
        sourceThreadId: res.sourceThreadId || metaThread,
        callbackUrl: res.callbackUrl || metaCb,
      };
      session.renderOverlay();
    } else {
      const variants = res.variants || [];
      session.reframe = {
        status: "variants",
        runId: res.runId,
        bodyHash: res.bodyHash || "",
        variants,
        activeIdx: 0,
        questions: [],
        answers: {},
        reason: "",
        error: "",
        sourceThreadId: res.sourceThreadId || metaThread,
        callbackUrl: res.callbackUrl || metaCb,
      };
      if (variants[0]) session.applyInlineDiffPreview(variants[0].text);
      session.renderOverlay();
    }
  } catch (err) {
    if (!session.draft || session.recState !== "reframe") return;
    session.reframe = {
      ...session.reframe,
      status: "error",
      error: err?.message || tr("couldNotGenerateReframe"),
    };
    session.renderOverlay();
  }
}

export function selectReframeVariant(session, idx) {
  if (!session.reframe || session.reframe.status !== "variants") return;
  const v = session.reframe.variants?.[idx];
  if (!v) return;
  session.reframe.activeIdx = idx;
  session.applyInlineDiffPreview(v.text);
  session.renderOverlay();
}

export function submitClarifyAnswers(session) {
  if (!session.reframe || session.reframe.status !== "clarify") return;
  const answers = (session.reframe.questions || [])
    .filter((q) => session.reframe.answers?.[q.id])
    .map((q) => ({ id: q.id, prompt: q.prompt, answer: session.reframe.answers[q.id] }));
  requestReframe(session, { answers, forceVariants: true });
}

export function chooseClarifyOption(session, qId, opt) {
  if (!session.reframe || session.reframe.status !== "clarify") return;
  session.reframe.answers = { ...(session.reframe.answers || {}), [qId]: opt };
  const allAnswered = (session.reframe.questions || []).every((q) => Boolean(session.reframe.answers[q.id]));
  if (allAnswered) {
    submitClarifyAnswers(session);
  } else {
    session.renderOverlay();
  }
}

export async function applyActiveReframe(session, { skipSourceFile = false } = {}) {
  if (!session.draft || !session.reframe || (session.reframe.status !== "variants" && !skipSourceFile)) return;
  const activeVar = session.reframe.variants?.[session.reframe.activeIdx || 0];
  if (!activeVar) return;
  session.reframe.status = "applying";
  session.reframe.error = "";
  session.reframe.errorCode = "";
  session.renderOverlay();
  try {
    const res = await send(projPath(session.proj, "/reframe/apply"), "POST", {
      targetType: session.targetType,
      targetId: session.targetId,
      quote: session.draft.quote,
      replacement: activeVar.text,
      variantLabel: activeVar.label,
      runId: session.reframe.runId,
      expectedBodyHash: session.reframe.bodyHash,
      skipSourceFile,
    });
    ui.reframing = false;
    session.draft = null;
    session.reframe = null;
    session.recState = "idle";
    session.previewMounted = false;
    offerReframeUndo({
      projectId: session.proj.id,
      undoId: res.undoId,
      label: activeVar.label,
      appliedToSourceFile: Boolean(res.appliedToSourceFile),
    });
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  } catch (err) {
    if (!session.reframe) return;
    session.reframe.status = "error";
    session.reframe.error = err?.message || tr("couldNotApplyReframe");
    session.reframe.errorCode = err?.code || "";
    session.restoreBaseDom();
    session.renderOverlay();
  }
}

export async function escalateReframeToT3(session) {
  if (!session.draft || !session.reframe) return;
  try {
    const res = await send(projPath(session.proj, "/notify-agent"), "POST", {
      mode: session.targetType === "reel" ? "reels" : "texts",
      targetId: session.targetId,
      sourceThreadId: session.reframe.sourceThreadId,
      callbackUrl: session.reframe.callbackUrl,
      note: tr("deepReframeRequestedFor", { value: session.draft.quote.exact.slice(0, 220) }),
    });
    await reportAgentNotification(res, {
      delivered: tr("passageSentToT3Thread"),
      copied: tr("reframeSummaryCopiedForT3"),
    });
  } catch (err) {
    toast(err.message || tr("couldNotContactT3"));
  }
}
