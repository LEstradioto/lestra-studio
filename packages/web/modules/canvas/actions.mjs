// Everything the Spatial Canvas writes: review decisions, real annotations, frame drawings and the
// layout sidecar. Each call goes to the same endpoint Stage uses, so both lenses stay one source of truth.
import { announce, currentProject, makeClientAnnId, projPath, req, send, toast } from "../../core/context.mjs";
import { t as tr } from "../../core/i18n.mjs";
import { applyResultState, refreshState } from "../../core/runtime.mjs";
import { drawStroke } from "../../ui/strokes.mjs";
import { waitVideoFrameReady } from "../reels/compare.mjs";
import { inkHex, noteWords } from "./model.mjs";

const enc = encodeURIComponent;
const MAX_FRAME_POINTS = 96;

/** Run a mutation, apply the state it returns, and turn a stale-content refusal into a refresh. */
async function guarded(run) {
  try {
    const res = await run();
    await applyResultState(res);
    return res;
  } catch (err) {
    const message = err?.code === "HAS_COMMENTS" ? tr("canvasDrawingKept")
      : err?.status === 409 ? tr("staleContent") : err?.message || tr("canvasSaveFailed");
    toast(message);
    announce(message, { immediate: true });
    await refreshState(null, { force: true }).catch(() => {});
    return null;
  }
}

// ---------- undo / redo ----------
const done = [], undone = [];
let onHistory = () => {};

export const history = {
  canUndo: () => done.length > 0,
  canRedo: () => undone.length > 0,
  watch(listener) { onHistory = listener; },
  push(entry) {
    done.push(entry);
    if (done.length > 60) done.shift();
    undone.length = 0;
    onHistory();
  },
  drop(entry) {
    const i = done.lastIndexOf(entry);
    if (i < 0) return;
    done.splice(i, 1);
    onHistory();
  },
  async undo() {
    const entry = done.pop();
    if (!entry) return false;
    undone.push(entry);
    onHistory();
    await entry.undo();
    return true;
  },
  async redo() {
    const entry = undone.pop();
    if (!entry) return false;
    done.push(entry);
    onHistory();
    await entry.redo();
    return true;
  },
  clear() {
    done.length = undone.length = 0;
    onHistory();
  },
};

// ---------- decisions ----------
const expected = card => ({
  ...(card.contentHash ? { expectedHash: card.contentHash } : {}),
  ...(card.round ? { expectedRound: card.round } : {}),
});

/** `status` is "approved", "adjust" or "" (back to undecided). The server rejects a stale hash with 409. */
export function decideCard(proj, card, status, openStage) {
  if (card.cluster === "design") {
    if (status === "approved" && card.needsPick) {
      openStage?.(card.key);
      toast(tr("canvasPickVariant"));
      return;
    }
    return guarded(() => send(projPath(proj, `/bundles/${enc(card.target.bundleId)}/decision`), "POST", {
      itemId: card.target.id,
      ...(card.displayedVariant && !card.needsPick ? { variant: card.displayedVariant } : {}),
      status: status === "approved" ? "approved" : status === "adjust" ? "needs_changes" : "pending",
      ...(card.pairHash ? { expectedPairHash: card.pairHash } : {}),
      ...(card.round ? { expectedRound: card.round } : {}),
    }));
  }
  if (card.cluster === "video") {
    return guarded(() => send(projPath(proj, `/reels/${enc(card.target.id)}`), "PATCH", {
      status: status === "approved" ? "approved_draft" : status === "adjust" ? "needs_changes" : "draft", ...expected(card),
    }));
  }
  return guarded(() => send(projPath(proj, `/texts/${enc(card.target.id)}`), "PATCH", {
    decision: status === "approved" ? "approved" : status === "adjust" ? "needs_changes" : "pending", ...expected(card),
  }));
}

// ---------- layout sidecar ----------
let pending = null, flushTimer = 0, saving = Promise.resolve();

