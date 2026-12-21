// Pointer gestures for the Spatial Canvas: pan, pinch, select, move, resize, draw, place and erase.
// Board ink goes to the layout sidecar. Ink drawn over a video picture becomes a real frame annotation.
import { addVideoStroke, beginVideoFrame, history } from "./actions.mjs";
import { rectFromPoints, rectsIntersect, resample } from "./geometry.mjs";
import { LABEL_W, NOTE } from "./model.mjs";
import { NOTE_INPUT_ID } from "./notes.mjs";

export const TOOLS = ["select", "hand", "pen", "arrow", "box", "sticky", "text", "eraser"];
export const INKS = ["ink", "coral", "amber", "emerald", "indigo"];
const DRAW = { pen: "pen", arrow: "arrow", box: "box" };
const FRAME_TOOL = { pen: "pen", arrow: "arrow", box: "rect" };
const BOARD = 50000, MAX_PEN_POINTS = 200;
const clampBoard = value => Math.round(Math.min(BOARD, Math.max(-BOARD, value)) * 10) / 10;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const markId = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const NATIVE = "[data-interactive], textarea, input, select, a[href]";

export function createTools({ viewport, camera, scene, getProject, onChange }) {
  const pointers = new Map();
  let tool = "select", color = "coral", panHeld = false, panned = false;
  let gesture = null, pinch = null, lastTap = { key: "", at: 0 }, drawToken = 0;

  const worldAt = event => camera.clientToWorld(event.clientX, event.clientY);
  const screenAt = event => camera.local(event.clientX, event.clientY);

  function setTool(next) {
    if (!TOOLS.includes(next) || next === tool) return;
    cancelGesture();
    tool = next;
    viewport.dataset.tool = tool;
    if (tool !== "select") scene.select([]);
    onChange?.();
  }
  function setColor(next) {
    if (!INKS.includes(next)) return;
    color = next;
    onChange?.();
  }

  // ---------- move and resize ----------
  /** Everything a move carries: the keys themselves plus notes the reviewer pinned beside a moved card. */
  function snapshot(keys) {
    const all = new Set(keys);
    for (const key of keys) {
      if (scene.kindOf(key) !== "card") continue;
      for (const note of scene.model.notes) if (note.target === key && scene.position(note.key)) all.add(note.key);
    }
    const items = [];
    for (const key of all) {
      const kind = scene.kindOf(key), rect = scene.rectOf(key);
      if (!kind || !rect) continue;
      if (kind === "mark") {
        items.push({ key, kind, mark: scene.markOf(key) });
        continue;
      }
      const before = scene.position(key);
      const label = kind === "note" && scene.entry(key).model.label;
      const size = kind === "card" ? (before?.w ? { w: before.w } : {})
        : label ? { w: before?.w || LABEL_W } : { w: before?.w || NOTE.w, h: before?.h || NOTE.h };
      items.push({ key, kind, before, base: { x: rect.x, y: rect.y, ...size } });
    }
    return items;
  }
  const shifted = (item, dx, dy) => (item.kind === "mark"
    ? { ...item.mark, points: item.mark.points.map(([x, y, ...rest]) => [clampBoard(x + dx), clampBoard(y + dy), ...rest]) }
    : { ...item.base, x: clampBoard(item.base.x + dx), y: clampBoard(item.base.y + dy) });

  function previewMove(items, dx, dy) {
    for (const item of items) {
      if (item.kind === "mark") scene.previewMark(shifted(item, dx, dy));
      else scene.preview(item.key, shifted(item, dx, dy));
    }
  }

  function commitMove(items, dx, dy, immediate = false) {
    const nodes = items.filter(item => item.kind !== "mark"), inks = items.filter(item => item.kind === "mark");
    const forward = new Map(nodes.map(item => [item.key, { before: item.before, after: shifted(item, dx, dy) }]));
    const backward = new Map([...forward].map(([key, change]) => [key, { before: change.after, after: change.before }]));
    const moved = inks.map(item => shifted(item, dx, dy)), originals = inks.map(item => item.mark);
    const run = (positions, marks, now) => {
      scene.commitPositions(positions, { record: false, immediate: now });
      if (marks.length) scene.writeMarks(marks, [], false);
    };
    run(forward, moved, immediate);
    history.push({ undo: () => run(backward, originals, true), redo: () => run(forward, moved, true) });
  }

  function resized(g, point) {
    const { rect, corner, nodeKind, label } = g;
    const dx = point.x - g.start.x, dy = point.y - g.start.y;
    const west = corner.includes("w"), north = corner.includes("n");
    if (nodeKind === "card") {
      const w = clamp(rect.w + (west ? -dx : dx), 260, 1400), hgt = rect.h * (w / rect.w);
      return { x: clampBoard(west ? rect.x + rect.w - w : rect.x), y: clampBoard(north ? rect.y + rect.h - hgt : rect.y), w: Math.round(w) };
    }
    const w = clamp(rect.w + (west ? -dx : dx), 140, 640);
    const x = clampBoard(west ? rect.x + rect.w - w : rect.x);
    if (label) return { x, y: clampBoard(rect.y), w: Math.round(w) };
    const hgt = clamp(rect.h + (north ? -dy : dy), 80, 900);
    return { x, y: clampBoard(north ? rect.y + rect.h - hgt : rect.y), w: Math.round(w), h: Math.round(hgt) };
  }

  // ---------- drawing ----------
  function startDraw(event, point) {
    const frame = scene.videoAt(point);
    if (frame) {
      frame.video.pause();
      frame.base = beginVideoFrame(getProject(), frame.card, frame.video);
      scene.entry(frame.card.key)?.view.el.toggleAttribute("data-touched", true);
    }
    const pic = frame?.picture;
    const fit = p => (pic ? { x: clamp(p.x, pic.x, pic.x + pic.w), y: clamp(p.y, pic.y, pic.y + pic.h) } : p);
    const first = fit(point);
    const pressure = event.pointerType === "pen" && event.pressure ? [Math.round(event.pressure * 100) / 100] : [];
    gesture = {
      kind: "draw", id: event.pointerId, frame, fit, token: ++drawToken,
      mark: {
        id: "draft", type: DRAW[tool], color, size: Math.round(clamp((tool === "pen" ? 5 : 4) / camera.z, 2, 24) * 10) / 10,
        points: [[first.x, first.y, ...pressure]],
      },
    };
    scene.setDraftMark(gesture.mark);
  }

  function extendDraw(g, event) {
    const point = g.fit(worldAt(event)), points = g.mark.points;
    if (g.mark.type !== "pen") g.mark.points = [points[0], [point.x, point.y]];
    else {
      const last = points[points.length - 1];
      if (Math.hypot(point.x - last[0], point.y - last[1]) < 1.5 / camera.z) return;
      points.push(event.pointerType === "pen" && event.pressure ? [point.x, point.y, Math.round(event.pressure * 100) / 100] : [point.x, point.y]);
    }
    scene.setDraftMark(g.mark);
  }

  function finishDraw(g) {
    const { mark, frame } = g, proj = getProject();
    const [a, b] = [mark.points[0], mark.points[mark.points.length - 1]];
    const span = mark.type === "pen"
      ? Math.max(...mark.points.map(p => Math.hypot(p[0] - a[0], p[1] - a[1])))
      : Math.hypot(b[0] - a[0], b[1] - a[1]);
    const clear = () => { if (drawToken === g.token) scene.setDraftMark(null); };
    if (!proj || mark.points.length < 2 || span < 6 / camera.z) return clear();
    if (frame) {
      const pic = frame.picture;
      const stroke = {
        tool: FRAME_TOOL[mark.type], color: mark.color,
        points: mark.points.map(([x, y]) => ({ x: (x - pic.x) / pic.w, y: (y - pic.y) / pic.h })),
      };
      // The drawn shape stays on screen until the saved annotation paints it on the frame.
      return addVideoStroke(proj, frame.card, frame.video, stroke, frame.base).finally(clear);
    }
    clear();
    const points = (mark.type === "pen" ? resample(mark.points, MAX_PEN_POINTS) : mark.points)
      .map(([x, y, ...rest]) => [clampBoard(x), clampBoard(y), ...rest]);
    const saved = { ...mark, id: markId(), points };
    scene.writeMarks([saved], [], true, [], [saved.id]);
  }

  // ---------- gestures ----------
  function cancelGesture() {
    const g = gesture;
    gesture = null;
    viewport.removeAttribute("data-panning");
    if (!g) return false;
    if (g.kind === "move" && g.items) {
      scene.setLift(g.items.map(item => item.key), false);
      scene.dropPreview(g.items.filter(item => item.kind !== "mark").map(item => item.key), g.items.filter(item => item.kind === "mark").map(item => item.mark.id));
    } else if (g.kind === "resize") scene.dropPreview([g.key]);
    else if (g.kind === "draw") scene.setDraftMark(null);
    else if (g.kind === "marquee") scene.setMarquee(null);
    else if (g.kind === "erase") scene.setErasing([]);
    return true;
  }

  function startSelect(event, sp, wp) {
    const handle = event.target.closest?.("[data-handle]");
    const only = scene.selection.length === 1 ? scene.selection[0] : "";
    if (handle && only && scene.entry(only)) {
      const entry = scene.entry(only);
      gesture = {
        kind: "resize", id: event.pointerId, key: only, corner: handle.dataset.handle, start: wp,
        rect: { ...scene.rectOf(only) }, before: scene.position(only), nodeKind: entry.kind, label: Boolean(entry.model.label),
      };
      return;
    }
    const key = scene.hit(wp);
    if (key) {
      const selected = scene.selection.includes(key);
      if (event.shiftKey) scene.select(selected ? scene.selection.filter(other => other !== key) : [...scene.selection, key]);
      else if (!selected) scene.select([key]);
      gesture = { kind: "move", id: event.pointerId, key, start: sp, items: null, wasSelected: selected, shift: event.shiftKey };
    } else if (event.pointerType === "touch") {
      gesture = { kind: "pan", id: event.pointerId, last: sp, start: sp, clearOnTap: true };
    } else {
      gesture = { kind: "marquee", id: event.pointerId, start: wp, startScreen: sp, keep: event.shiftKey ? [...scene.selection] : [], moved: false };
    }
  }

  function onDown(event) {
    if (event.target.closest?.(NATIVE)) return;
    if (event.pointerType === "mouse" && event.button === 2) return;
    const active = document.activeElement;
    if (active?.id === NOTE_INPUT_ID) active.blur();
    const sp = screenAt(event), wp = worldAt(event);
    pointers.set(event.pointerId, sp);
    try { viewport.setPointerCapture(event.pointerId); } catch { /* synthetic pointers cannot be captured */ }
    if (event.pointerType === "touch" && pointers.size === 2) {
      cancelGesture();
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
      return;
    }
    if (gesture || pinch) return;
    if (event.button === 1 || panHeld || tool === "hand") {
      gesture = { kind: "pan", id: event.pointerId, last: sp, start: sp };
      if (event.button === 1) event.preventDefault();
    } else if (tool === "select") startSelect(event, sp, wp);
    else if (DRAW[tool]) startDraw(event, wp);
    else if (tool === "eraser") {
      gesture = { kind: "erase", id: event.pointerId, keys: new Set() };
      erase(gesture, wp);
    } else gesture = { kind: "place", id: event.pointerId, start: sp, point: wp };
    if (gesture?.kind === "pan") viewport.toggleAttribute("data-panning", true);
  }

  function erase(g, point) {
    const key = scene.hit(point, { marksOnly: true });
    if (!key || g.keys.has(key)) return;
    g.keys.add(key);
    scene.setErasing(g.keys);
  }

  function onMove(event) {
    if (!pointers.has(event.pointerId)) return;
    const sp = screenAt(event);
    pointers.set(event.pointerId, sp);
    if (pinch) {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1, mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      camera.panBy(mid.x - pinch.mid.x, mid.y - pinch.mid.y);
      camera.zoomAt(mid.x, mid.y, distance / pinch.distance, true);
      pinch = { distance, mid };
      return;
    }
    const g = gesture;
    if (!g || g.id !== event.pointerId) return;
    if (g.kind === "pan") {
      camera.panBy(sp.x - g.last.x, sp.y - g.last.y);
      g.last = sp;
      if (Math.hypot(sp.x - g.start.x, sp.y - g.start.y) > 6) {
        g.clearOnTap = false;
        panned = true;
      }
    } else if (g.kind === "move") {
      if (!g.items) {
        if (Math.hypot(sp.x - g.start.x, sp.y - g.start.y) < (event.pointerType === "touch" ? 9 : 4)) return;
        if (!scene.selection.includes(g.key)) scene.select([...scene.selection, g.key]);
        g.items = snapshot(scene.selection);
        scene.setLift(g.items.map(item => item.key), true);
      }
      g.dx = (sp.x - g.start.x) / camera.z;
      g.dy = (sp.y - g.start.y) / camera.z;
      previewMove(g.items, g.dx, g.dy);
    } else if (g.kind === "resize") {
      g.after = resized(g, worldAt(event));
      scene.preview(g.key, g.after);
    } else if (g.kind === "marquee") {
      if (!g.moved && Math.hypot(sp.x - g.startScreen.x, sp.y - g.startScreen.y) < 4) return;
      g.moved = true;
      const rect = rectFromPoints(g.start, worldAt(event));
      scene.setMarquee(rect);
      scene.select([...g.keep, ...scene.keys().filter(key => {
        const other = scene.rectOf(key);
        return other && rectsIntersect(rect, other);
      })]);
    } else if (g.kind === "draw") extendDraw(g, event);
    else if (g.kind === "erase") erase(g, worldAt(event));
  }

  function tap(g) {
    const now = performance.now(), again = lastTap.key === g.key && now - lastTap.at < 420;
    lastTap = { key: again ? "" : g.key, at: now };
    if (again) {
      if (scene.kindOf(g.key) === "note") scene.editExisting(g.key);
      else if (scene.rectOf(g.key)) camera.fit(scene.rectOf(g.key), { maxZoom: 1.2 });
    } else if (!g.shift && g.wasSelected && scene.selection.length > 1) scene.select([g.key]);
  }

  function onUp(event) {
    const sp = pointers.get(event.pointerId);
    pointers.delete(event.pointerId);
    if (pinch) {
      if (!pointers.size) pinch = null;
      return;
    }
    const g = gesture;
    if (!g || g.id !== event.pointerId) return;
    if (event.type === "pointercancel") return void cancelGesture();
    gesture = null;
    viewport.removeAttribute("data-panning");
    if (g.kind === "pan") {
      if (g.clearOnTap) scene.select([]);
    } else if (g.kind === "move") {
      if (!g.items) return tap(g);
      scene.setLift(g.items.map(item => item.key), false);
      commitMove(g.items, g.dx || 0, g.dy || 0);
    } else if (g.kind === "resize") {
      if (g.after) scene.commitPositions(new Map([[g.key, { before: g.before, after: g.after }]]));
    } else if (g.kind === "marquee") {
      scene.setMarquee(null);
      if (!g.moved && !g.keep.length) scene.select([]);
    } else if (g.kind === "draw") finishDraw(g);
    else if (g.kind === "erase") {
      const marks = [...g.keys].map(scene.markOf).filter(Boolean);
      scene.setErasing([]);
      scene.writeMarks([], marks.map(mark => mark.id), true, marks, []);
    } else if (g.kind === "place" && sp && Math.hypot(sp.x - g.start.x, sp.y - g.start.y) < 10) {
      const type = tool === "text" ? "text" : "sticky";
      setTool("select");
      scene.startNote(g.point, type);
    }
  }

  function onWheel(event) {
    event.preventDefault();
    const p = screenAt(event), unit = event.deltaMode === 1 ? 16 : 1;
    if (event.ctrlKey || event.metaKey) camera.zoomAt(p.x, p.y, Math.exp(-event.deltaY * unit * 0.01), true);
    else camera.panBy(-event.deltaX * unit, -event.deltaY * unit);
  }

  // Trackpad pinch in desktop Safari arrives as gesture events. Touch pinches are handled above.
  let gestureScale = 1;
  function onGesture(event) {
    event.preventDefault();
    if (pointers.size) return;
    if (event.type === "gesturestart") gestureScale = 1;
    const p = screenAt(event);
    camera.zoomAt(p.x, p.y, event.scale / gestureScale, true);
    gestureScale = event.scale;
  }

  const listeners = [
    ["pointerdown", onDown], ["pointermove", onMove], ["pointerup", onUp], ["pointercancel", onUp],
    ["wheel", onWheel, { passive: false }], ["gesturestart", onGesture], ["gesturechange", onGesture],
    ["contextmenu", event => { if (!event.target.closest?.(NATIVE)) event.preventDefault(); }],
  ];
  for (const [type, fn, options] of listeners) viewport.addEventListener(type, fn, options);
  viewport.dataset.tool = tool;

  return {
    get tool() { return tool; },
    get color() { return color; },
    get busy() { return Boolean(gesture || pinch); },
    setTool, setColor,
    /** Hold Space to pan with any tool. Releasing reports whether the board actually moved. */
    holdPan(on) {
      if (on === panHeld) return false;
      panHeld = on;
      viewport.toggleAttribute("data-pan-ready", on);
      if (on) panned = false;
      return panned;
    },
    /** Step back one level: running gesture, then tool, then selection. False when nothing was open. */
    cancel() {
      if (cancelGesture()) return true;
      if (tool !== "select") return setTool("select"), true;
      if (scene.selection.length) return scene.select([]), true;
      return false;
    },
    deleteSelection() {
      const keys = scene.selection;
      const marks = keys.map(scene.markOf).filter(Boolean);
      const notes = keys.filter(key => scene.kindOf(key) === "note");
      if (!marks.length && !notes.length) return false;
      if (marks.length) scene.writeMarks([], marks.map(mark => mark.id), true, marks, []);
      scene.removeNotes(notes);
      scene.select([]);
      return true;
    },
    nudge(dx, dy) {
      const items = snapshot(scene.selection);
      if (!items.length) return false;
      commitMove(items, dx, dy);
      return true;
    },
    selectAll() {
      if (tool !== "select") setTool("select");
      scene.select(scene.keys());
    },
    dispose() {
      cancelGesture();
      for (const [type, fn, options] of listeners) viewport.removeEventListener(type, fn, options);
    },
  };
}
