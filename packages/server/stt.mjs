export function audioExtFromMime(rawMime) {
  const m = String(rawMime || "audio/mp4").split(";")[0].trim().toLowerCase();
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("wav")) return "wav";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
  return "webm";
}

export async function transcribeAudioBuffer(config, audioBuf, rawMime, { timestamps = false } = {}) {
  const mime = String(rawMime || "audio/mp4").split(";")[0].trim().toLowerCase() || "audio/mp4";
  const ext = audioExtFromMime(mime);
  const sttUrl = String(config.localSttUrl || "").trim();
  const defaultModel = config.localSttModel || "whisper-1";
  const modelsToTry = sttUrl ? [...new Set([timestamps && config.localSttTimestampModel, defaultModel].filter(Boolean))] : [];
  for (const modelId of modelsToTry) {
    try {
      const form = new FormData();
      form.append("file", new Blob([audioBuf], { type: mime }), `voice.${ext}`);
      form.append("model", modelId);
      form.append("language", config.language);
      if (timestamps) {
        form.append("response_format", "verbose_json");
        form.append("timestamp_granularities[]", "segment");
      }
      const up = await fetch(`${sttUrl}/v1/audio/transcriptions`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(timestamps ? 180000 : 25000),
      });
      if (up.ok) {
        const data = await up.json().catch(() => ({}));
        const text = String(data.text || "").trim();
        if (text) return { ok: true, provider: modelId, text, segments: data.segments, ext, mime };
      }
    } catch {
      // Try next backend
    }
  }

  const fvUrl = String(config.fluidVoiceUrl || "").trim();
  if (fvUrl) {
    try {
      const up = await fetch(`${fvUrl}/transcribe`, {
        method: "POST",
        headers: { "Content-Type": mime },
        body: audioBuf,
        signal: AbortSignal.timeout(timestamps ? 90000 : 8000),
      });
      if (up.ok) {
        const data = await up.json().catch(() => ({}));
        const text = String(data.text || data.transcript || "").trim();
        if (text) return { ok: true, provider: "fluidvoice", text, segments: data.segments, ext, mime };
      }
    } catch {
      // Offline
    }
  }
  return {
    ok: false,
    provider: "offline",
    text: "",
    ext,
    mime,
    error: sttUrl || fvUrl ? "Local transcription failed." : "No local transcription service configured.",
  };
}