function flushLayout({ keepalive = false } = {}) {
  clearTimeout(flushTimer);
  flushTimer = 0;
  const batch = pending;
  pending = null;
  if (!batch) return saving;
  const { projectId, settle, ...patch } = batch;
  const write = async () => {
    try {
      const res = await req(`/api/projects/${enc(projectId)}/canvas-layout`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch), keepalive,
      });
      settle(true, res.layout);
      await applyResultState(res);
    } catch (err) {
      settle(false);
      toast(err?.message || tr("canvasSaveFailed"));
      await refreshState(null, { force: true }).catch(() => {});
    }
  };
  saving = keepalive ? write() : saving.then(write);
  return saving;
}

/**
 * Queue a layout patch. Drags coalesce into one debounced PATCH; `onSettle(ok)` runs once the
 * server answered, which is when the board may drop its local copy of those positions.
 */
export function saveLayout(proj, patch, { immediate = false, keepalive = false, onSettle } = {}) {
  if (pending && pending.projectId !== proj.id) flushLayout();
  const before = pending?.settle;
  pending = {
    projectId: proj.id,
    settle: (ok, layout) => { before?.(ok, layout); onSettle?.(ok, layout); },
    positions: { ...pending?.positions, ...patch.positions },
    removePositions: [...(pending?.removePositions || []), ...(patch.removePositions || [])],
    addMarks: [...(pending?.addMarks || []).filter(mark => !(patch.addMarks || []).some(next => next.id === mark.id)), ...(patch.addMarks || [])],
    removeMarks: [...(pending?.removeMarks || []), ...(patch.removeMarks || [])],
    ...(patch.reset || pending?.reset ? { reset: true } : {}),
  };
  // A key cannot be both written and removed: the later instruction wins.
  for (const key of patch.removePositions || []) delete pending.positions[key];
  pending.removePositions = pending.removePositions.filter(key => !Object.hasOwn(patch.positions || {}, key));
  pending.addMarks = pending.addMarks.filter(mark => !(patch.removeMarks || []).includes(mark.id));
  clearTimeout(flushTimer);
  if (immediate) return flushLayout({ keepalive });
  flushTimer = setTimeout(flushLayout, 450);
  return saving;
}

/** Send what is queued right away. `keepalive` lets the request outlive a page that is hiding. */
export function flushLayoutNow({ keepalive = false } = {}) {
  return pending ? flushLayout({ keepalive }) : saving;
}

// ---------- annotations ----------
const annPath = (proj, id = "") => projPath(proj, `/annotations${id ? `/${enc(id)}` : ""}`);
const MAX_KEEPALIVE_BYTES = 60 * 1024;
const noteWriters = new Map();

export function pendingNoteText(projId, id) {
  const w = noteWriters.get(`${projId}:${id}`);
  if (!w) return null;
  return w.desired?.text ?? w.inFlightText ?? null;
}

function resolveWaiters(waiters, value) {
  for (const done of waiters) done(value);
}

function runNoteWriter(key, w) {
  let run;
  run = (async () => {
    try {
      while (w.desired) {
        const snap = w.desired;
        w.desired = null;
        const waiters = w.waiters.splice(0);
        const payload = JSON.stringify(snap.body);
        const useKeepalive = snap.keepalive && new TextEncoder().encode(payload).length <= MAX_KEEPALIVE_BYTES;
        const controller = !useKeepalive && typeof AbortController !== "undefined" ? new AbortController() : null;
        const token = ++w.nextToken;
        w.controller = controller;
        w.inFlightToken = token;
        w.inFlightText = snap.text;
        let res = null;
        try {
          res = await req(snap.path, {
            method: snap.method,
            ...(useKeepalive ? { keepalive: true } : {}),
            ...(controller ? { signal: controller.signal } : {}),
            headers: { "Content-Type": "application/json" },
            body: payload,
          });
          if (!w.desired) await applyResultState(res);
        } catch (err) {
          if (err?.name !== "AbortError") {
            const message = err?.status === 409 ? tr("staleContent") : err?.message || tr("canvasSaveFailed");
            toast(message);
            announce(message, { immediate: true });
            if (!w.desired) await refreshState(null, { force: true }).catch(() => {});
          }
          res = null;
        } finally {
          if (w.controller === controller) w.controller = null;
          if (w.inFlightToken === token) w.inFlightText = null;
        }
        resolveWaiters(waiters, res);
      }
    } finally {
      if (w.running === run) {
        w.running = null;
        if (w.desired) runNoteWriter(key, w);
        else if (!w.waiters.length) noteWriters.delete(key);
      }
    }
  })();
  w.running = run;
}

