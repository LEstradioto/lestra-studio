import { isDeepStrictEqual } from "node:util";

const assetKeys = ["projectId", "projectName", "mode", "targetType", "targetId", "bundleId", "title", "assetType", "assetPath", "itemId", "variant", "lens", "videoTimeSec"];
const coordinateKeys = new Set(["x", "y", "x1", "x2", "y1", "y2", "nx", "ny"]);

export const text = (value, max = 512) => typeof value === "string" ? value.slice(0, max) : "";
export const ms = value => Number.isFinite(Number(value)) ? Math.max(0, Math.round(Number(value))) : 0;
export const object = value => value && typeof value === "object" && !Array.isArray(value);

export function bounded(value, key = "", depth = 0, inBox = false, parentKey = "") {
  if (typeof value === "string") return text(value);
  if (typeof value === "number" && parentKey !== "pan" && (coordinateKeys.has(key) || inBox && ["width", "height", "w", "h"].includes(key))) {
    return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth > 5) return null;
  if (Array.isArray(value)) return value.slice(0, 128).map(v => bounded(v, key, depth + 1, inBox, parentKey));
  return Object.fromEntries(Object.entries(value).slice(0, 64).map(([k, v]) => [
    k.slice(0, 128), bounded(v, k, depth + 1, inBox || k === "bbox", key),
  ]));
}

export function cleanTelemetryEvents(events) {
  const result = [];
  let previousContext;
  let previousTime;
  for (const raw of [...events].filter(e => object(e) && typeof e.type === "string").sort((a, b) => ms(a.tMs) - ms(b.tMs))) {
    const event = { ...bounded(raw), tMs: ms(raw.tMs) };
    const prev = result.at(-1);
    if (event.type === "context_change") {
      const { tMs, seq, ...context } = event;
      const duplicate = tMs - previousTime <= 250 && isDeepStrictEqual(context, previousContext);
      previousContext = context;
      previousTime = tMs;
      if (duplicate) continue;
    } else {
      previousContext = undefined;
    }
    if (event.type === "pointermove" && prev?.type === "pointermove" && event.tMs - prev.tMs < 250 &&
        Math.hypot((event.x ?? 0) - (prev.x ?? 0), (event.y ?? 0) - (prev.y ?? 0)) < 0.08) continue;
    result.push(event);
  }
  return result;
}

export function normalizedTranscript(value = {}) {
  const segments = Array.isArray(value?.segments) ? value.segments.map(s => ({
    startMs: ms(s?.startMs ?? s?.start * 1000),
    endMs: ms(s?.endMs ?? s?.end * 1000),
    text: text(s?.text, 16000).trim(),
  })).filter(s => s.text).sort((a, b) => a.startMs - b.startMs) : [];
  return {
    text: text(typeof value === "string" ? value : value?.text, 1000000) || segments.map(s => s.text).join(" "),
    provider: text(value?.provider, 128), segments,
  };
}

export function preferredMedia(meta, variant) {
  if (variant === "raw") return meta.rawFile || (meta.optimizationStatus === "ready" ? meta.optimizedFile : null);
  return meta.optimizationStatus === "ready" ? meta.optimizedFile : null;
}

function fmtVideoSec(sec) {
  if (!Number.isFinite(sec)) return "";
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  const whole = Math.floor(rem);
  const tenth = Math.floor((rem - whole) * 10 + 0.0001);
  return `${String(m).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenth}`;
}

export function roundVideoSec(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 20) / 20 : null;
}

