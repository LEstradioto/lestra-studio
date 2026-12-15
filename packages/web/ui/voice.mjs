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

export function startVoiceDictation(onResult, btnEl, { mirrorBtns = [] } = {}) {
  if (ui.rec?.active || ui.rec?.starting) {
    toast(tr("voiceRecordingAlreadyInProgress"));
    return;
  }
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
    return;
  }

  const syncMirrors = (active) => {
    for (const m of mirrorBtns) {
      if (m && document.contains(m)) m.classList.toggle("rec", active);
    }
  };

  if (navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined") {
    navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      const mimeType = pickAudioMime();
      const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      const chunks = [];
      let recSec = 0;
      let recClock = null;
      ui.recording = true;
      syncMirrors(true);
      if (btnEl) {
        btnEl.dataset.origHtml = btnEl.innerHTML;
        btnEl.classList.add("rec");
        btnEl.textContent = tr("stop0000");
        recClock = setInterval(() => {
          recSec += 1;
          if (btnEl && document.contains(btnEl) && btnEl.classList.contains("rec")) {
            btnEl.textContent = tr("stopTime", { value: fmtSec(recSec) });
          }
        }, 1000);
      }
      toast(tr("recordingVoicePressGMOrStop"));
      mr.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      mr.onstop = async () => {
        clearInterval(recClock);
        stream.getTracks().forEach((t) => t.stop());
        ui.recognition = null;
        syncMirrors(false);
        const actualMime = mr.mimeType || mimeType || "audio/mp4";
        const blob = new Blob(chunks, { type: actualMime });
        if (btnEl) {
          btnEl.classList.remove("rec");
          btnEl.textContent = tr("transcribing");
          btnEl.disabled = true;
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
            ui.recording = false;
            handled = true;
            await Promise.resolve(onResult(data.text, "voice"));
          } else {
            toast(data.error || tr("couldNotUnderstandTheAudioTryAgain"));
          }
        } catch (err) {
          toast(tr("voiceError", { value: err.message || tr("networkError") }));
        } finally {
          clearInterval(recClock);
          ui.recording = false;
          syncMirrors(false);
          if (btnEl && document.contains(btnEl)) {
            btnEl.disabled = false;
            btnEl.classList.remove("rec");
            if (btnEl.dataset.origHtml) {
              btnEl.innerHTML = btnEl.dataset.origHtml;
              delete btnEl.dataset.origHtml;
            }
          }
          if (!handled) flushPendingStateAfterVoice();
          else ui.pendingState = null;
          ensureLiveSync(false);
        }
      };
      ui.recognition = { stop: () => { if (mr.state !== "inactive") mr.stop(); } };
      mr.start(250);
    }).catch((err) => {
      ui.recording = false;
      ui.recognition = null;
      syncMirrors(false);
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
  btnEl?.classList.add("rec");
  toast(tr("listening"));
  rec.onresult = async (ev) => {
    const text = ev.results?.[0]?.[0]?.transcript?.trim();
    ui.recording = false;
    if (text) {
      try { await Promise.resolve(onResult(text, "voice")); }
      catch (err) { toast(tr("couldNotSaveNote", { value: err.message || tr("networkError") })); }
    }
  };
  rec.onerror = (ev) => toast(tr("voiceStatus", { value: ev.error || tr("notCaptured") }));
  rec.onend = () => { ui.recording = false; ui.recognition = null; btnEl?.classList.remove("rec"); flushPendingStateAfterVoice(); };
  rec.start();
}
