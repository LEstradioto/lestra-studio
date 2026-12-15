// Incremental recording streamer: flushes immutable media chunks, idempotent checkpoints and
// periodic heartbeats to disk so browser RAM stays bounded and long sessions survive crashes.
import { apiUrl, req, send } from "../../core/context.mjs";
import { normalizeUploadMime } from "./capture.mjs";

const CHUNK_FLUSH_INTERVAL_MS = 10_000;
const CHUNK_FLUSH_BYTES = 4 * 1024 * 1024;
const CHUNK_MAX_SEND_BYTES = 8 * 1024 * 1024; // stay well below server 32 MiB chunk ceiling
const MAX_PENDING_RAM_BYTES = 128 * 1024 * 1024; // cap un-uploaded RAM backlog if server is unreachable
const CHECKPOINT_MAX_EVENTS = 500;
const CHECKPOINT_MAX_KEYFRAMES = 8;
const MAX_CHUNK_RETRIES = 3;
const MAX_DURATION_MS = 7200 * 1000;

function clampedDurationMs(startPerf) {
  return Math.min(MAX_DURATION_MS, Math.max(0, Math.round(performance.now() - startPerf)));
}

export function createRecordingStream({ session, onSizeLimit }) {
  let recId = "";
  let initPromise = null;
  let flushTimer = null;
  let flushChain = Promise.resolve();
  let flushBusy = false;
  let draining = false;
  let discarded = false;
  let heartbeatInFlight = false;
  let streamUnavailable = false;
  let globalSizeLimitReached = false;
  let nextSeq = 0;
  let nextCheckpointSeq = 0;
  let totalBytes = 0;
  let uploadedBytes = 0;
  let pendingBlobs = [];
  let pendingBytes = 0;
  let inFlightChunk = null; // { seq, blob, size } kept immutable until server confirms
  let inFlightCheckpoint = null; // { seq, durationMs, events, keyframes } kept immutable until server confirms
  let stopped = false;

  const cleanMime = () => normalizeUploadMime(session.mediaRecorder?.mimeType || session.chosenMime, session.hasVideo);

  const start = () => {
    const payload = {
      inProgress: true,
      scope: session.scope,
      targetType: session.targetType,
      targetId: session.targetId,
      itemId: session.itemId,
      bundleId: session.bundleId,
      mode: session.mode,
      title: session.title,
      durationMs: 0,
      viewport: session.viewport,
      initialContext: session.initialContext,
      hasAudio: session.hasAudio,
      hasVideo: session.hasVideo,
      events: [],
      keyframes: [],
    };
    initPromise = send(`/api/projects/${encodeURIComponent(session.projectId)}/recordings`, "POST", payload)
      .then((res) => {
        recId = res?.recording?.id || "";
        if (!recId) streamUnavailable = true;
        return recId;
      })
      .catch(() => {
        streamUnavailable = true;
        return "";
      });

    flushTimer = setInterval(() => {
      if (discarded) return;
      if (stopped && !draining) return;
      // Keep the draft alive with an independent heartbeat whenever a slow chunk upload or final drain is running
      if (flushBusy || draining) {
        void sendOutOfBandHeartbeat();
        return;
      }
      scheduleFlush({ heartbeat: true });
    }, CHUNK_FLUSH_INTERVAL_MS);
    return initPromise;
  };

  async function sendOutOfBandHeartbeat() {
    if (!recId || streamUnavailable || discarded || (stopped && !draining) || heartbeatInFlight) return;
    heartbeatInFlight = true;
    try {
      await send(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}/checkpoint`, "POST", {
        durationMs: clampedDurationMs(session.startPerf),
        events: [],
        keyframes: [],
      });
    } catch {
      // Best-effort heartbeat while chunk upload is in flight
    } finally {
      heartbeatInFlight = false;
    }
  }

  function takeNextChunkBatch() {
    if (!pendingBlobs.length) return null;
    const picked = [];
    let size = 0;
    while (pendingBlobs.length > 0 && size < CHUNK_MAX_SEND_BYTES) {
      const head = pendingBlobs[0];
      const remain = CHUNK_MAX_SEND_BYTES - size;
      if (head.size <= remain) {
        picked.push(pendingBlobs.shift());
        size += head.size;
        pendingBytes = Math.max(0, pendingBytes - head.size);
      } else {
        picked.push(head.slice(0, remain));
        pendingBlobs[0] = head.slice(remain);
        size += remain;
        pendingBytes = Math.max(0, pendingBytes - remain);
      }
    }
    if (!picked.length || size <= 0) return null;
    return { seq: nextSeq, blob: new Blob(picked, { type: cleanMime() }), size };
  }

  async function uploadChunkWithRetry(chunk) {
    const url = apiUrl(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}/media/chunk`);
    const mime = cleanMime();
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": mime, "X-Chunk-Seq": String(chunk.seq) },
          body: chunk.blob,
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) return data;
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data.code || "";
        if ([409, 413, 415].includes(res.status)) throw err;
        lastErr = err;
      } catch (err) {
        if ([409, 413, 415].includes(err?.status)) throw err;
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
    throw lastErr || new Error("Chunk upload failed");
  }

  async function sendCheckpointWithRetry(cp) {
    let lastErr = null;
    for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
      try {
        return await send(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}/checkpoint`, "POST", {
          checkpointSeq: cp.seq,
          durationMs: cp.durationMs,
          events: cp.events,
          keyframes: cp.keyframes,
        });
      } catch (err) {
        if ([400, 409, 413, 415].includes(err?.status)) throw err;
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
    throw lastErr || new Error("Checkpoint upload failed");
  }

  async function flushOnce({ drainAll = false, heartbeat = false } = {}) {
    if (initPromise) await initPromise;
    if (!recId || streamUnavailable) return;

    flushBusy = true;
    try {
      // 1. Flush immutable media chunks strictly in order (<= 8 MiB per request)
      while (inFlightChunk || (!globalSizeLimitReached && pendingBlobs.length > 0)) {
        if (!inFlightChunk) inFlightChunk = takeNextChunkBatch();
        if (!inFlightChunk) break;
        try {
          await uploadChunkWithRetry(inFlightChunk);
          uploadedBytes += inFlightChunk.size;
          nextSeq = inFlightChunk.seq + 1;
          inFlightChunk = null;
        } catch (err) {
          if (err?.status === 413 && err?.code === "MEDIA_SIZE_LIMIT") {
            globalSizeLimitReached = true;
            inFlightChunk = null;
            pendingBlobs = [];
            pendingBytes = 0;
            onSizeLimit?.();
            if (drainAll && uploadedBytes === 0) throw err;
            break;
          }
          // Keep inFlightChunk intact (immutable!) so the next retry sends the exact same bytes & seq
          if (drainAll) throw err;
          return;
        }
        if (!drainAll) break;
      }

      // 2. Flush immutable idempotent telemetry/keyframe checkpoints (and periodic idle heartbeat)
      let sentCheckpoint = false;
      while (inFlightCheckpoint || session.events.length > 0 || session.keyframes.length > 0 || (heartbeat && !sentCheckpoint)) {
        if (!inFlightCheckpoint) {
          const evBatch = session.events.splice(0, CHECKPOINT_MAX_EVENTS);
          const kfBatch = session.keyframes.splice(0, CHECKPOINT_MAX_KEYFRAMES);
          inFlightCheckpoint = {
            seq: nextCheckpointSeq,
            durationMs: clampedDurationMs(session.startPerf),
            events: evBatch,
            keyframes: kfBatch,
          };
        }
        try {
          await sendCheckpointWithRetry(inFlightCheckpoint);
          session.flushedEventCount = (session.flushedEventCount || 0) + inFlightCheckpoint.events.length;
          session.flushedKeyframeCount = (session.flushedKeyframeCount || 0) + inFlightCheckpoint.keyframes.length;
          nextCheckpointSeq = inFlightCheckpoint.seq + 1;
          inFlightCheckpoint = null;
          sentCheckpoint = true;
        } catch (err) {
          // Keep inFlightCheckpoint intact so retry sends exact same seq & payload
          if (drainAll) throw err;
          break;
        }
        if (!drainAll) break;
      }
    } finally {
      flushBusy = false;
    }
  }

  function scheduleFlush(opts = {}) {
    flushChain = flushChain.then(() => flushOnce(opts)).catch(() => {});
    return flushChain;
  }

  function pushChunk(blob) {
    if (!blob || blob.size <= 0 || globalSizeLimitReached) return;
    pendingBlobs.push(blob);
    pendingBytes += blob.size;
    totalBytes += blob.size;
    if (!stopped && !streamUnavailable && pendingBytes >= CHUNK_FLUSH_BYTES) {
      scheduleFlush();
    }
    const totalBuffered = pendingBytes + (inFlightChunk?.size || 0);
    if (!stopped && totalBuffered >= MAX_PENDING_RAM_BYTES) {
      onSizeLimit?.();
    }
  }

  function flushKeepaliveOnPagehide() {
    if (!recId || streamUnavailable || stopped) return;
    stopped = true;
    clearInterval(flushTimer);
    const durationMs = clampedDurationMs(session.startPerf);
    // Signal graceful closing intent instead of racing immediate finalize against in-flight chunks
    const expectedChunkSeq = inFlightChunk ? inFlightChunk.seq : (nextSeq - 1);
    const url = apiUrl(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}/checkpoint`);
    try {
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ durationMs, closing: true, expectedChunkSeq }),
        keepalive: true,
      }).catch(() => {});
    } catch {}
  }

  async function discard({ throwOnError = false } = {}) {
    discarded = true;
    stopped = true;
    draining = false;
    clearInterval(flushTimer);
    try {
      if (initPromise) await Promise.race([initPromise, new Promise((r) => setTimeout(r, 1500))]);
      await flushChain;
      if (recId) {
        try {
          await req(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}`, { method: "DELETE" });
        } catch (err) {
          if (err?.status !== 404) throw err;
        }
      }
      pendingBlobs = [];
      pendingBytes = 0;
      inFlightChunk = null;
      inFlightCheckpoint = null;
      return true;
    } catch (err) {
      if (throwOnError) throw err;
      return false;
    }
  }

  async function finish({ durationMs }) {
    stopped = true;
    draining = true;
    clearInterval(flushTimer);
    flushTimer = null;
    const drainHeartbeat = setInterval(() => {
      if (!discarded) void sendOutOfBandHeartbeat();
    }, CHUNK_FLUSH_INTERVAL_MS);
    try {
      if (initPromise) await initPromise;
      await flushChain;
      const safeDurationMs = Math.min(MAX_DURATION_MS, Math.max(0, Math.round(Number(durationMs) || 0)));

      if (!recId || streamUnavailable) {
        const allBlobs = [...(inFlightChunk ? [inFlightChunk.blob] : []), ...pendingBlobs];
        const fallbackBlob = allBlobs.length ? new Blob(allBlobs, { type: cleanMime() }) : null;
        return { fallbackToSingleShot: true, blob: fallbackBlob };
      }

      // Drain any in-flight or remaining media chunks and excess checkpoints before finalizing
      while (
        inFlightChunk ||
        (!globalSizeLimitReached && pendingBlobs.length > 0) ||
        inFlightCheckpoint ||
        session.events.length > CHECKPOINT_MAX_EVENTS ||
        session.keyframes.length > CHECKPOINT_MAX_KEYFRAMES
      ) {
        await flushOnce({ drainAll: true });
      }

      if (totalBytes > 0 && uploadedBytes === 0) {
        throw new Error("Could not upload recorded media chunks");
      }

      const trailingEvents = session.events.splice(0);
      const trailingKeyframes = session.keyframes.splice(0);
      try {
        const finalized = await send(`/api/projects/${encodeURIComponent(session.projectId)}/recordings/${encodeURIComponent(recId)}/finalize`, "POST", {
          durationMs: safeDurationMs,
          title: session.title,
          hasAudio: session.hasAudio,
          hasVideo: session.hasVideo,
          events: trailingEvents,
          keyframes: trailingKeyframes,
        });
        session.flushedEventCount = (session.flushedEventCount || 0) + trailingEvents.length;
        session.flushedKeyframeCount = (session.flushedKeyframeCount || 0) + trailingKeyframes.length;
        return { fallbackToSingleShot: false, recId, finalized };
      } catch (err) {
        session.events.unshift(...trailingEvents);
        session.keyframes.unshift(...trailingKeyframes);
        throw err;
      }
    } finally {
      draining = false;
      clearInterval(drainHeartbeat);
    }
  }

  return {
    start,
    pushChunk,
    flushKeepaliveOnPagehide,
    discard,
    finish,
    getRecId: () => recId,
    getTotalBytes: () => totalBytes,
    getUploadedBytes: () => uploadedBytes,
  };
}