function buildVideoTimeResolver(meta, events) {
  const anchors = [];
  const initSec = roundVideoSec(meta?.initialContext?.videoTimeSec);
  if (initSec !== null) {
    anchors.push({ tMs: 0, videoTimeSec: initSec, paused: Boolean(meta?.initialContext?.videoPaused), rate: Number(meta?.initialContext?.playbackRate) || 1 });
  }
  for (const ev of events) {
    const rawSec = ev.videoTimeSec ?? ev.context?.videoTimeSec;
    const sec = roundVideoSec(rawSec);
    if (sec === null) continue;
    const rate = Number(ev.playbackRate ?? ev.context?.playbackRate);
    const prevPaused = anchors.at(-1)?.paused ?? false;
    const paused = ev.type === "video_pause" ? true
      : ev.type === "video_play" || ev.type === "video_tick" ? false
      : typeof ev.videoPaused === "boolean" ? ev.videoPaused
      : typeof ev.context?.videoPaused === "boolean" ? ev.context.videoPaused
      : prevPaused;
    anchors.push({
      tMs: ms(ev.tMs),
      videoTimeSec: sec,
      paused,
      rate: Number.isFinite(rate) && rate > 0 && rate <= 8 ? rate : (anchors.at(-1)?.rate || 1),
    });
  }
  if (!anchors.length) return null;
  anchors.sort((a, b) => a.tMs - b.tMs);
  return (targetMs) => {
    const t = ms(targetMs);
    let idx = 0;
    while (idx + 1 < anchors.length && anchors[idx + 1].tMs <= t) idx++;
    const a = anchors[idx];
    const b = anchors[idx + 1];
    if (t <= a.tMs) return a.videoTimeSec;
    if (a.paused) return a.videoTimeSec;
    if (b && b.tMs > a.tMs) {
      const dtSec = (t - a.tMs) / 1000;
      const expected = a.videoTimeSec + dtSec * a.rate;
      // If a seek happened right at b, project linearly at a.rate instead of interpolating across the jump.
      const bExpected = a.videoTimeSec + ((b.tMs - a.tMs) / 1000) * a.rate;
      if (Math.abs(b.videoTimeSec - bExpected) > 1.2) {
        return roundVideoSec(expected);
      }
      const ratio = (t - a.tMs) / (b.tMs - a.tMs);
      return roundVideoSec(a.videoTimeSec + (b.videoTimeSec - a.videoTimeSec) * ratio);
    }
    return roundVideoSec(a.videoTimeSec + ((t - a.tMs) / 1000) * a.rate);
  };
}