// One writer per annotation. Serializes overlapping autosaves so a slow earlier save can never
// overwrite newer text, retries naturally after a failure, and uses keepalive only on pagehide.
function queueNoteWrite(proj, id, job, { keepalive = false } = {}) {
  const key = `${proj.id}:${id}`;
  let w = noteWriters.get(key);
  if (!w) {
    w = { running: null, desired: null, inFlightText: null, inFlightToken: 0, nextToken: 0, controller: null, waiters: [] };
    noteWriters.set(key, w);
  }
  w.desired = { ...job, keepalive };
  if (keepalive && w.controller) {
    try { w.controller.abort(); } catch {}
  }
  const promise = new Promise(resolve => w.waiters.push(resolve));
  if (keepalive && w.running) {
    const snap = w.desired;
    w.desired = null;
    const waiters = w.waiters.splice(0);
    const payload = JSON.stringify(snap.body);
    const useKeepalive = new TextEncoder().encode(payload).length <= MAX_KEEPALIVE_BYTES;
    const token = ++w.nextToken;
    w.inFlightToken = token;
    w.inFlightText = snap.text;
    const kp = req(snap.path, {
      method: snap.method,
      ...(useKeepalive ? { keepalive: true } : {}),
      headers: { "Content-Type": "application/json" },
      body: payload,
    }).then(res => {
      if (w.inFlightToken === token) w.inFlightText = null;
      if (!w.desired) applyResultState(res).catch(() => {});
      resolveWaiters(waiters, res);
    }).catch(() => {
      if (w.inFlightToken === token) w.inFlightText = null;
      resolveWaiters(waiters, null);
    });
    const tracked = kp.finally(() => {
      if (w.running === tracked) w.running = null;
      if (w.desired) runNoteWriter(key, w);
      else if (!w.waiters.length) noteWriters.delete(key);
    });
    w.running = tracked;
    return promise;
  }
  if (!w.running) runNoteWriter(key, w);
  return promise;
}

export async function createNote(proj, { id = makeClientAnnId(), target, text, quote, timeSec }, opts = {}) {
  const session = typeof opts === "object" && opts?.session
    ? opts.session
    : { entry: null, pending: 0, committed: false };
  const pushUndo = typeof opts === "boolean" ? opts : opts?.pushUndo !== false;
  const keepalive = typeof opts === "object" && Boolean(opts?.keepalive);
  const body = {
    id, text,
    targetType: target?.type || "project",
    targetId: target?.id || proj.id,
    ...(target?.bundleId ? { bundleId: target.bundleId } : {}),
    ...(quote ? { quote } : {}),
    ...(Number.isFinite(timeSec) ? { timeSec } : {}),
  };
  session.pending++;
  if (pushUndo && !session.entry) {
    const key = `${proj.id}:${id}`;
    session.entry = {
      undo: async () => {
        await noteWriters.get(key)?.running?.catch?.(() => {});
        return guarded(() => req(annPath(proj, id), { method: "DELETE" }));
      },
      redo: () => guarded(() => send(annPath(proj, id) + "/restore", "POST")),
    };
    history.push(session.entry);
  }
  const res = await queueNoteWrite(proj, id, { path: annPath(proj), method: "POST", body, text }, { keepalive });
  session.pending--;
  if (res) {
    session.committed = true;
    return res.annotation || null;
  }
  if (session.pending === 0 && !session.committed && session.entry) {
    history.drop(session.entry);
    session.entry = null;
  }
  return null;
}

