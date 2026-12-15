import { applyState, flushPendingStateAfterVoice, refreshState, renderAll } from "../core/runtime.mjs";
import {
  attachContextTelemetry, detachIframeTelemetry, detachReelVideoTelemetry, onDocPointerDown, onDocPointerMove,
  onDocPointerUp,
} from "./recorder/telemetry.mjs";
import { session, setSession, compactContextSnapshot, pushEvent } from "./recorder/session.mjs";
import { t as tr } from "../core/i18n.mjs";
// Review recorder session: start (stage, region or screen), the compositor loop, voice activity, stop and upload.
// Its parts live in recorder/: capture, compositor, telemetry, hud (telestrator + HUD), cards and the context registry.
import { announce, apiUrl, currentProject, fmtSec, safeSet, send, toast, ui } from "../core/context.mjs";
import { pushUndo, showUndoBar } from "../core/undo.mjs";
import {
  acquireDisplayStream, acquireMicrophone, normalizeUploadMime, pickAudioOnlyMime, pickVideoMime,
} from "./recorder/capture.mjs";
import { deleteRecordingById, detailCache, invalidateRecordingDetail } from "./recorder/cards.mjs";
import {
  COMPOSITOR_FPS, COMPOSITOR_MAX_EDGE, captureAnnotatedKeyframe, drawStageMediaToCanvas,
  drawStrokesAndRipplesOnCanvas, resolveMediaRect,
} from "./recorder/compositor.mjs";
import { getActiveRecContext } from "./recorder/context.mjs";
import { hudEl, reattachRecorderUi, rippleBoxEl, svgEl, syncHudControls } from "./recorder/hud.mjs";
import { createRecordingStream } from "./recorder/stream.mjs";
import { canUseDisplayMedia, resolveRecDefaultScope, setToolsOpen } from "./tool-rail.mjs";

const MAX_DURATION_SEC = 7200; // 2:00:00 safety ceiling (streamed to disk)
const WARN_DURATION_SEC = 5400; // 1:30:00 amber timer
const MAX_RECORDING_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB disk safety ceiling
const MIN_DURATION_MS = 1000; // <1s discarded
const SILENCE_WARN_MS = 5000;
const SPEECH_ON_RMS = 0.018;
const SPEECH_OFF_RMS = 0.012;
const SPEECH_END_SILENCE_MS = 900;

export async function startRecording({ scope } = {}) {
  if (ui.rec.active || ui.rec.starting) return false;
  ui.rec.starting = true;
  try {
    return await startRecordingInner({ scope });
  } finally {
    ui.rec.starting = false;
    flushPendingStateAfterVoice();
  }
}