export function buildAgentPacket({ meta, events = [], keyframes = [], transcript = meta.transcript, agentVariant = "optimized" }) {
  const speech = normalizedTranscript(transcript);
  const resolveVideoTimeAt = buildVideoTimeResolver(meta, events);
  const assets = new Map();
  let context = {
    projectId: meta.projectId || null,
    mode: meta.mode || null,
    targetType: meta.targetType || null,
    targetId: meta.targetId || null,
    bundleId: meta.bundleId || null,
    itemId: meta.itemId || null,
    title: meta.title || null,
    ...bounded(meta.initialContext || {}),
  };
  const projectsMap = new Map();
  const contextTimeline = [{ tMs: 0, ...context }];
  function touchProject(ctxObj, momentObj = null, kfPath = null) {
    const pid = ctxObj.projectId || meta.projectId || "unknown";
    if (!projectsMap.has(pid)) {
      projectsMap.set(pid, {
        projectId: pid,
        projectName: ctxObj.projectName || pid,
        targets: new Map(),
        keyframes: new Set(),
        spokenSegments: [],
        momentCount: 0,
      });
    }
    const entry = projectsMap.get(pid);
    if (ctxObj.projectName && entry.projectName === pid) entry.projectName = ctxObj.projectName;
    const tKey = JSON.stringify([ctxObj.mode || "", ctxObj.targetType || "", ctxObj.bundleId || "", ctxObj.itemId || ctxObj.targetId || "", ctxObj.assetPath || ""]);
    if (!entry.targets.has(tKey)) {
      entry.targets.set(tKey, {
        mode: ctxObj.mode || null,
        targetType: ctxObj.targetType || null,
        bundleId: ctxObj.bundleId || null,
        targetId: ctxObj.targetId || ctxObj.itemId || null,
        itemId: ctxObj.itemId || null,
        title: ctxObj.title || null,
        assetPath: ctxObj.assetPath || null,
      });
    }
    if (momentObj) entry.momentCount += 1;
    if (kfPath) entry.keyframes.add(kfPath);
  }
  function inspect() {
    touchProject(context);
    const { projectId, assetType, assetPath, itemId, variant, lens, videoTimeSec } = context;
    if (!assetType && !assetPath && !itemId) return;
    const asset = { projectId: projectId ?? null, assetType: assetType ?? null, assetPath: assetPath ?? null, itemId: itemId ?? null, variant: variant ?? null, lens: lens ?? null };
    const key = JSON.stringify(asset);
    if (!assets.has(key)) assets.set(key, { ...asset, videoTimeRangeSec: null });
    if (Number.isFinite(videoTimeSec)) {
      const row = assets.get(key);
      const [lo, hi] = row.videoTimeRangeSec || [videoTimeSec, videoTimeSec];
      row.videoTimeRangeSec = [Math.min(lo, videoTimeSec), Math.max(hi, videoTimeSec)];
    }
  }
  inspect();
  let click = 0;
  let segmentIndex = 0;
  let recentSegment;
  const moments = [];
  const speechBursts = new Map();
  const findNearestKeyframe = (t, reason = null, seq = null, videoSec = null, projectId = null) => {
    const pool = projectId
      ? keyframes.filter(f => !f.projectId || f.projectId === projectId)
      : keyframes;
    const candidates = pool.length ? pool : keyframes;
    const paired = seq != null && candidates.find(f => f.seq === seq && (!reason || !f.reason || f.reason === reason));
    if (paired) return paired.path;
    const byTime = candidates.reduce((best, f) => Math.abs(t - f.tMs) < Math.abs(t - (best?.tMs ?? Infinity)) ? f : best, null);
    if (byTime && Math.abs(t - byTime.tMs) <= 2500) return byTime.path;
    if (Number.isFinite(videoSec)) {
      const byVideo = candidates.reduce((best, f) => {
        if (!Number.isFinite(f.videoTimeSec)) return best;
        return Math.abs(videoSec - f.videoTimeSec) < Math.abs(videoSec - (best?.videoTimeSec ?? Infinity)) ? f : best;
      }, null);
      if (byVideo && Math.abs(videoSec - byVideo.videoTimeSec) <= 2.5) return byVideo.path;
    }
    return null;
  };
  for (const event of events) {
    const change = { ...event.context, ...Object.fromEntries(assetKeys.filter(k => Object.hasOwn(event, k)).map(k => [k, event[k]])) };
    if (["projectId", "assetPath", "itemId"].some(k => Object.hasOwn(change, k) && context[k] !== change[k])) {
      context = {
        projectId: change.projectId ?? context.projectId,
        projectName: change.projectName ?? context.projectName,
        mode: change.mode ?? context.mode,
        targetType: change.targetType ?? context.targetType,
        targetId: change.targetId ?? context.targetId,
        bundleId: change.bundleId ?? context.bundleId,
        itemId: change.itemId ?? context.itemId,
        title: change.title ?? context.title,
      };
    }
    context = { ...context, ...change };
    contextTimeline.push({ tMs: ms(event.tMs), ...context });
    inspect();
    if (event.type === "pointermove" || event.type === "video_tick") continue;
    const t = event.tMs;
    while (segmentIndex < speech.segments.length && speech.segments[segmentIndex].startMs <= t) {
      const next = speech.segments[segmentIndex++];
      if (!recentSegment || next.endMs >= recentSegment.endMs) recentSegment = next;
    }
    const future = speech.segments[segmentIndex];
    const pastDistance = recentSegment ? Math.max(0, t - recentSegment.endMs) : Infinity;
    const nextDistance = future ? future.startMs - t : Infinity;
    const spoken = Math.min(pastDistance, nextDistance) <= 2500 ? (pastDistance <= nextDistance ? recentSegment : future) : null;
    const seq = event.type === "click" ? ++click : event.seq;
    const resolvedVideoSec = roundVideoSec(event.videoTimeSec ?? context.videoTimeSec) ?? (resolveVideoTimeAt ? resolveVideoTimeAt(t) : null);
    const keyframe = findNearestKeyframe(t, event.type, seq, resolvedVideoSec, context.projectId || meta.projectId || null);
    if (event.type === "speech_start" && Number.isInteger(seq)) {
      speechBursts.set(seq, {
        seq, startMs: t, endMs: t,
        projectId: context.projectId || meta.projectId || null,
        itemId: context.itemId || context.targetId || null,
        videoStartSec: resolvedVideoSec, videoEndSec: resolvedVideoSec,
        keyframe, spoken: spoken ? text(spoken.text) : null,
      });
    } else if (event.type === "speech_end" && Number.isInteger(seq)) {
      const prevBurst = speechBursts.get(seq) || {
        seq, startMs: t,
        projectId: context.projectId || meta.projectId || null,
        itemId: context.itemId || context.targetId || null,
        videoStartSec: roundVideoSec(event.videoStartSec) ?? resolvedVideoSec, keyframe,
      };
      prevBurst.endMs = t;
      prevBurst.videoEndSec = roundVideoSec(event.videoEndSec) ?? resolvedVideoSec ?? prevBurst.videoStartSec;
      if (!prevBurst.keyframe) prevBurst.keyframe = keyframe;
      if (!prevBurst.spoken && spoken) prevBurst.spoken = text(spoken.text);
      speechBursts.set(seq, prevBurst);
    }
    const moment = {
      ...Object.fromEntries(assetKeys.filter(k => context[k] != null).map(k => [k, context[k]])),
      ...(resolvedVideoSec !== null ? { videoTimeSec: resolvedVideoSec } : {}),
      ...event, ...(seq != null ? { seq } : {}), spoken: spoken ? text(spoken.text) : null,
      keyframe,
    };
    touchProject(context, moment, keyframe);
    moments.push(moment);
  }
  const contextAt = (targetMs) => {
    const t = ms(targetMs);
    let best = contextTimeline[0];
    for (const row of contextTimeline) {
      if (row.tMs <= t) best = row;
      else break;
    }
    return best;
  };
  for (const seg of speech.segments) {
    const segCtx = contextAt(seg.startMs);
    const pid = segCtx.projectId || meta.projectId || "unknown";
    touchProject(segCtx);
    const videoStartSec = resolveVideoTimeAt ? resolveVideoTimeAt(seg.startMs) : null;
    const videoEndSec = resolveVideoTimeAt ? resolveVideoTimeAt(seg.endMs) : null;
    const kf = findNearestKeyframe(seg.startMs, "speech_start", null, videoStartSec, pid);
    if (kf) projectsMap.get(pid)?.keyframes.add(kf);
    projectsMap.get(pid)?.spokenSegments.push({
      startMs: seg.startMs,
      endMs: seg.endMs,
      mode: segCtx.mode || null,
      targetId: segCtx.itemId || segCtx.targetId || null,
      ...(videoStartSec !== null ? { videoStartSec, videoEndSec } : {}),
      text: seg.text,
      keyframe: kf,
    });
  }
  const videoTimeline = [];
  if (resolveVideoTimeAt) {
    if (speech.segments.length) {
      for (const seg of speech.segments) {
        const segCtx = contextAt(seg.startMs);
        const videoStartSec = resolveVideoTimeAt(seg.startMs);
        const videoEndSec = resolveVideoTimeAt(seg.endMs);
        videoTimeline.push({
          source: "transcript",
          projectId: segCtx.projectId || meta.projectId || null,
          targetId: segCtx.itemId || segCtx.targetId || null,
          startMs: seg.startMs,
          endMs: seg.endMs,
          videoStartSec,
          videoEndSec,
          text: seg.text,
          keyframe: findNearestKeyframe(seg.startMs, "speech_start", null, videoStartSec, segCtx.projectId || meta.projectId || null),
        });
      }
    } else if (speechBursts.size) {
      for (const burst of speechBursts.values()) {
        const prev = videoTimeline.at(-1);
        const samePausedMoment = prev &&
          prev.projectId === burst.projectId &&
          prev.targetId === burst.itemId &&
          Number.isFinite(prev.videoEndSec) &&
          Number.isFinite(burst.videoStartSec) &&
          Math.abs(prev.videoEndSec - burst.videoStartSec) <= 0.15 &&
          Math.abs(burst.videoStartSec - burst.videoEndSec) <= 0.15 &&
          (burst.startMs - prev.endMs) <= 4000;
        if (samePausedMoment) {
          prev.endMs = Math.max(prev.endMs, burst.endMs);
          if (!prev.keyframe && burst.keyframe) prev.keyframe = burst.keyframe;
          continue;
        }
        videoTimeline.push({
          source: "vad",
          projectId: burst.projectId || meta.projectId || null,
          targetId: burst.itemId || null,
          startMs: burst.startMs,
          endMs: burst.endMs,
          videoStartSec: burst.videoStartSec,
          videoEndSec: burst.videoEndSec,
          text: burst.spoken || null,
          keyframe: burst.keyframe || null,
        });
      }
    }
  }
  const byProject = [...projectsMap.values()].map((p) => ({
    projectId: p.projectId,
    projectName: p.projectName,
    momentCount: p.momentCount,
    targets: [...p.targets.values()],
    keyframes: [...p.keyframes],
    spokenSegments: p.spokenSegments,
  }));
  const projectsTouched = byProject.map((p) => p.projectId).filter(Boolean);
  const summaryLines = [
    `# ${meta.title || meta.id}`, "",
    `${meta.mode} · ${meta.targetType} ${meta.targetId || ""} · ${meta.durationMs} ms · ${meta.status}${projectsTouched.length > 1 ? ` · global (${projectsTouched.join(", ")})` : ""}`,
    "", speech.text.slice(0, 1600),
  ];
  if (projectsTouched.length > 1 || byProject.some((p) => p.targets.length > 1)) {
    summaryLines.push("", "## By project & target");
    for (const p of byProject) {
      const targetList = p.targets.map((t) => `${t.mode || "project"}:${t.targetId || t.itemId || "root"}`).join(", ");
      summaryLines.push(`- ${p.projectId} (${p.momentCount} events · ${p.keyframes.length} keyframes): ${targetList}`);
    }
  }
  if (videoTimeline.length) {
    summaryLines.push("", "## Video timeline");
    for (const row of videoTimeline.slice(0, 40)) {
      const range = row.videoEndSec !== null && row.videoEndSec !== row.videoStartSec
        ? `@${fmtVideoSec(row.videoStartSec)}–${fmtVideoSec(row.videoEndSec)}`
        : `@${fmtVideoSec(row.videoStartSec)}`;
      summaryLines.push(`- video ${range} (rec ${row.startMs} ms) ${row.text || ""} ${row.keyframe || ""}`.trimEnd());
    }
  }
  summaryLines.push(
    ...moments.slice(0, 40).map(m => {
      const vTag = Number.isFinite(m.videoTimeSec) ? `video @${fmtVideoSec(m.videoTimeSec)}` : "";
      return `- ${m.tMs} ms · ${m.type} ${vTag} ${m.assetPath || ""} ${m.spoken || ""} ${m.keyframe || ""}`.replace(/\s+/g, " ").trimEnd();
    }),
  );
  const summaryMarkdown = summaryLines.join("\n").trimEnd() + "\n";
  return {
    version: 1, recordingId: meta.id, projectId: meta.projectId, createdAt: meta.createdAt,
    status: meta.status, durationMs: meta.durationMs, scope: meta.scope, preferredMedia: preferredMedia(meta, agentVariant),
    target: Object.fromEntries(["mode", "targetType", "targetId", "bundleId", "itemId", "initialContext"].map(k => [k, meta[k]])),
    projectsTouched, byProject,
    mediaInspect: [...assets.values()], transcript: speech, keyframes, moments,
    ...(videoTimeline.length ? { videoTimeline } : {}),
    summaryMarkdown,
  };
}