export async function editNote(proj, ann, text, { originalText = ann.text, session = null, keepalive = false } = {}) {
  const s = session || { entry: null, pending: 0, committed: false };
  const write = (value, extra) => queueNoteWrite(proj, ann.id, { path: annPath(proj, ann.id), method: "PATCH", body: { text: value }, text: value }, extra);
  s.pending++;
  if (s.entry) {
    s.entry.after = text;
  } else {
    const entry = {
      after: text,
      undo: () => write(originalText),
      redo: () => write(entry.after),
    };
    s.entry = entry;
    history.push(entry);
  }
  const res = await write(text, { keepalive });
  s.pending--;
  if (res) {
    s.committed = true;
    return true;
  }
  if (s.pending === 0 && !s.committed && s.entry) {
    history.drop(s.entry);
    s.entry = null;
  }
  return false;
}

export function resolveNote(proj, ann) {
  const set = status => guarded(() => send(annPath(proj, ann.id), "PATCH", { status }));
  history.push({ undo: () => set("open"), redo: () => set("resolved") });
  toast(tr("canvasNoteResolved"));
  return set("resolved");
}

export function deleteNote(proj, ann, position) {
  const key = `ann:${ann.id}`;
  const remove = async () => {
    const res = await guarded(() => req(annPath(proj, ann.id), { method: "DELETE" }));
    if (res && position) saveLayout(proj, { removePositions: [key] });
  };
  const restore = async () => {
    const res = await guarded(() => send(annPath(proj, ann.id) + "/restore", "POST"));
    if (res && position) saveLayout(proj, { positions: { [key]: position } }, { immediate: true });
  };
  history.push({ undo: restore, redo: remove });
  toast(tr("canvasNoteDeleted"));
  return remove();
}

// ---------- drawing on a paused video frame ----------
const inkSessions = new Map(); // same key as the clean frame, independent of the current playhead

function framePayload(stroke) {
  const r4 = n => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
  const step = Math.max(1, (stroke.points.length - 1) / (MAX_FRAME_POINTS - 1));
  const points = [];
  for (let i = 0; points.length < MAX_FRAME_POINTS && Math.round(i) < stroke.points.length; i += step) points.push(stroke.points[Math.round(i)]);
  points[points.length - 1] = stroke.points[stroke.points.length - 1];
  const xs = stroke.points.map(p => p.x), ys = stroke.points.map(p => p.y);
  return {
    tool: stroke.tool, color: stroke.color, pointsCount: stroke.points.length,
    bbox: { x: r4(Math.min(...xs)), y: r4(Math.min(...ys)), w: r4(Math.max(...xs) - Math.min(...xs)), h: r4(Math.max(...ys) - Math.min(...ys)) },
    points: points.map(p => ({ x: r4(p.x), y: r4(p.y) })),
  };
}

const frames = new Map();

function capture(key, video) {
  const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
  const base = document.createElement("canvas");
  base.width = Math.max(1, Math.round(video.videoWidth * scale));
  base.height = Math.max(1, Math.round(video.videoHeight * scale));
  base.getContext("2d").drawImage(video, 0, 0, base.width, base.height);
  frames.set(key, base);
  if (frames.size > 24) frames.delete(frames.keys().next().value);
  return base;
}

export function beginVideoFrame(proj, card, video) {
  const time = video.currentTime || 0;
  const t = Math.round(time * 100) / 100;
  const key = JSON.stringify([proj.id, card.target.id, card.src, t]);
  if (!frames.has(key) && !video.seeking && video.readyState >= 2 && video.videoWidth) capture(key, video);
  return { key, t, time, src: video.currentSrc || card.src };
}

