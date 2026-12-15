import { ensureLiveSync, flushPendingStateAfterVoice } from "../core/runtime.mjs";
import { getLang, t as tr } from "../core/i18n.mjs";
// Voice dictation (iPad Safari + Mac + Android): MediaRecorder -> local STT (/api/voice/transcribe).
// Avoids the Web Speech API, which fails silently on iPadOS.
import { apiUrl, fmtSec, toast, ui } from "../core/context.mjs";

export function pickAudioMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  const prefs = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  return prefs.find((m) => MediaRecorder.isTypeSupported(m)) || "";
}

let activeVoiceUi = null;
let voiceSessionSeq = 0;

function applyActiveVoiceUi() {
  if (!activeVoiceUi) return;
  const { btnId, mirrorIds, phase, label, origHtml } = activeVoiceUi;
  const btn = btnId ? document.getElementById(btnId) : null;
  const isRec = phase === "recording";
  const isTranscribing = phase === "transcribing";
  if (btn) {
    if (!btn.dataset.origHtml && origHtml) btn.dataset.origHtml = origHtml;
    btn.classList.toggle("rec", isRec);
    btn.disabled = isTranscribing;
    if (label) btn.textContent = label;
  }
  for (const id of mirrorIds) {
    const m = document.getElementById(id);
    if (m) m.classList.toggle("rec", isRec);
  }
}

export function syncActiveVoiceUi() {
  applyActiveVoiceUi();
}

