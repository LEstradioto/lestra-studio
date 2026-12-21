// Keyed scene for the Spatial Canvas: cards and notes are DOM, ink and links are SVG, selection lives
// in screen space. It renders the live project state plus whatever the reviewer changed a moment ago.
import { makeClientAnnId } from "../../core/context.mjs";
import { createNote, deleteNote, editNote, history, resolveNote, saveLayout } from "./actions.mjs";
import { createCard, h } from "./cards.mjs";
import {
  arrowPaths, centerOf, inflate, linkLine, markBounds, markDistance, pointInRect, rectsIntersect, strokePath, unionRects,
} from "./geometry.mjs";
import { LABEL_W, NOTE, annKey, buildBoard, layoutBoard } from "./model.mjs";
import { createNoteView } from "./notes.mjs";

const SVG = "http://www.w3.org/2000/svg";
const svg = (tag, cls) => {
  const el = document.createElementNS(SVG, tag);
  if (cls) el.setAttribute("class", cls);
  return el;
};
const MARK = "mark:";
const BOARD = 50000;
const clampBoard = value => Math.round(Math.min(BOARD, Math.max(-BOARD, value)) * 10) / 10;
const TONE = { bundle_item: "amber", reel: "coral", text_doc: "indigo" };

export function createScene({ layers, camera, ctx }) {
  const views = new Map(); // key -> { kind: "card" | "note", view, model }
  const local = new Map(); // key -> position the server has not confirmed yet (null = back to automatic)
  const pendingNotes = new Map(); // key -> note created here, shown until its annotation arrives
  const localMarks = new Map(); // id -> mark not confirmed yet (null = erased)
  const markEls = new Map(), linkEls = new Map();
  const erasing = new Set();
  let proj = null, model = { cards: [], notes: [], byKey: new Map(), more: {} };
  let layout = { rects: new Map(), clusters: [] }, saved = {}, marks = [];
  let selection = [], draftMark = null, marquee = null, frame = 0, booted = false;
  // The layout the server last confirmed, used until the next state snapshot is applied
  // (a snapshot waits while a note is being typed, and a saved drag must not snap back meanwhile).
  let confirmed = null;

  // ---------- state ----------
  function readSaved() {
    const known = confirmed || proj?.canvasLayout;
    saved = { ...(known?.positions || {}) };
    for (const [key, position] of local) {
      if (position) saved[key] = position;
      else delete saved[key];
    }
    const list = (known?.marks || []).filter(mark => !localMarks.has(mark.id));
    marks = [...list, ...[...localMarks.values()].filter(Boolean)];
  }

  function rebuild() {
    readSaved();
    model = buildBoard(proj, saved, new Set(model.cards.map(card => card.key)));
    for (const [key, note] of pendingNotes) {
      if (model.notes.some(existing => existing.key === key)) pendingNotes.delete(key);
      else model.notes.push(note);
    }
  }

  function mount(kind, key, make, layer) {
    const view = make();
    layer.append(view.el);
    if (booted) {
      view.el.toggleAttribute("data-new", true);
      setTimeout(() => view.el.removeAttribute("data-new"), 600);
    }
    const entry = { kind, view };
    views.set(key, entry);
    return entry;
  }

  function reconcile() {
    const alive = new Set();
    for (const card of model.cards) {
      let entry = views.get(card.key);
      if (entry && entry.model.kind !== card.kind) {
        entry.view.el.remove();
        entry = null;
      }
      entry ||= mount("card", card.key, () => createCard(card, ctx), layers.cards);
      entry.model = card;
      entry.view.update(card);
      alive.add(card.key);
    }
    for (const note of model.notes) {
      const entry = views.get(note.key) || mount("note", note.key, () => createNoteView(note, ctx), layers.notes);
      entry.model = note;
      entry.view.update(note);
      alive.add(note.key);
    }
    for (const [key, entry] of views) {
      if (alive.has(key)) continue;
      entry.view.stopEdit?.(false);
      entry.view.el.remove();
      views.delete(key);
    }
    selection = selection.filter(key => (key.startsWith(MARK) ? marks.some(mark => MARK + mark.id === key) : alive.has(key)));
  }

  // ---------- layout and paint ----------
  const scaleOf = key => {
    const entry = views.get(key);
    return entry?.kind === "card" ? (saved[key]?.w || entry.view.baseW) / entry.view.baseW : 1;
  };

  function arrange() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!proj) return;
    readSaved();
    for (const [key, entry] of views) {
      if (entry.kind === "card") {
        const k = scaleOf(key);
        entry.view.scale(k);
        entry.view.el.style.width = `${entry.view.baseW * k}px`;
      } else {
        entry.view.width(saved[key]?.w || (entry.model.label ? LABEL_W : NOTE.w));
      }
    }
    layout = layoutBoard(model, saved, key => {
      const entry = views.get(key);
      if (!entry) return null;
      return { h: entry.kind === "card" ? entry.view.inner.offsetHeight : entry.view.measure() };
    });
    for (const [key, entry] of views) {
      const rect = layout.rects.get(key);
      if (!rect) continue;
      // `translate` (not `transform`) keeps the lift tilt and scale from skewing the position.
      entry.view.el.style.translate = `${rect.x}px ${rect.y}px`;
      if (entry.kind === "card") entry.view.el.style.height = `${rect.h}px`;
      else entry.view.minHeight(entry.model.label ? 0 : rect.h);
    }
    decorate();
    drawMarks();
    drawLinks();
    drawClusters();
    drawSelection();
  }

  function scheduleArrange() {
    if (!frame) frame = requestAnimationFrame(arrange);
  }

  // Video timelines get a dot per frame note; copy paragraphs get the tint of the sticky that quotes them.
  function decorate() {
    const open = (proj.annotations || []).filter(ann => ann.status === "open" && !ann.parentId);
    for (const [key, entry] of views) {
      if (entry.kind !== "card") continue;
      const { target, kind } = entry.model;
      if (kind === "video") {
        entry.view.setFrames(open
          .filter(ann => ann.targetType === "reel" && ann.targetId === target.id && Number.isFinite(ann.timeSec))
          .map(ann => ({ id: ann.id, t: ann.timeSec, tone: "coral", strokes: (ann.frameStrokes || []).filter(stroke => Array.isArray(stroke.points)) })));
      } else if (kind === "copy") {
        const links = new Map();
        for (const note of model.notes) {
          if (note.target !== key || !note.ann.quote) continue;
          note.part = entry.view.paragraphFor(note.ann.quote);
          if (note.part >= 0) links.set(note.part, note.tone);
        }
        entry.view.setLinks(links);
      }
    }
  }

  function paintMark(el, mark) {
    const sig = JSON.stringify([mark.type, mark.points, mark.size]);
    el.dataset.color = mark.color;
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    const [a, b] = [mark.points[0], mark.points[mark.points.length - 1]];
    if (mark.type === "pen") el.setAttribute("d", strokePath(mark.points, mark.size || 5));
    else if (mark.type === "box") {
      const box = { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) };
      for (const [name, value] of [["x", box.x], ["y", box.y], ["width", box.w], ["height", box.h], ["rx", Math.min(10, box.w / 3, box.h / 3)]]) el.setAttribute(name, value);
    } else {
      const p = { x: a[0], y: a[1] }, q = { x: b[0], y: b[1] };
      const { shaft, head } = arrowPaths({ a: p, b: q, c: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 } });
      el.firstChild.setAttribute("d", shaft);
      el.lastChild.setAttribute("d", head);
    }
  }

  function drawMarks() {
    const list = draftMark ? [...marks, draftMark] : marks;
    const alive = new Set();
    for (const mark of list) {
      let el = markEls.get(mark.id);
      if (el && el.dataset.type !== mark.type) {
        el.remove();
        el = null;
      }
      if (!el) {
        el = mark.type === "pen" ? svg("path", "cv-mark pen") : mark.type === "box" ? svg("rect", "cv-mark box") : svg("g", "cv-mark arrow");
        if (mark.type === "arrow") el.append(svg("path"), svg("path"));
        el.dataset.type = mark.type;
        el.dataset.mark = mark.id;
        layers.ink.append(el);
        markEls.set(mark.id, el);
      }
      paintMark(el, mark);
      el.toggleAttribute("data-erasing", erasing.has(MARK + mark.id));
      alive.add(mark.id);
    }
    for (const [id, el] of markEls) {
      if (alive.has(id)) continue;
      el.remove();
      markEls.delete(id);
    }
  }

  function drawLinks() {
    const alive = new Set();
    for (const note of model.notes) {
      const from = note.target && layout.rects.get(note.key), to = note.target && layout.rects.get(note.target);
      if (!from || !to) continue;
      const card = views.get(note.target);
      const k = scaleOf(note.target);
      const left = centerOf(from).x < centerOf(to).x;
      const part = note.part >= 0 ? card?.view.partPoint?.(note.part, left) : null;
      const line = linkLine(from, to, part ? { x: to.x + part.x * k, y: to.y + part.y * k } : null);
      if (!line) continue;
      let link = linkEls.get(note.key);
      if (!link) {
        link = { el: svg("g", "cv-link"), shaft: svg("path"), head: svg("path") };
        link.el.append(link.shaft, link.head);
        layers.ink.prepend(link.el);
        linkEls.set(note.key, link);
      }
      const { shaft, head } = arrowPaths(line, 0.8);
      link.shaft.setAttribute("d", shaft);
      link.head.setAttribute("d", head);
      link.el.dataset.tone = note.tone;
      link.el.dataset.link = note.key;
      alive.add(note.key);
    }
    for (const [key, link] of linkEls) {
      if (alive.has(key)) continue;
      link.el.remove();
      linkEls.delete(key);
    }
  }

  function drawClusters() {
    layers.labels.replaceChildren(...layout.clusters.map(cluster => {
      const el = h("div", { class: "cv-cluster", data: { cluster: cluster.id } }, h("span", {}, ctx.t(`canvasCluster_${cluster.id}`)));
      if (cluster.more) {
        const more = h("button", { class: "cv-more-badge", type: "button", "data-interactive": true, data: { more: cluster.id } },
          ctx.t("canvasMoreInStage", { count: cluster.more }));
        more.addEventListener("click", () => ctx.onMore(cluster.id));
        el.append(more);
      }
      el.style.translate = `${cluster.x}px ${cluster.y - 34}px`;
      return el;
    }));
  }

  // ---------- selection overlay ----------
  const markOf = key => marks.find(mark => MARK + mark.id === key) || null;
  function rectOf(key) {
    if (key.startsWith(MARK)) {
      const mark = markOf(key);
      return mark ? markBounds(mark) : null;
    }
    return layout.rects.get(key) || null;
  }
  const kindOf = key => (key.startsWith(MARK) ? "mark" : views.get(key)?.kind || null);
  function screenRect(rect) {
    const a = camera.toScreen(rect.x, rect.y);
    return { x: a.x, y: a.y, w: rect.w * camera.z, h: rect.h * camera.z };
  }
  function boxEl(cls, rect, pad = 0) {
    const el = h("div", { class: cls });
    el.style.transform = `translate(${rect.x - pad}px, ${rect.y - pad}px)`;
    el.style.width = `${rect.w + pad * 2}px`;
    el.style.height = `${rect.h + pad * 2}px`;
    return el;
  }
  function drawSelection() {
    const rects = selection.map(rectOf).filter(Boolean);
    const out = [];
    if (rects.length === 1) {
      const el = boxEl("cv-sel", screenRect(rects[0]), 3);
      const entry = views.get(selection[0]);
      if (entry && !entry.view.editing) {
        for (const corner of ["nw", "ne", "sw", "se"]) el.append(h("div", { class: "cv-handle", data: { handle: corner } }));
      }
      out.push(el);
    } else if (rects.length > 1) {
      for (const rect of rects) out.push(boxEl("cv-sel", screenRect(rect), 2));
      out.push(boxEl("cv-sel group", screenRect(unionRects(rects)), 8));
    }
    if (marquee) out.push(boxEl("cv-marquee", screenRect(marquee)));
    layers.overlay.replaceChildren(...out);
    for (const [key, entry] of views) entry.view.el.toggleAttribute("data-selected", selection.includes(key));
  }

  // ---------- writes ----------
  /** `changes` maps a key to { before, after } positions (null = automatic). One undo step. */
  function commitPositions(changes, { record = true, immediate = false, keepalive = false } = {}) {
    if (!changes.size || !proj) return;
    const positions = {}, removePositions = [];
    for (const [key, { after }] of changes) {
      local.set(key, after);
      if (after) positions[key] = after;
      else removePositions.push(key);
    }
    arrange();
    const projectId = proj.id;
    saveLayout(proj, { positions, removePositions }, {
      immediate, keepalive,
      onSettle: (ok, layout) => {
        if (proj.id !== projectId) return;
        if (ok && layout) confirmed = layout;
        for (const [key, { after }] of changes) if (local.get(key) === after) local.delete(key);
      },
    });
    if (!record) return;
    const inverse = new Map([...changes].map(([key, { before, after }]) => [key, { before: after, after: before }]));
    history.push({
      undo: () => commitPositions(inverse, { record: false, immediate: true }),
      redo: () => commitPositions(changes, { record: false, immediate: true }),
    });
  }

  function writeMarks(add, remove, record = true, undoAdd = [], undoRemove = []) {
    if (!proj || (!add.length && !remove.length)) return;
    for (const id of remove) localMarks.set(id, null);
    for (const mark of add) localMarks.set(mark.id, mark);
    arrange();
    saveLayout(proj, { addMarks: add, removeMarks: remove }, {
      immediate: true,
      onSettle: (ok, layout) => {
        if (ok && layout) confirmed = layout;
        for (const id of remove) if (localMarks.get(id) === null) localMarks.delete(id);
        for (const mark of add) if (localMarks.get(mark.id) === mark) localMarks.delete(mark.id);
      },
    });
    if (record) {
      history.push({
        undo: () => writeMarks(undoAdd, undoRemove, false),
        redo: () => writeMarks(add, remove, false),
      });
    }
  }

  // ---------- notes ----------
  function cardNear(point, reach = 90) {
    let best = null, bestDistance = Infinity;
    for (const card of model.cards) {
      const rect = layout.rects.get(card.key);
      if (!rect || !pointInRect(point, rect, reach)) continue;
      const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.w)), dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.h));
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) [best, bestDistance] = [card, distance];
    }
    return best;
  }

  // A free seat in a card's gutter, level with `y`, that no other note already takes.
  function gutterSeat(cardKey, y) {
    const rect = layout.rects.get(cardKey);
    const seat = { x: rect.x + rect.w + NOTE.gutter, y, w: NOTE.w, h: NOTE.h };
    const taken = model.notes.map(note => layout.rects.get(note.key)).filter(Boolean);
    for (let tries = 0; tries < 12 && taken.some(other => rectsIntersect(inflate(seat, 6), other)); tries++) seat.y += NOTE.h + NOTE.gap;
    return seat;
  }

  /**
   * Start a new note where the reviewer asked for one. It becomes a real annotation once it has words:
   * attached to the card under or beside the point, or to the project when dropped on empty board.
   */
  function startNote(point, type, { card = null, part = null } = {}) {
    if (!proj) return null;
    const target = card || cardNear(point);
    const label = type === "text";
    const quote = target && part != null ? views.get(target.key)?.view.quote?.(part) : null;
    const position = part != null
      ? gutterSeat(target.key, point.y - 30)
      : label ? { x: point.x, y: point.y - 14, w: LABEL_W } : { x: point.x - NOTE.w / 2, y: point.y - 36, w: NOTE.w, h: NOTE.h };
    for (const side of ["x", "y"]) position[side] = clampBoard(position[side]);
    const id = makeClientAnnId(), key = annKey(id);
    const video = target?.kind === "video" ? views.get(target.key)?.view.video : null;
    const timeSec = video && video.currentTime > 0 ? Math.round(video.currentTime * 100) / 100 : null;
    if (timeSec != null) video.pause();
    const note = {
      key, target: target?.key || null, label, pending: true, tone: TONE[target?.target.type] || "emerald",
      ann: { id, text: "", status: "open", targetType: target?.target.type || "project", targetId: target?.target.id || proj.id, quote, timeSec },
    };
    pendingNotes.set(key, note);
    local.set(key, position);
    refresh();
    select([key]);
    const owner = proj;
    const session = { entry: null, pending: 0, committed: false };
    let layoutCommitted = false;
    views.get(key).view.startEdit(async (text, { keepalive = false } = {}) => {
      if (!text) {
        if (!session.committed && session.pending === 0) {
          pendingNotes.delete(key);
          local.delete(key);
          select([]);
          refresh();
        }
        return false;
      }
      note.ann.text = text;
      refresh();
      if (!layoutCommitted) {
        layoutCommitted = true;
        commitPositions(new Map([[key, { before: null, after: position }]]), { record: false, immediate: true, keepalive });
      }
      const saved = await createNote(owner, { id, target: target?.target, text, quote, timeSec }, { session, keepalive });
      if (saved) return true;
      if (session.pending === 0 && !session.committed && !views.get(key)?.view.editing && proj.id === owner.id) {
        pendingNotes.delete(key);
        local.delete(key);
        saveLayout(owner, { removePositions: [key] }, { immediate: true });
        refresh();
      }
      return false;
    }, { onInput: scheduleArrange });
    drawSelection();
    return key;
  }

  function editExisting(key) {
    const entry = views.get(key);
    if (entry?.kind !== "note" || entry.model.pending || entry.view.editing) return;
    const owner = proj;
    const ann = entry.model.ann;
    const originalText = ann.text;
    const session = { entry: null, pending: 0, committed: false };
    select([key]);
    entry.view.startEdit(async (text, { keepalive = false } = {}) => {
      drawSelection();
      if (!text) {
        refresh();
        return false;
      }
      return editNote(owner, ann, text, { originalText, session, keepalive });
    }, { onInput: scheduleArrange });
    drawSelection();
  }

  function removeNotes(keys) {
    const owner = proj;
    for (const key of keys) {
      const entry = views.get(key);
      if (entry?.kind !== "note" || entry.model.pending) continue;
      deleteNote(owner, entry.model.ann, saved[key]);
    }
  }

  function noteAct(key, name) {
    const entry = views.get(key);
    if (entry?.kind !== "note") return;
    if (name === "resolve") resolveNote(proj, entry.model.ann);
    else if (name === "delete") removeNotes([key]);
    else ctx.onOpenStage(entry.model.target, { note: entry.model.ann });
  }

  function select(keys) {
    selection = [...new Set(keys)].filter(key => rectOf(key));
    drawSelection();
    ctx.onSelection?.(selection);
  }

  function refresh() {
    if (!proj) return;
    rebuild();
    reconcile();
    arrange();
  }

  return {
    get model() { return model; },
    get selection() { return selection; },
    get marks() { return marks; },
    rectOf, kindOf, markOf, select, drawSelection, arrange, scheduleArrange, refresh, commitPositions, writeMarks,
    startNote, editExisting, removeNotes, noteAct, cardNear,
    sync(next) {
      if (proj && next.id !== proj.id) {
        model = { cards: [], notes: [], byKey: new Map(), more: {} };
        confirmed = null;
        local.clear();
        pendingNotes.clear();
        localMarks.clear();
        selection = [];
        history.clear();
      }
      proj = next;
      if (confirmed && String(next.canvasLayout?.updatedAt || "") >= String(confirmed.updatedAt || "")) confirmed = null;
      refresh();
      booted = true;
    },
    entry: key => views.get(key) || null,
    scaleOf,
    position: key => saved[key] || null,
    /** Move or resize something for the length of a gesture, without saving it yet. */
    preview(key, position) {
      local.set(key, position);
      scheduleArrange();
    },
    previewMark(mark) {
      localMarks.set(mark.id, mark);
      scheduleArrange();
    },
    dropPreview(keys, markIds = []) {
      for (const key of keys) local.delete(key);
      for (const id of markIds) localMarks.delete(id);
      arrange();
    },
    setDraftMark(mark) {
      draftMark = mark;
      drawMarks();
    },
    setMarquee(rect) {
      marquee = rect;
      drawSelection();
    },
    setErasing(keys) {
      erasing.clear();
      for (const key of keys) erasing.add(key);
      drawMarks();
    },
    setLift(keys, on) {
      for (const key of keys) views.get(key)?.view.el.toggleAttribute("data-lift", on);
    },
    /** Topmost thing under a point: ink first, then notes, then cards. */
    hit(point, { marksOnly = false } = {}) {
      const slack = 7 / camera.z;
      for (let i = marks.length - 1; i >= 0; i--) {
        const mark = marks[i];
        if (pointInRect(point, markBounds(mark), slack) && markDistance(point, mark) <= slack + (mark.size || 4) / 2) return MARK + mark.id;
      }
      if (marksOnly) return null;
      for (const list of [model.notes, model.cards]) {
        for (let i = list.length - 1; i >= 0; i--) {
          const rect = layout.rects.get(list[i].key);
          if (rect && pointInRect(point, rect)) return list[i].key;
        }
      }
      return null;
    },
    /** The playable picture under a point, in world space, for drawing straight onto a frame. */
    videoAt(point) {
      for (const card of model.cards) {
        if (card.kind !== "video") continue;
        const rect = layout.rects.get(card.key), view = views.get(card.key)?.view;
        const box = rect && pointInRect(point, rect) ? view?.mediaBox() : null;
        if (!box) continue;
        const k = scaleOf(card.key);
        const picture = { x: rect.x + box.x * k, y: rect.y + box.y * k, w: box.w * k, h: box.h * k };
        if (pointInRect(point, picture)) return { card, video: view.video, picture };
      }
      return null;
    },
    keys: () => [...views.keys(), ...marks.map(mark => MARK + mark.id)],
    bounds() {
      return unionRects([...layout.rects.values(), ...marks.map(markBounds),
        ...layout.clusters.map(cluster => ({ x: cluster.x, y: cluster.y - 40, w: 200, h: 30 }))]);
    },
    clusterRect(id) {
      const rects = model.cards.filter(card => card.cluster === id).map(card => layout.rects.get(card.key)).filter(rect => rect?.auto);
      return unionRects(rects.length ? rects : model.cards.filter(card => card.cluster === id).map(card => layout.rects.get(card.key)));
    },
    savedKeys: () => Object.keys(saved),
    video: key => views.get(key)?.view.video || null,
    finishEditing(opts = {}) {
      for (const entry of views.values()) if (entry.view.editing) entry.view.stopEdit(true, opts);
    },
    pauseAll() {
      for (const entry of views.values()) entry.view.video?.pause();
    },
    dispose() {
      cancelAnimationFrame(frame);
      for (const entry of views.values()) {
        entry.view.stopEdit?.(false);
        entry.view.video?.pause();
      }
    },
  };
}
