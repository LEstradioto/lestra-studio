import { ui } from "../../core/context.mjs";

export let session = null;

export function setSession(next) {
  session = next;
}

const MAX_EVENTS = 100_000;

export function nowMs() {
  return session ? Math.max(0, Math.round(performance.now() - session.startPerf)) : 0;
}

export function clamp01(v) {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
}

export function round3(v) {
  return Math.round(clamp01(v) * 1000) / 1000;
}

export function compactContextSnapshot(ctx) {
  if (!ctx) return {};
  const out = {
    mode: ctx.mode || ui.mode || "",
    projectId: ctx.projectId || ui.projectId || "",
    projectName: ctx.projectName || "",
    targetType: ctx.targetType || "",
    targetId: ctx.targetId || "",
    bundleId: ctx.bundleId || "",
    itemId: ctx.itemId || ctx.targetId || "",
    title: ctx.title || "",
    variant: ctx.variant || "",
    lens: ctx.lens || "",
    zoom: Number(ctx.zoom || 1),
    pan: ctx.pan || { x: 0, y: 0 },
    assetType: ctx.assetType || "",
    assetPath: ctx.assetPath || "",
  };
  if (ctx.mode === "reels" || ctx.assetType === "video") {
    out.videoTimeSec = Number.isFinite(ctx.videoTimeSec) ? Math.round(ctx.videoTimeSec * 20) / 20 : 0;
    out.videoPaused = Boolean(ctx.videoPaused);
    out.playbackRate = Number(ctx.playbackRate || 1);
  }
  return out;
}

export function pushEvent(ev) {
  if (!session || !ev || typeof ev.type !== "string") return;
  if ((session.capturedEventCount || 0) >= MAX_EVENTS) return;
  session.capturedEventCount = (session.capturedEventCount || 0) + 1;
  session.events.push({ ...ev, tMs: Number.isFinite(ev.tMs) ? Math.max(0, Math.round(ev.tMs)) : nowMs() });
}