async function startRecordingInner({ scope } = {}) {
  if (ui.recording && ui.recognition) {
    ui.recognition.stop();
  }
  setToolsOpen(false);

  const proj = currentProject() || (ui.state?.projects || [])[0] || null;
  if (!proj) {
    toast(tr("createOrSelectAProjectBeforeRecording"));
    return false;
  }
  const ctx = getActiveRecContext();
  if (!ctx) {
    toast(tr("recordingStartHint"));
    return false;
  }

  const chosenScope = scope === "screen" && canUseDisplayMedia()
    ? "screen"
    : scope === "stage"
      ? "stage"
      : resolveRecDefaultScope();

  let displayStream = null;
  let compositorCanvas = null;
  let videoStream = null;
  let effectiveScope = chosenScope;

  // 1. Acquire video capture stream according to scope & asset type
  if (chosenScope === "screen") {
    const res = await acquireDisplayStream({ preferCurrentTab: false });
    if (res.cancelled) return false; // Clean silent return to idle!
    displayStream = res.stream;
  } else if (ctx.assetType === "image" || ctx.assetType === "video" || ctx.assetType === "project") {
    // Zero-permission offscreen canvas compositor (works in Design, Vídeos, HQ and Guide, seamlessly tracking navigation)
    const mr = resolveMediaRect(ctx);
    const baseW = mr?.width || 1280;
    const baseH = mr?.height || 720;
    const scale = Math.min(1, COMPOSITOR_MAX_EDGE / Math.max(baseW, baseH, 1));
    compositorCanvas = document.createElement("canvas");
    compositorCanvas.width = Math.max(2, Math.floor((baseW * scale) / 2) * 2);
    compositorCanvas.height = Math.max(2, Math.floor((baseH * scale) / 2) * 2);
    if (typeof compositorCanvas.captureStream === "function") {
      videoStream = compositorCanvas.captureStream(COMPOSITOR_FPS);
    }
  } else {
    // html_preview or text_doc in stage scope: try Region Capture, fallback smoothly to audio/telemetry
    if (canUseDisplayMedia()) {
      const res = await acquireDisplayStream({ preferCurrentTab: true, cropEl: ctx.stageEl });
      if (res.cancelled) return false; // Clean silent return to idle!
      displayStream = res.stream;
    }
  }

  // 2. Acquire microphone (graceful fallback if denied)
  const micStream = await acquireMicrophone();
  const micTracks = micStream ? micStream.getAudioTracks() : [];
  const noMic = micTracks.length === 0;
  if (noMic) {
    toast(tr("microphoneUnavailableRecordingWithoutAudio"));
  }

  // Build combined MediaStream
  const videoTracks = [
    ...(displayStream ? displayStream.getVideoTracks() : []),
    ...(videoStream ? videoStream.getVideoTracks() : []),
  ];
  const hasVideo = videoTracks.length > 0;
  const hasAudio = micTracks.length > 0;
  if (!hasVideo && !hasAudio) {
    effectiveScope = "telemetry_only";
  }

  let displayVideoEl = null;
  if (displayStream) {
    displayVideoEl = document.createElement("video");
    displayVideoEl.muted = true;
    displayVideoEl.playsInline = true;
    displayVideoEl.srcObject = displayStream;
    displayVideoEl.play().catch(() => {});
  }

  // Setup MediaRecorder if we have video or audio tracks
  let mediaRecorder = null;
  let chunkBytes = 0;
  let byteLimitTriggered = false;
  let chosenMime = "";
  let activeStreamRef = null;
  const triggerSizeLimit = () => {
    if (byteLimitTriggered) return;
    byteLimitTriggered = true;
    toast(tr("sizeLimitReachedSavingRecording"));
    stopRecording({ discardShort: false, reason: "size-limit" });
  };
  if ((hasVideo || hasAudio) && typeof MediaRecorder !== "undefined") {
    const combined = new MediaStream([...videoTracks, ...micTracks]);
    chosenMime = hasVideo ? pickVideoMime() : pickAudioOnlyMime();
    const recOpts = {
      ...(chosenMime ? { mimeType: chosenMime } : {}),
      ...(hasVideo ? { videoBitsPerSecond: 1_200_000 } : {}),
      ...(hasAudio ? { audioBitsPerSecond: 64_000 } : {}),
    };
    try {
      mediaRecorder = new MediaRecorder(combined, recOpts);
    } catch {
      try {
        mediaRecorder = chosenMime ? new MediaRecorder(combined, { mimeType: chosenMime }) : new MediaRecorder(combined);
      } catch {
        mediaRecorder = null;
      }
    }
    if (mediaRecorder) {
      mediaRecorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunkBytes += ev.data.size;
          activeStreamRef?.pushChunk(ev.data);
          if (!byteLimitTriggered && chunkBytes >= MAX_RECORDING_BYTES) {
            triggerSizeLimit();
          }
        }
      };
    }
  }

  // Setup AudioContext + AnalyserNode for live mic meter & 5s silence hint
  let audioCtx = null;
  let analyser = null;
  let analyserData = null;
  if (micStream && (window.AudioContext || window.webkitAudioContext)) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      const src = audioCtx.createMediaStreamSource(micStream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      analyserData = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      audioCtx = null;
      analyser = null;
    }
  }

  const startPerf = performance.now();
  const initialSnapshot = compactContextSnapshot(ctx);

  setSession({
    stop: stopRecording,
    projectId: proj.id,
    targetType: ctx.targetType || "project",
    targetId: ctx.targetId || "",
    itemId: ctx.itemId || ctx.targetId || "",
    bundleId: ctx.bundleId || "",
    mode: ctx.mode || ui.mode,
    title: ctx.title || "",
    scope: effectiveScope,
    initialContext: initialSnapshot,
    lastContextSig: JSON.stringify(initialSnapshot),
    lastContextObj: ctx,
    startPerf,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: Number(window.devicePixelRatio || 1) },
    hasVideo: Boolean(hasVideo && mediaRecorder),
    hasAudio: Boolean(hasAudio && mediaRecorder),
    events: [],
    keyframes: [],
    capturedEventCount: 0,
    capturedKeyframeCount: 0,
    flushedEventCount: 0,
    flushedKeyframeCount: 0,
    strokes: [],
    activeStroke: null,
    strokeCounter: 0,
    ripples: [],
    clickSeq: 0,
    speechSeq: 0,
    speechActive: false,
    speechLoudTicks: 0,
    speechStartPerf: 0,
    speechLastLoudPerf: 0,
    speechStartVideoSec: null,
    lastContextKfAt: 0,
    lastSpeechKfAt: 0,
    lastVideoKfAt: 0,
    lastAutoKfSig: "",
    displayStream,
    displayVideoEl,
    videoStream,
    micStream,
    micTracks,
    mediaRecorder,
    stream: null,
    chosenMime,
    audioCtx,
    analyser,
    analyserData,
    lastSoundAt: startPerf,
    compositorCanvas,
    compositorRaf: 0,
    kfCanvas: null,
    timerInterval: null,
    meterInterval: null,
    reelHeartbeatInterval: null,
    stopping: false,
    boundIframe: null,
    iframeCleanup: null,
    iframeLoadCleanup: null,
    boundVideo: null,
    videoCleanup: null,
    lastLayerBox: null,
  });

  ui.rec.active = true;
  ui.rec.effectiveScope = effectiveScope;
  ui.rec.startedAt = Date.now();
  ui.rec.elapsedSec = 0;
  ui.rec.tool = "interact";
  ui.rec.muted = false;
  ui.rec.noMic = noMic;
  ui.rec.micSilent = false;
  ui.rec.hasVideo = session.hasVideo;
  ui.rec.hasAudio = session.hasAudio;
  ui.rec.compactToolsOpen = false;

  // Stop gracefully if user hits browser's native "Stop sharing" button
  for (const vt of displayStream ? displayStream.getVideoTracks() : []) {
    vt.addEventListener("ended", () => {
      if (session && !session.stopping) stopRecording({ reason: "track-ended" });
    }, { once: true });
  }

  // Start canvas compositor rAF loop (~24fps) when using stage canvas capture
  if (compositorCanvas) {
    const c2d = compositorCanvas.getContext("2d");
    let lastDraw = 0;
    const tick = (ts) => {
      if (!session || session.stopping) return;
      if (ts - lastDraw >= Math.floor(1000 / COMPOSITOR_FPS)) {
        lastDraw = ts;
        const liveCtx = getActiveRecContext() || session.lastContextObj;
        try {
          const box = drawStageMediaToCanvas(c2d, compositorCanvas.width, compositorCanvas.height, liveCtx);
          drawStrokesAndRipplesOnCanvas(c2d, box, performance.now());
        } catch {}
      }
      session.compositorRaf = requestAnimationFrame(tick);
    };
    session.compositorRaf = requestAnimationFrame(tick);
  }

  // Start incremental background streamer (flushes media, events & keyframes to disk)
  const recStream = createRecordingStream({ session, onSizeLimit: triggerSizeLimit });
  session.stream = recStream;
  activeStreamRef = recStream;
  recStream.start();

  // Start MediaRecorder
  if (mediaRecorder) {
    try { mediaRecorder.start(500); } catch {}
  }

  // Mount persistent HUD & Telestrator layer
  reattachRecorderUi();
  attachContextTelemetry();
  const timerReset = hudEl?.querySelector("#recTimer");
  if (timerReset) {
    timerReset.textContent = "00:00";
    timerReset.classList.remove("warn");
  }
  document.addEventListener("pointerdown", onDocPointerDown, true);
  document.addEventListener("pointerup", onDocPointerUp, true);
  document.addEventListener("pointermove", onDocPointerMove, true);

  // Capture initial keyframe slightly after frame settles
  setTimeout(() => {
    if (session && !session.stopping) captureAnnotatedKeyframe("start");
  }, 140);

  // Timer tick (250ms) · amber at 1:30:00, safety auto-stop at 2:00:00
  session.timerInterval = setInterval(() => {
    if (!session || session.stopping) return;
    const elapsedSec = Math.floor((performance.now() - session.startPerf) / 1000);
    ui.rec.elapsedSec = elapsedSec;
    const timerEl = hudEl?.querySelector("#recTimer");
    if (timerEl) {
      timerEl.textContent = fmtSec(elapsedSec);
      timerEl.classList.toggle("warn", elapsedSec >= WARN_DURATION_SEC);
    }
    if (elapsedSec >= MAX_DURATION_SEC) {
      toast(tr("label10MinuteLimitReachedRecordingSaved"));
      stopRecording({ reason: "max-duration" });
    }
  }, 250);

  // Mic level meter, 5s silence detector & live VAD speech→videoTimeSec telemetry
  const closeActiveSpeechBurst = (nowP = performance.now()) => {
    if (!session || !session.speechActive) return;
    const liveCtx = getActiveRecContext() || session.lastContextObj;
    const videoEndSec = liveCtx?.videoEl && Number.isFinite(liveCtx.videoEl.currentTime)
      ? Math.round(liveCtx.videoEl.currentTime * 20) / 20
      : (Number.isFinite(liveCtx?.videoTimeSec) ? Math.round(liveCtx.videoTimeSec * 20) / 20 : session.speechStartVideoSec);
    const speechDurationMs = Math.max(0, Math.round(nowP - session.speechStartPerf));
    const videoStartSec = session.speechStartVideoSec;
    const hasVideoRange = Number.isFinite(videoStartSec) && Number.isFinite(videoEndSec);
    pushEvent({
      type: "speech_end",
      seq: session.speechSeq,
      speechDurationMs,
      ...compactContextSnapshot(liveCtx),
      ...(Number.isFinite(videoStartSec) ? { videoStartSec } : {}),
      ...(Number.isFinite(videoEndSec) ? { videoEndSec, videoTimeSec: videoEndSec } : {}),
      ...(hasVideoRange ? { videoRangeSec: [Math.min(videoStartSec, videoEndSec), Math.max(videoStartSec, videoEndSec)] } : {}),
    });
    session.speechActive = false;
    session.speechLoudTicks = 0;
    session.speechStartVideoSec = null;
  };
  session.closeActiveSpeechBurst = closeActiveSpeechBurst;

  if (analyser && analyserData) {
    session.meterInterval = setInterval(() => {
      if (!session || session.stopping) return;
      const micBtn = hudEl?.querySelector("#btnRecMic");
      if (ui.rec.muted || ui.rec.noMic) {
        micBtn?.style.setProperty("--rec-lvl", "0");
        if (session.speechActive) closeActiveSpeechBurst(performance.now());
        return;
      }
      analyser.getByteTimeDomainData(analyserData);
      let sum = 0;
      for (let i = 0; i < analyserData.length; i++) {
        const v = (analyserData[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / analyserData.length);
      const norm = Math.min(1, rms * 6);
      micBtn?.style.setProperty("--rec-lvl", norm.toFixed(2));
      const nowP = performance.now();
      if (rms >= 0.008) {
        session.lastSoundAt = nowP;
        if (ui.rec.micSilent) {
          ui.rec.micSilent = false;
          syncHudControls();
        }
      } else if (!ui.rec.micSilent && nowP - session.lastSoundAt >= SILENCE_WARN_MS) {
        ui.rec.micSilent = true;
        syncHudControls();
      }
      // Voice activity burst tracking tied to exact video playback timestamp
      if (rms >= SPEECH_ON_RMS) {
        session.speechLastLoudPerf = nowP;
        if (!session.speechActive) {
          session.speechLoudTicks += 1;
          if (session.speechLoudTicks >= 2) {
            const liveCtx = getActiveRecContext() || session.lastContextObj;
            const vEl = liveCtx?.videoEl;
            const videoTimeSec = vEl && Number.isFinite(vEl.currentTime)
              ? Math.round(vEl.currentTime * 20) / 20
              : (Number.isFinite(liveCtx?.videoTimeSec) ? Math.round(liveCtx.videoTimeSec * 20) / 20 : null);
            session.speechSeq += 1;
            session.speechActive = true;
            session.speechStartPerf = nowP;
            session.speechStartVideoSec = videoTimeSec;
            pushEvent({
              type: "speech_start",
              seq: session.speechSeq,
              ...compactContextSnapshot(liveCtx),
              ...(videoTimeSec !== null ? { videoTimeSec } : {}),
              ...(vEl ? { videoPaused: Boolean(vEl.paused), playbackRate: Number(vEl.playbackRate || 1) } : {}),
            });
            captureAnnotatedKeyframe("speech_start", session.speechSeq);
          }
        }
      } else if (session.speechActive && rms < SPEECH_OFF_RMS) {
        if (nowP - session.speechLastLoudPerf >= SPEECH_END_SILENCE_MS) {
          closeActiveSpeechBurst(nowP);
        }
      } else if (!session.speechActive) {
        session.speechLoudTicks = 0;
      }
    }, 90);
  }

  // Reels video 1s sync ticks while playing (exact recordingMs → videoTimeSec mapping without cluttering moments)
  session.reelHeartbeatInterval = setInterval(() => {
    if (!session || session.stopping) return;
    const liveCtx = getActiveRecContext();
    if (liveCtx?.mode === "reels" && liveCtx.videoEl && !liveCtx.videoEl.paused) {
      const videoTimeSec = Number.isFinite(liveCtx.videoEl.currentTime) ? Math.round(liveCtx.videoEl.currentTime * 20) / 20 : 0;
      const playbackRate = Number.isFinite(liveCtx.videoEl.playbackRate) && liveCtx.videoEl.playbackRate > 0 ? Math.round(liveCtx.videoEl.playbackRate * 100) / 100 : 1;
      pushEvent({
        type: "video_tick",
        ...compactContextSnapshot(liveCtx),
        videoTimeSec,
        videoPaused: false,
        playbackRate,
      });
    }
  }, 1000);

  announce(tr("reviewRecordingStarted"), { immediate: true });
  return true;
}

function teardownSessionResources(s) {
  if (!s) return;
  clearInterval(s.timerInterval);
  clearInterval(s.meterInterval);
  clearInterval(s.reelHeartbeatInterval);
  if (s.compositorRaf) cancelAnimationFrame(s.compositorRaf);
  for (const st of s.strokes || []) {
    clearTimeout(st.fadeTimer);
    clearTimeout(st.removeTimer);
  }
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  document.removeEventListener("pointerup", onDocPointerUp, true);
  document.removeEventListener("pointermove", onDocPointerMove, true);
  detachIframeTelemetry();
  detachReelVideoTelemetry();
  try { s.displayStream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { s.videoStream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { s.micStream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { s.audioCtx?.close?.(); } catch {}
  if (s.displayVideoEl) s.displayVideoEl.srcObject = null;
}

export function flushActiveRecordingOnPagehide() {
  session?.stream?.flushKeepaliveOnPagehide?.();
}

export async function stopRecording({ discardShort = true, reason = "user" } = {}) {
  if (!session || session.stopping) return null;
  try { session.closeActiveSpeechBurst?.(performance.now()); } catch {}
  const s = session;
  s.stopping = true;
  ui.rec.saving = true;
  const durationMs = Math.min(MAX_DURATION_SEC * 1000, Math.max(0, Math.round(performance.now() - s.startPerf)));

  // Wait for final MediaRecorder chunk to land in s.stream before tearing down tracks
  await new Promise((resolve) => {
    const mr = s.mediaRecorder;
    if (!mr || mr.state === "inactive") {
      resolve();
      return;
    }
    let settled = false;
    let stopGuard = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(stopGuard);
      resolve();
    };
    stopGuard = setTimeout(done, 3000);
    mr.addEventListener("stop", done, { once: true });
    try { mr.stop(); } catch { done(); }
  });

  // Immediately clear active UI state so navigation / switching feels instant
  ui.rec.active = false;
  ui.rec.tool = "interact";
  ui.rec.compactToolsOpen = false;
  ui.rec.micSilent = false;
  setSession(null);
  reattachRecorderUi();
  if (svgEl) svgEl.innerHTML = "";
  if (rippleBoxEl) rippleBoxEl.innerHTML = "";

  teardownSessionResources(s);

  if (discardShort && durationMs < MIN_DURATION_MS) {
    await s.stream?.discard?.();
    ui.rec.saving = false;
    toast(tr("recordingDiscardedUnder1S"));
    announce(tr("recordingDiscardedBecauseItWasTooShort"), { immediate: true });
    renderAll();
    flushPendingStateAfterVoice();
    return null;
  }

  const tempId = `tmp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const uploadEntry = {
    tempId,
    recId: s.stream?.getRecId?.() || "",
    projectId: s.projectId,
    targetType: s.targetType,
    targetId: s.targetId,
    bundleId: s.bundleId,
    itemId: s.itemId,
    mode: s.mode,
    title: s.title,
    scope: s.scope,
    durationMs,
    status: "uploading",
    progress: 0,
    error: "",
    retryFn: null,
    discardFn: () => s.stream?.discard?.({ throwOnError: true }),
  };
  ui.rec.uploading.unshift(uploadEntry);
  renderAll();

  const uploadMediaBlob = (recId, mediaBlob) => new Promise((resolve, reject) => {
    const cleanMime = normalizeUploadMime(mediaBlob.type || s.chosenMime, s.hasVideo);
    const url = apiUrl(`/api/projects/${encodeURIComponent(s.projectId)}/recordings/${encodeURIComponent(recId)}/media`);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", cleanMime);
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        uploadEntry.progress = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        const pill = document.querySelector(`[data-rec-card="${CSS.escape(recId)}"] .rec-pill.warn`);
        if (pill) pill.textContent = tr("uploading", { value: uploadEntry.progress });
      }
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || "{}"); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error(tr("networkErrorUploadingMedia")));
    xhr.send(mediaBlob);
  });

  const markSavedUi = (recId, createdOrFinalized) => {
    if (createdOrFinalized?.recording && createdOrFinalized?.agentPacket) {
      detailCache.set(`${recId}:${createdOrFinalized.recording.updatedAt || ""}`, {
        meta: createdOrFinalized.recording,
        agentPacket: createdOrFinalized.agentPacket,
      });
    }
    if (recId) {
      ui.rec.highlightRecId = recId;
      setTimeout(() => {
        if (ui.rec.highlightRecId === recId) {
          ui.rec.highlightRecId = "";
          document.querySelector(`[data-rec-card="${CSS.escape(recId)}"]`)?.classList.remove("rec-highlight");
        }
      }, 650);
    }
    const durLabel = fmtSec(durationMs / 1000) || "00:01";
    const savedProjectId = s.projectId;
    const undoLabel = () => tr("recordingSaved", { durLabel });
    const undoEntry = pushUndo({ mode: "*", label: undoLabel, ttlMs: 6000, undo: () => deleteRecordingById(savedProjectId, recId) });
    showUndoBar(undoEntry, undoLabel, 6000);
    announce(tr("recordingSavedDuration", { durLabel }), { immediate: true });
  };

  let fallbackBlob = null;
  const runFullSave = async () => {
    uploadEntry.status = "uploading";
    uploadEntry.error = "";
    uploadEntry.progress = 80;
    renderAll();

    if (s.stream && !fallbackBlob) {
      const streamRes = await s.stream.finish({ durationMs });
      if (!streamRes.fallbackToSingleShot) {
        const recId = streamRes.recId;
        uploadEntry.recId = recId;
        ui.rec.uploading = ui.rec.uploading.filter((u) => u.tempId !== tempId);
        invalidateRecordingDetail(recId);
        if (streamRes.finalized?.state) applyState(streamRes.finalized.state, { force: true });
        else await refreshState();
        markSavedUi(recId, streamRes.finalized);
        flushPendingStateAfterVoice();
        return recId;
      }
      fallbackBlob = streamRes.blob;
    }

    uploadEntry.progress = 5;
    let recId = uploadEntry.recId;
    if (!recId) {
      const payload = {
        scope: s.scope,
        targetType: s.targetType,
        targetId: s.targetId,
        itemId: s.itemId,
        bundleId: s.bundleId,
        mode: s.mode,
        title: s.title,
        durationMs,
        viewport: s.viewport,
        initialContext: s.initialContext,
        hasAudio: s.hasAudio,
        hasVideo: s.hasVideo,
        events: s.events,
        keyframes: s.keyframes,
      };
      const created = await send(`/api/projects/${encodeURIComponent(s.projectId)}/recordings`, "POST", payload);
      recId = created?.recording?.id || "";
      uploadEntry.recId = recId;
      if (created?.state) applyState(created.state, { force: true });
      markSavedUi(recId, created);
    }

    if (fallbackBlob && fallbackBlob.size > 0 && recId) {
      const upRes = await uploadMediaBlob(recId, fallbackBlob);
      ui.rec.uploading = ui.rec.uploading.filter((u) => u.tempId !== tempId);
      invalidateRecordingDetail(recId);
      if (upRes?.state) applyState(upRes.state, { force: true });
      else await refreshState();
    } else {
      ui.rec.uploading = ui.rec.uploading.filter((u) => u.tempId !== tempId);
      renderAll();
    }
    flushPendingStateAfterVoice();
    return recId;
  };

  uploadEntry.retryFn = () => {
    ui.rec.saving = true;
    runFullSave()
      .catch((err) => {
        uploadEntry.status = "error";
        uploadEntry.error = err?.message || tr("couldNotUploadRecording");
        toast(uploadEntry.error);
        renderAll();
      })
      .finally(() => {
        ui.rec.saving = false;
        flushPendingStateAfterVoice();
      });
  };

  try {
    return await runFullSave();
  } catch (err) {
    uploadEntry.status = "error";
    uploadEntry.error = err?.message || tr("couldNotSaveRecording");
    toast(uploadEntry.error);
    renderAll();
    return null;
  } finally {
    ui.rec.saving = false;
    flushPendingStateAfterVoice();
  }
}

export async function toggleRecording(opts = {}) {
  if (ui.rec.active) return stopRecording();
  return startRecording(opts);
}

export function bindRecTriggers(rootEl = document.getElementById("main")) {
  if (!rootEl) return;
  const btnRec = rootEl.querySelector("#btnRec");
  if (btnRec) {
    btnRec.onclick = (e) => {
      e.stopPropagation();
      toggleRecording();
    };
  }
  const btnQuick = rootEl.querySelector("#btnRecQuick");
  if (btnQuick) {
    btnQuick.onclick = (e) => {
      e.stopPropagation();
      toggleRecording();
    };
  }
  rootEl.querySelectorAll("[data-rec-scope]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const chosen = btn.dataset.recScope;
      if (chosen !== "stage" && chosen !== "screen") return;
      if (chosen === "screen" && !canUseDisplayMedia()) return;
      startRecording({ scope: chosen });
    };
  });
}

export function setRecDefaultScopeLocal(scope) {
  const clean = scope === "screen" && canUseDisplayMedia() ? "screen" : "stage";
  ui.rec.scope = clean;
  safeSet("ls_rec_scope", clean);
}