async function baseFrame({ key, time, src }) {
  if (frames.has(key)) return frames.get(key);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.src = src;
  try {
    if (!await waitVideoFrameReady(video, 5000)) throw new Error(tr("frameLoadingHint"));
    video.currentTime = time;
    if (!await waitVideoFrameReady(video, 5000) || video.seeking || Math.abs(video.currentTime - time) > 0.01) {
      throw new Error(tr("frameLoadingHint"));
    }
    return capture(key, video);
  } finally {
    video.removeAttribute("src");
    video.load();
  }
}

function composeFrame(base, strokes) {
  const out = document.createElement("canvas");
  out.width = base.width;
  out.height = base.height;
  const c2d = out.getContext("2d");
  c2d.drawImage(base, 0, 0);
  for (const stroke of strokes) drawStroke(c2d, stroke, { x: 0, y: 0, w: out.width, h: out.height });
  const png = out.toDataURL("image/png");
  return png.length * 0.75 > 3.2 * 1024 * 1024 ? out.toDataURL("image/jpeg", 0.86) : png;
}

async function saveInk(proj, card, session, strokes) {
  const { annId, frame } = session;
  const live = currentProject();
  const notes = live?.id === proj.id ? live.annotations || [] : [];
  const note = notes.find(a => a.id === annId);
  if (!strokes.length) {
    if (notes.some(a => a.parentId === annId) || (note && noteWords(note))) {
      toast(tr("canvasDrawingKept"));
      return null;
    }
    const result = await req(annPath(proj, annId) + "?strokeOnly", { method: "DELETE" });
    session.deleted = true;
    session.deletedStrokes = session.persisted;
    return result;
  }
  if (session.deleted) {
    try {
      const result = await send(annPath(proj, annId) + "/restore", "POST");
      session.deleted = false;
      if (session.deletedStrokes.length === strokes.length && strokes.every((s, i) => s === session.deletedStrokes[i])) return result;
    } catch (err) {
      if (err?.status !== 404 && !/not found/i.test(String(err?.message || ""))) throw err;
      session.deleted = false;
      session.annId = makeClientAnnId();
    }
  }
  const base = await baseFrame(frame);
  return send(annPath(proj), "POST", {
    id: session.annId, targetType: "reel", targetId: card.target.id, timeSec: frame.t,
    preserveText: true, frameDataUrl: composeFrame(base, strokes), frameStrokes: strokes.map(framePayload),
    ...(card.noteVersion ? { reelVersion: card.noteVersion } : {}),
    ...(card.hasFps ? { timecodeFps: card.fps } : {}),
  });
}

// One writer per annotation. Each iteration snapshots immutable strokes, skipping superseded saves.
function queueInk(proj, card, session) {
  if (session.running) return session.running;
  session.running = (async () => {
    try {
      for (;;) {
        const strokes = session.strokes;
        const res = await guarded(() => saveInk(proj, card, session, strokes));
        if (res) {
          session.saved = Boolean(strokes.length);
          session.persisted = strokes;
        }
        if (session.strokes === strokes) {
          session.strokes = session.persisted;
          break;
        }
      }
    } finally {
      session.running = null;
    }
  })();
  return session.running;
}

export function addVideoStroke(proj, card, video, stroke, frame = beginVideoFrame(proj, card, video)) {
  const key = frame.key;
  let session = inkSessions.get(key);
  const known = session && currentProject()?.annotations?.find(ann => ann.id === session.annId);
  if (!session || (!session.running && session.saved && known?.status !== "open")) {
    session = { annId: makeClientAnnId(), frame, strokes: [], persisted: [], saved: false };
    inkSessions.set(key, session);
    if (inkSessions.size > 60) inkSessions.delete(inkSessions.keys().next().value);
  }
  const shape = { tool: stroke.tool, color: inkHex(stroke.color), points: stroke.points };
  const apply = strokes => {
    session.strokes = strokes;
    return queueInk(proj, card, session);
  };
  history.push({
    undo: () => apply(session.strokes.filter(item => item !== shape)),
    redo: () => session.strokes.includes(shape) || apply([...session.strokes, shape]),
  });
  return apply([...session.strokes, shape]);
}