export function startVoiceDictation(onResult, btnEl, { mirrorBtns = [], onRecordingStarted = null, shouldStart = null } = {}) {
  if (ui.rec?.active || ui.rec?.starting) {
    toast(tr("voiceRecordingAlreadyInProgress"));
    return;
  }
  if (activeVoiceUi?.phase === "transcribing") {
    toast(tr("transcribing"));
    return;
  }
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }

  const sessionId = ++voiceSessionSeq;
  const btnId = btnEl?.id || "";
  const mirrorIds = mirrorBtns.map((m) => m?.id || "").filter(Boolean);
  const origHtml = btnEl?.innerHTML || "";
  const isCurrentSession = () => activeVoiceUi?.sessionId === sessionId;
  const getLiveBtn = () => (btnEl && document.contains(btnEl) ? btnEl : (btnId ? document.getElementById(btnId) : null));
  const syncMirrors = (active) => {
    const seen = new Set();
    for (const m of mirrorBtns) {
      if (m && document.contains(m)) {
        m.classList.toggle("rec", active);
        if (m.id) seen.add(m.id);
      }
    }
    for (const id of mirrorIds) {
      if (seen.has(id)) continue;
      document.getElementById(id)?.classList.toggle("rec", active);
    }
  };

  if (navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined") {
    navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      if (sessionId !== voiceSessionSeq || ui.rec?.active || ui.rec?.starting || (shouldStart && !shouldStart())) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const mimeType = pickAudioMime();
      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks = [];
      let recSec = 0;
      let recClock = null;
      mr.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      mr.onstop = async () => {
        clearInterval(recClock);
        stream.getTracks().forEach((t) => t.stop());
        if (isCurrentSession()) {
          ui.recognition = null;
          activeVoiceUi.phase = "transcribing";
          activeVoiceUi.label = tr("transcribing");
          syncMirrors(false);
        }
        const actualMime = mr.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(chunks, { type: actualMime });
        const curBtn = getLiveBtn();
        if (curBtn && isCurrentSession()) {
          curBtn.classList.remove("rec");
          curBtn.textContent = tr("transcribing");
          curBtn.disabled = true;
        }
        toast(tr("transcribingAudioOnTheMac"));
        let handled = false;
        try {
          const r = await fetch(apiUrl("/api/voice/transcribe"), {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": actualMime },
            body: blob,
          });
          const data = await r.json().catch(() => ({}));
          if (r.ok && data.text) {
            if (isCurrentSession()) ui.recording = false;
            handled = true;
            await Promise.resolve(onResult(data.text, "voice"));
          } else {
            toast(data.error || tr("couldNotUnderstandTheAudioTryAgain"));
          }
        } catch (err) {
          toast(tr("voiceError", { value: err.message || tr("networkError") }));
        } finally {
          clearInterval(recClock);
          if (isCurrentSession()) {
            ui.recording = false;
            activeVoiceUi = null;
            syncMirrors(false);
            const doneBtn = getLiveBtn();
            if (doneBtn) {
              doneBtn.disabled = false;
              doneBtn.classList.remove("rec");
              const restoreHtml = doneBtn.dataset.origHtml || origHtml;
              if (restoreHtml) {
                doneBtn.innerHTML = restoreHtml;
                delete doneBtn.dataset.origHtml;
              }
            }
          }
          if (!handled) flushPendingStateAfterVoice();
          else ui.pendingState = null;
          ensureLiveSync(false);
        }
      };
      mr.start(250);
      ui.recording = true;
      ui.recognition = { stop: () => { if (mr.state !== "inactive") mr.stop(); } };
      activeVoiceUi = { sessionId, btnId, mirrorIds, phase: "recording", label: tr("stop0000"), origHtml };
      syncMirrors(true);
      const liveBtn = getLiveBtn();
      if (liveBtn) {
        liveBtn.dataset.origHtml = origHtml || liveBtn.innerHTML;
        liveBtn.classList.add("rec");
        liveBtn.textContent = tr("stop0000");
        recClock = setInterval(() => {
          recSec += 1;
          const lbl = tr("stopTime", { value: fmtSec(recSec) });
          if (isCurrentSession()) activeVoiceUi.label = lbl;
          const curBtn = getLiveBtn();
          if (curBtn && curBtn.classList.contains("rec") && isCurrentSession()) {
            curBtn.textContent = lbl;
          }
        }, 1000);
      }
      toast(tr("recordingVoicePressGMOrStop"));
      onRecordingStarted?.();
    }).catch((err) => {
      if (isCurrentSession() || sessionId === voiceSessionSeq) {
        ui.recording = false;
        ui.recognition = null;
        if (isCurrentSession()) activeVoiceUi = null;
        syncMirrors(false);
      }
      toast(tr("microphoneBlocked", { value: err?.name || tr("checkPermissionsInSafari") }));
    });
    return;
  }

  // Fallback legado apenas se MediaRecorder não existir
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    toast(tr("microphoneUnavailableTypeNote"));
    return;
  }
  const rec = new SR();
  rec.lang = getLang();
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  ui.recording = true;
  ui.recognition = rec;
  activeVoiceUi = { sessionId, btnId, mirrorIds, phase: "recording", label: "", origHtml };
  getLiveBtn()?.classList.add("rec");
  syncMirrors(true);
  toast(tr("listening"));
  let startedNotified = false;
  rec.onstart = () => {
    if (shouldStart && !shouldStart()) {
      try { rec.stop(); } catch {}
      return;
    }
    if (!startedNotified && isCurrentSession()) {
      startedNotified = true;
      onRecordingStarted?.();
    }
  };
  rec.onresult = async (ev) => {
    const text = ev.results?.[0]?.[0]?.transcript?.trim();
    if (isCurrentSession()) ui.recording = false;
    if (text) {
      try { await Promise.resolve(onResult(text, "voice")); }
      catch (err) { toast(tr("couldNotSaveNote", { value: err.message || tr("networkError") })); }
    }
  };
  rec.onerror = (ev) => toast(tr("voiceStatus", { value: ev.error || tr("notCaptured") }));
  rec.onend = () => {
    if (isCurrentSession()) {
      ui.recording = false;
      ui.recognition = null;
      activeVoiceUi = null;
      getLiveBtn()?.classList.remove("rec");
      syncMirrors(false);
    }
    flushPendingStateAfterVoice();
  };
  rec.start();
}
