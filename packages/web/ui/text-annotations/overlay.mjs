import { applyState, ensureLiveSync, flushPendingStateAfterVoice, refreshState } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Paints a session's overlay: note underlines and badges, the draft popover, note cards and the Reframe panel.
import {
  apiUrl, esc, fmtSec, getDraft, projPath, registerDraftBaseline, req, send, toast, ui,
} from "../../core/context.mjs";
import { ic } from "../icons.mjs";
import { pickAudioMime } from "../voice.mjs";
import { vaBuildTextIndex, vaExpandToSentence, vaResolveQuote, vaUtf8ToBase64 } from "./anchors.mjs";
import {
  applyActiveReframe, chooseClarifyOption, escalateReframeToT3, renderReframePanelHtml, requestReframe,
  selectReframeVariant, submitClarifyAnswers,
} from "./reframe.mjs";

export function renderOverlay(session) {
  const index = vaBuildTextIndex(session.rootEl);
  const parts = [];

  const notePositions = [];
  if (!session.previewMounted) {
    for (const ann of session.annotations) {
      if (!ann.quote?.exact) continue;
      const range = vaResolveQuote(session.rootEl, ann.quote, index);
      if (!range) continue;
      const rects = session.relRects(range);
      if (!rects.length) continue;
      const isDone = ann.status === "resolved";
      const isHi = session.hiAnnId === ann.id || session.activeAnn?.ann?.id === ann.id;
      for (const r of rects) {
        parts.push(`<div class="va-ul ${isDone ? "done" : ""} ${isHi ? "hi" : ""}" style="left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px"></div>`);
      }
      const last = rects[rects.length - 1];
      notePositions.push({ ann, top: rects[0].top, left: last.left + last.width * 0.5, bottom: last.top + last.height, isDone, isHi });
      parts.push(`<button type="button" class="va-badge ${isDone ? "done" : ""}" data-va-open="${esc(ann.id)}" style="left:${last.left + last.width}px;top:${last.top + last.height * 0.5}px" title="${esc(ann.text.slice(0, 90))}" aria-label="${tr("openVoiceNote")}">${ic("mic")}</button>`);
    }
  }
  notePositions.sort((a, b) => a.top - b.top);
  const noteMapEl = session.rootEl.parentElement?.querySelector(".doc-notemap");
  if (noteMapEl) {
    const totalH = Math.max(1, session.rootEl.offsetHeight || session.rootEl.scrollHeight || 1);
    noteMapEl.innerHTML = notePositions.map((np) => {
      const pct = Math.max(1, Math.min(99, (np.top / totalH) * 100));
      return `<button type="button" class="doc-notemap-tick ${np.isDone ? "done" : ""} ${np.isHi ? "active" : ""}" data-notemap-ann="${esc(np.ann.id)}" style="top:${pct.toFixed(2)}%" title="${esc(np.ann.text.slice(0, 90))}" aria-label="${tr("goToAnchoredNote")}"></button>`;
    }).join("");
    noteMapEl.querySelectorAll("[data-notemap-ann]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const hit = notePositions.find((x) => x.ann.id === btn.dataset.notemapAnn);
        if (!hit) return;
        session.hiAnnId = hit.ann.id;
        session.activeAnn = { ann: hit.ann, anchor: { left: hit.left, top: hit.bottom } };
        session.draft = null;
        renderOverlay(session);
        session.layerEl.querySelector(`[data-va-open="${CSS.escape(hit.ann.id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      };
    });
  }

  if (session.hoverTarget && !session.draft && !session.activeAnn) {
    parts.push(`<button type="button" class="va-hover-mic" id="vaHoverBtn" style="left:${session.hoverTarget.anchor.left}px;top:${session.hoverTarget.anchor.top}px" title="${tr("addAVoiceCommentOrReframeThis")}">${ic("mic")}</button>`);
  }

  if (session.draft) {
    const qShort = session.draft.quote.exact.length > 95 ? session.draft.quote.exact.slice(0, 95) + "…" : session.draft.quote.exact;
    const isWide = session.recState === "reframe";
    let bodyHtml = "";
    if (session.recState === "reframe") {
      bodyHtml = renderReframePanelHtml(session.reframe, { prefix: "vaRf", showPreviewBox: !session.previewMounted });
    } else if (session.recState === "recording") {
      bodyHtml = `
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;color:var(--red);font-weight:500">
          <span style="display:inline-flex;align-items:center;gap:6px"><span class="va-rec-dot"></span>${tr("recordingVoice")}</span>
          <span class="mono" id="vaRecClock">${fmtSec(session.recElapsed)}</span>
        </div>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn bad" id="vaStopSave" style="flex:1;justify-content:center">${tr("stopAndSave")}</button>
          <button type="button" class="btn" id="vaCancelRec">${tr("cancel")}</button>
        </div>`;
    } else if (session.recState === "uploading") {
      bodyHtml = `<div class="muted" style="font-size:12px">${tr("savingAudioAndTranscribingOnTheMac")}</div>`;
    } else if (session.recState === "text") {
      const vaKey = `va:${session.proj.id}::${session.targetType}::${session.targetId}::${session.draft.quote.exact.slice(0, 60)}`;
      const vaBaseline = session.vaLive.created ? session.vaLive.lastSavedText : "";
      registerDraftBaseline(vaKey, vaBaseline);
      const vaVal = getDraft(vaKey) ?? vaBaseline;
      bodyHtml = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span class="lbl" style="margin:0">${tr("anchoredNote")}</span>
          <span id="vaNoteSaveState" class="save-state">${session.vaLive.created ? tr("saved") : tr("autoSaveActive")}</span>
        </div>
        <textarea id="vaTextNote" data-draft-key="${esc(vaKey)}" class="field" placeholder="${tr("writeTheNoteSavesAsYouType")}">${esc(vaVal)}</textarea>
        <div style="display:flex;gap:6px">
          <button type="button" class="btn" id="vaDoneText" style="flex:1;justify-content:center">${tr("doneWithIcon", { icon: ic("check") })}</button>
          <button type="button" class="btn" id="vaBackVoice" title="${tr("recordVoice")}">${ic("mic")}</button>
        </div>`;
    } else {
      const isSingleWord = !session.draft.blockMeta && !/\s/.test(session.draft.quote.exact.trim());
      const rfReady = Boolean(ui.state?.reframeConfigured);
      const bm = session.draft.blockMeta;
      const scopeHtml = bm && bm.sentCount > 1
        ? `<div class="doc-scope-seg" role="group" aria-label="${tr("selectionScope")}">
             <button type="button" id="vaScopeSent" class="${bm.scope === "sentence" ? "on" : ""}" title="${tr("selectSentenceOnlyP")}">${bm.sentStartIdx !== bm.sentEndIdx ? tr("sentences") : tr("sentence")}</button>
             <button type="button" id="vaScopePara" class="${bm.scope === "paragraph" ? "on" : ""}" title="${tr("selectEntireParagraphP")}">${tr("paragraph")}</button>
           </div>`
        : "";
      bodyHtml = `
        ${scopeHtml}
        <div style="display:flex;gap:6px;align-items:center">
          ${rfReady
            ? `<button type="button" class="btn primary" id="vaStartReframe" style="flex:1;justify-content:center" title="${tr("generate3InlineRewritesWithoutAPrompt")}">${ic("sparkles")} Reframe <kbd>R</kbd></button>
               <button type="button" class="btn" id="vaStartRec" title="${tr("recordAVoiceComment")}">${tr("voiceWithIcon", { icon: ic("mic") })}</button>`
            : `<button type="button" class="btn primary" id="vaStartRec" style="flex:1;justify-content:center">${tr("recordVoiceWithIcon", { icon: ic("mic") })}</button>
               <button type="button" class="btn" id="vaStartReframe" title="${tr("configureReframeurlOrReframecommandForInlineReframe")}">${ic("sparkles")} Reframe</button>`}
          <button type="button" class="btn" id="vaModeText" title="${tr("typeANote")}">${ic("pencil")}</button>
        </div>
        ${isSingleWord ? `<button type="button" class="link" id="vaExpandSentence" style="align-self:flex-start;font-size:11.5px">${tr("expandToTheWholeSentence")}</button>` : ""}`;
    }
    parts.push(`<div class="va-pop ${isWide ? "rf-wide" : ""}" data-va-ui="true" style="${session.clampPopoverPos(session.draft.anchor, isWide)}">
      <div style="display:flex;align-items:flex-start;gap:8px">
        <div class="va-pop-quote" style="flex:1">“${esc(qShort)}”</div>
        <button type="button" class="icon-btn" id="vaCloseDraft" style="width:24px;height:24px" aria-label="${tr("close")}">${ic("x")}</button>
      </div>
      ${bodyHtml}
    </div>`);
  }

  if (session.activeAnn) {
    const a = session.activeAnn.ann;
    const audioUrl = a.audioFile ? apiUrl(`/media/${encodeURIComponent(session.proj.id)}/annotations-audio/${encodeURIComponent(a.audioFile)}`) : "";
    parts.push(`<div class="va-pop" data-va-ui="true" style="${session.clampPopoverPos(session.activeAnn.anchor)}">
      <div style="display:flex;align-items:center;gap:6px">
        <span class="chip"><span class="dot ${a.status === "resolved" ? "approved" : "needs_changes"}"></span>${a.status === "resolved" ? tr("resolvedNote") : tr("openNoteState")}</span>
        <span class="muted" style="font-size:11px">${a.source === "voice" ? tr("voice") : tr("text")}</span>
        <span style="flex:1"></span>
        <button type="button" class="icon-btn" id="vaCloseCard" style="width:24px;height:24px" aria-label="${tr("close")}">${ic("x")}</button>
      </div>
      <div class="va-pop-quote">“${esc(a.quote?.exact || "")}”</div>
      <div style="font-size:13px;line-height:1.5;white-space:pre-wrap">${esc(a.text)}</div>
      ${audioUrl ? `<audio controls preload="metadata" src="${audioUrl}" style="width:100%;height:32px"></audio>` : ""}
      <div style="display:flex;gap:6px;align-items:center;border-top:1px solid var(--line);padding-top:8px">
        ${a.status === "open" ? `<button type="button" class="btn ok" id="vaCardResolve">${tr("resolveWithIcon", { icon: ic("check") })}</button>` : ""}
        ${!a.promotedToTaste ? `<button type="button" class="btn" id="vaCardPromote" title="${tr("makeItARule")}">${tr("ruleWithIcon", { icon: ic("bookmark") })}</button>` : `<span style="color:var(--green);font-size:11.5px">${tr("ruleSaved")}</span>`}
        <span style="flex:1"></span>
        <button type="button" class="btn bad" id="vaCardDelete" title="${tr("delete")}">${ic("trash")}</button>
      </div>
    </div>`);
  }

  session.layerEl.innerHTML = parts.join("");

  session.layerEl.querySelectorAll("[data-va-open]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const ann = session.annotations.find((x) => x.id === btn.dataset.vaOpen);
      if (!ann) return;
      session.draft = null;
      session.hoverTarget = null;
      session.activeAnn = { ann, anchor: { left: parseFloat(btn.style.left), top: parseFloat(btn.style.top) + 12 } };
      renderOverlay(session);
    };
  });

  const hoverBtn = document.getElementById("vaHoverBtn");
  if (hoverBtn) {
    hoverBtn.onmousedown = (ev) => ev.preventDefault();
    hoverBtn.onclick = (ev) => {
      ev.stopPropagation();
      if (!session.hoverTarget) return;
      session.draft = { quote: session.hoverTarget.quote, anchor: { left: session.hoverTarget.anchor.left, top: session.hoverTarget.anchor.top + 10 } };
      session.hoverTarget = null;
      session.recState = "idle";
      renderOverlay(session);
    };
  }

  document.getElementById("vaCloseDraft")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.closeDraftAndRestore();
  });
  document.getElementById("vaScopeSent")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!session.draft?.blockMeta) return;
    session.selectBlockOrSentences(session.draft.blockMeta.blockIdx, {
      scope: "sentence",
      sentStartIdx: session.draft.blockMeta.sentStartIdx,
      sentEndIdx: session.draft.blockMeta.sentEndIdx,
    });
  });
  document.getElementById("vaScopePara")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!session.draft?.blockMeta) return;
    session.selectBlockOrSentences(session.draft.blockMeta.blockIdx, {
      scope: "paragraph",
      sentStartIdx: session.draft.blockMeta.sentStartIdx,
      sentEndIdx: session.draft.blockMeta.sentEndIdx,
    });
  });
  document.getElementById("vaStartReframe")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    requestReframe(session);
  });
  document.getElementById("vaRfCancel")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.closeDraftAndRestore();
  });
  document.getElementById("vaRfRetry")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    requestReframe(session, { forceVariants: true });
  });
  document.getElementById("vaRfApplyStudioOnly")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    applyActiveReframe(session, { skipSourceFile: true });
  });
  document.getElementById("vaRfSkipClarify")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    requestReframe(session, { forceVariants: true });
  });
  document.getElementById("vaRfSubmitClarify")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    submitClarifyAnswers(session);
  });
  document.getElementById("vaRfApply")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    applyActiveReframe(session);
  });
  document.getElementById("vaRfDeepT3")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    escalateReframeToT3(session);
  });
  session.layerEl.querySelectorAll("[data-rf-idx]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      selectReframeVariant(session, Number(btn.dataset.rfIdx));
    };
  });
  session.layerEl.querySelectorAll("[data-rf-q]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      chooseClarifyOption(session, btn.dataset.rfQ, btn.dataset.rfOpt);
    };
  });
  document.getElementById("vaExpandSentence")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (!session.draft) return;
    const expanded = vaExpandToSentence(session.rootEl, session.draft.quote);
    if (expanded) {
      const rects = session.relRects(expanded.range);
      const last = rects[rects.length - 1];
      session.draft = { quote: expanded.quote, anchor: last ? { left: last.left + last.width * 0.5, top: last.top + last.height } : session.draft.anchor };
      renderOverlay(session);
    }
  });
  document.getElementById("vaModeText")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.resetVaLive();
    session.recState = "text";
    ui.vaNoteEditing = true;
    renderOverlay(session);
    document.getElementById("vaTextNote")?.focus();
  });
  document.getElementById("vaBackVoice")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.flushVaTextNote();
    session.resetVaLive();
    session.recState = "idle";
    ui.vaNoteEditing = false;
    renderOverlay(session);
    flushPendingStateAfterVoice();
  });
  document.getElementById("vaDoneText")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.closeDraftAndRestore();
  });
  const vaNoteTa = document.getElementById("vaTextNote");
  if (vaNoteTa) {
    vaNoteTa.addEventListener("input", (ev) => {
      session.vaLive.dirty = true;
      session.setVaNoteSaveState("saving", tr("saving"));
      clearTimeout(session.vaLive.timer);
      const val = ev.target.value;
      session.vaLive.timer = setTimeout(() => {
        session.vaLive.timer = null;
        session.persistVaTextNote(val);
      }, 450);
    });
    vaNoteTa.addEventListener("blur", () => session.flushVaTextNote());
    vaNoteTa.addEventListener("keydown", (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter" && !ev.shiftKey && !ev.altKey) {
        ev.preventDefault();
        ev.stopPropagation();
        session.closeDraftAndRestore();
      }
    });
  }

  document.getElementById("vaStartRec")?.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!session.draft) return;
    if (ui.rec?.active || ui.rec?.starting) {
      toast(tr("voiceRecordingAlreadyInProgress"));
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast(tr("microphoneUnavailableInThisBrowserUseText"));
      session.recState = "text";
      renderOverlay(session);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!session.draft || !document.contains(session.rootEl) || ui.rec?.active || ui.rec?.starting) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const mimeType = pickAudioMime();
      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks = [];
      let cancelled = false;
      session.recStartedAt = Date.now();
      session.recElapsed = 0;
      ui.recording = true;
      session.recState = "recording";
      mr.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        clearInterval(session.recTimer);
        session.recTimer = null;
        if (cancelled || !session.draft) {
          ui.recording = false;
          session.recObj = null;
          flushPendingStateAfterVoice();
          return;
        }
        const durationMs = Date.now() - session.recStartedAt;
        const actualMime = mr.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(chunks, { type: actualMime });
        session.recState = "uploading";
        renderOverlay(session);
        try {
          if (ui.mode === "texts") {
            ui.pinnedInFilter.texts = { projId: session.proj.id, key: `${session.targetType === "reel" ? "reel" : "text"}:${session.targetId}` };
          }
          const metaHeader = vaUtf8ToBase64(JSON.stringify({ targetType: session.targetType, targetId: session.targetId, quote: session.draft.quote, durationMs }));
          const r = await fetch(apiUrl(projPath(session.proj, "/annotations/voice")), {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": actualMime, "X-Annotation-Meta": metaHeader },
            body: blob,
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
          ui.recording = false;
          session.recObj = null;
          session.draft = null;
          session.recState = "idle";
          toast(data.transcribed ? tr("anchoredVoiceNote") : tr("anchoredAudioTranscriptionPending"));
          if (data.state) applyState(data.state, { force: true });
          else await refreshState();
          ensureLiveSync(false);
        } catch (err) {
          ui.recording = false;
          session.recObj = null;
          session.recState = "idle";
          toast(tr("couldNotSaveVoiceNote", { value: err.message || tr("networkError") }));
          renderOverlay(session);
          ensureLiveSync(false);
        }
      };
      session.recObj = {
        stream,
        stopAndSave: () => { if (mr.state !== "inactive") mr.stop(); },
        cancel: () => { cancelled = true; if (mr.state !== "inactive") mr.stop(); },
      };
      session.recTimer = setInterval(() => {
        session.recElapsed = Math.floor((Date.now() - session.recStartedAt) / 1000);
        const ck = document.getElementById("vaRecClock");
        if (ck) ck.textContent = fmtSec(session.recElapsed);
      }, 500);
      mr.start(250);
      renderOverlay(session);
      session.onStartVoice?.();
    } catch (err) {
      ui.recording = false;
      toast(tr("microphoneBlocked", { value: err?.name || tr("checkPermissions") }));
    }
  });

  document.getElementById("vaStopSave")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.recObj?.stopAndSave();
  });
  document.getElementById("vaCancelRec")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.recObj?.cancel();
    session.draft = null;
    session.recState = "idle";
    renderOverlay(session);
  });

  document.getElementById("vaCloseCard")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    session.activeAnn = null;
    renderOverlay(session);
  });
  document.getElementById("vaCardResolve")?.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!session.activeAnn) return;
    const res = await send(projPath(session.proj, `/annotations/${encodeURIComponent(session.activeAnn.ann.id)}`), "PATCH", { status: "resolved" });
    session.activeAnn = null;
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  });
  document.getElementById("vaCardPromote")?.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!session.activeAnn) return;
    const res = await send(projPath(session.proj, `/annotations/${encodeURIComponent(session.activeAnn.ann.id)}`), "PATCH", { promoteToTaste: true });
    toast(tr("nowAProjectRule"));
    session.activeAnn = null;
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  });
  document.getElementById("vaCardDelete")?.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    if (!session.activeAnn) return;
    const res = await req(projPath(session.proj, `/annotations/${encodeURIComponent(session.activeAnn.ann.id)}`), { method: "DELETE" });
    session.activeAnn = null;
    toast(tr("noteRemoved"));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  });
}
