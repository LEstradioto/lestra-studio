// Board model: turns the live project state into capped card clusters, notes and an automatic layout.
// Pure functions over `ui.state` data. Nothing here touches the DOM or the network.
import { apiUrl, mediaUrl } from "../../core/context.mjs";
import { assetUrl, itemVersionToken } from "../design/model.mjs";

export const LIMITS = { design: 12, video: 6, copy: 6, notesPerCard: 4, freeNotes: 12 };
export const CARD_W = { design: 520, video: 520, copy: 440 };
export const NOTE = { w: 208, h: 132, gap: 14, gutter: 28 };
export const LABEL_W = 260;
export const CLUSTERS = ["design", "video", "copy"];
const SLOT_GAP = 56;
const ROW_GAP = 72;
const CLUSTER_GAP = 140;
const CLUSTER_ROW_GAP = 150;
const NOTE_TONE = { bundle_item: "amber", bundle: "amber", reel: "coral", text_doc: "indigo", project: "emerald" };
const INK_HEX = { ink: "#1e1c19", coral: "#ee4a6b", amber: "#f5a524", emerald: "#0f9d68", indigo: "#5250d8" };

export const itemKey = (bundleId, itemId) => `item:${bundleId}:${itemId}`;
export const reelKey = id => `reel:${id}`;
export const textKey = id => `text:${id}`;
export const annKey = id => `ann:${id}`;
/** Hex ink for a frame stroke, which the shared stroke renderer expects. */
export const inkHex = color => INK_HEX[color] || INK_HEX.amber;

function renderUrl(projId, rel, version = "") {
  const clean = String(rel || "").replace(/^\/+/, "");
  if (!clean) return "";
  const encoded = clean.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  const url = apiUrl(`/media/${encodeURIComponent(projId)}/renders/${encoded}`);
  return version ? `${url}?v=${encodeURIComponent(version)}` : url;
}

function designRank(item) {
  if (item.unread) return 0;
  if (item.decision === "needs_changes") return 1;
  if (item.decision === "approved") return 3;
  return 2;
}

function designCards(proj, keep) {
  const eligible = [];
  for (const bundle of proj.bundles || []) {
    if (bundle.lifecycle?.state === "archived") continue;
    for (const item of bundle.items || []) {
      // Unchanged regression rows and rejected items are out of the queue; Stage still lists them.
      if (item.unchanged || item.decision === "rejected") continue;
      const variants = Array.isArray(item.variants) ? item.variants : [];
      const selected = variants.find(v => v.id === item.selectedVariant);
      const shown = variants.length > 1 ? selected || variants[0] : null;
      const after = shown ? shown.afterImage : item.afterImage || variants[0]?.afterImage || "";
      const preview = shown ? shown.previewHtml || shown.previewUrl : item.previewHtml || item.previewUrl || "";
      if (!item.beforeImage && !after && !preview) continue;
      // A card already on the board keeps its seat, so deciding it never makes it vanish or jump.
      const rank = keep.has(itemKey(bundle.id, item.id)) ? -1 : designRank(item);
      eligible.push({ bundle, item, after, preview, shown, rank, order: eligible.length });
    }
  }
  // Priority picks which items make the cut; the board then shows them in their bundle order.
  const ranked = [...eligible].sort((a, b) => a.rank - b.rank || a.order - b.order);
  const omitted = ranked[LIMITS.design];
  const shown = ranked.slice(0, LIMITS.design).sort((a, b) => a.order - b.order);
  const cards = shown.map(({ bundle, item, after, preview, shown: variant }) => {
    const v = itemVersionToken(item);
    const image = rel => assetUrl(proj, bundle, rel, { v, thumb: 960 });
    const kind = preview ? "html" : item.beforeImage && after ? "compare" : "image";
    return {
      key: itemKey(bundle.id, item.id), cluster: "design", kind,
      title: item.title || item.id, eyebrow: bundle.title || bundle.id,
      status: item.decision === "approved" ? "approved" : item.decision === "needs_changes" ? "adjust" : "",
      unread: Boolean(item.unread), round: Number(item.round || 1),
      before: item.beforeImage ? image(item.beforeImage) : "", after: after ? image(after) : "",
      displayedVariant: variant?.id,
      needsPick: Boolean(variant && (!after || item.variantSelected === false || item.selectedVariant !== variant.id ||
        item.arena?.noneChosen || item.arena?.eliminated?.includes(variant.id) ||
        (item.arena?.favorite && item.arena.favorite !== variant.id))),
      variants: Array.isArray(item.variants) ? item.variants.length : 0,
      target: { type: "bundle_item", id: item.id, bundleId: bundle.id },
      stage: { mode: "design", review: bundle.id, item: item.id },
      pairHash: item.pairHash, decision: item.decision || "pending",
    };
  });
  return { cards, more: eligible.length - cards.length,
    next: omitted && { review: omitted.bundle.id, item: omitted.item.id } };
}

function videoCards(proj) {
  const reels = (proj.reels || []).filter(reel => reel.status !== "discarded");
  const cards = reels.slice(0, LIMITS.video).map(reel => {
    const version = [reel.draftVideo, reel.version || 1, reel.round || 1, reel.draftSig, reel.renderUpdatedAt].filter(Boolean).join(":");
    const approved = ["approved_draft", "ready_for_final", "final"].includes(reel.status);
    const cuts = (Array.isArray(reel.versions) ? reel.versions : []).filter(v => v && v.ready !== false && v.video);
    return {
      key: reelKey(reel.id), cluster: "video", kind: "video",
      title: reel.title || reel.id, eyebrow: reel.hook || "",
      status: approved ? "approved" : reel.status === "needs_changes" ? "adjust" : "",
      unread: Boolean(reel.unread), round: Number(reel.round || 1),
      src: reel.draftReady ? renderUrl(proj.id, reel.draftVideo, version) : "",
      poster: reel.thumbReady ? renderUrl(proj.id, reel.thumbnail) : "",
      fps: Number(reel.fps) > 0 ? Number(reel.fps) : 30, duration: Number(reel.durationSec) || 0,
      target: { type: "reel", id: reel.id },
      stage: { mode: "reels", reel: reel.id },
      contentHash: reel.contentHash, decision: reel.status || "draft",
      // The board plays the latest cut, so new notes carry its version for Stage's revision filter.
      noteVersion: cuts.length > 1 ? cuts[cuts.length - 1].version : null, hasFps: Boolean(reel.fps),
    };
  });
  return { cards, more: Math.max(0, reels.length - cards.length) };
}

function copyCards(proj) {
  const docs = (proj.texts || []).filter(doc => (doc.lifecycleState || doc.lifecycle?.state || "open") === "open" && doc.decision !== "rejected");
  const cards = docs.slice(0, LIMITS.copy).map(doc => ({
    key: textKey(doc.id), cluster: "copy", kind: "copy",
    title: doc.title || doc.id, eyebrow: doc.subtitle || "",
    status: doc.decision === "approved" ? "approved" : doc.decision === "needs_changes" ? "adjust" : "",
    unread: Boolean(doc.unread), round: Number(doc.round || 1),
    body: String(doc.body || ""),
    target: { type: "text_doc", id: doc.id },
    stage: { mode: "texts", text: `text:${doc.id}` },
    contentHash: doc.contentHash, decision: doc.decision || "pending",
  }));
  return { cards, more: Math.max(0, docs.length - cards.length) };
}

function noteTarget(ann, byKey) {
  if (ann.targetType === "reel") return reelKey(ann.targetId);
  if (ann.targetType === "text_doc") return textKey(ann.targetId);
  if (ann.targetType !== "bundle_item") return null;
  if (ann.bundleId) return itemKey(ann.bundleId, ann.targetId);
  return [...byKey.keys()].find(key => key.startsWith("item:") && key.endsWith(`:${ann.targetId}`)) || `item::${ann.targetId}`;
}

/**
 * Cards, notes and overflow counts for one project. `saved` is the layout's positions map and
 * `keep` the card keys already on screen, which stay on the board while it is open.
 */
export function buildBoard(proj, saved = {}, keep = new Set()) {
  const design = designCards(proj, keep), video = videoCards(proj), copy = copyCards(proj);
  const cards = [...design.cards, ...video.cards, ...copy.cards];
  const byKey = new Map(cards.map(card => [card.key, card]));
  const perCard = new Map();
  const notes = [];
  let free = 0;
  const open = (proj.annotations || []).filter(ann => ann.status === "open" && !ann.parentId);
  // Notes the reviewer already placed keep their seat when a card has more notes than it shows.
  const placed = ann => (Object.hasOwn(saved, annKey(ann.id)) ? 0 : 1);
  for (const ann of [...open].sort((a, b) => placed(a) - placed(b))) {
    const projectWide = ann.targetType === "project" || ann.targetType === "bundle";
    const target = projectWide ? null : noteTarget(ann, byKey);
    if (target && !byKey.has(target)) continue;
    const count = target ? perCard.get(target) || 0 : free;
    if (count >= (target ? LIMITS.notesPerCard : LIMITS.freeNotes)) continue;
    if (target) perCard.set(target, count + 1);
    else free++;
    const position = saved[annKey(ann.id)];
    notes.push({
      key: annKey(ann.id), ann, target, tone: NOTE_TONE[ann.targetType] || "emerald",
      // A note placed with the Text tool keeps a width and no height in the sidecar.
      label: Boolean(position && position.w && !position.h),
    });
  }
  const counts = new Map();
  for (const ann of open) {
    const target = noteTarget(ann, byKey);
    if (target) counts.set(target, (counts.get(target) || 0) + 1);
  }
  for (const card of cards) card.notes = counts.get(card.key) || 0;
  return { cards, notes, byKey, nextDesign: design.next, more: { design: design.more, video: video.more, copy: copy.more } };
}

/**
 * Final rectangles for every card and note. Saved positions win; everything else is tiled:
 * one cluster per review mode, cards in a grid, and each card's notes stacked in the gutter beside it.
 * Every card keeps its gutter whether or not it has notes, so adding a note never moves a neighbour.
 * `measure(key)` returns the rendered size at the node's own width ({ h } is enough).
 */
export function layoutBoard(model, saved, measure) {
  const rects = new Map();
  const notesOf = new Map();
  for (const note of model.notes) {
    if (!notesOf.has(note.target)) notesOf.set(note.target, []);
    notesOf.get(note.target).push(note);
  }
  const noteSize = note => {
    const position = saved[note.key];
    const w = position?.w || (note.label ? LABEL_W : NOTE.w);
    const measured = measure(note.key)?.h || 0;
    return { w, h: Math.max(note.label ? 0 : position?.h || NOTE.h, measured) };
  };
  const stack = (list, x, top) => {
    let y = top;
    for (const note of list) {
      const size = noteSize(note), position = saved[note.key];
      rects.set(note.key, position ? { x: position.x, y: position.y, ...size } : { x, y, ...size, auto: true });
      if (!position) y += size.h + NOTE.gap;
    }
    return y - top;
  };
  const autoNotesHeight = key => (notesOf.get(key) || []).filter(note => !saved[note.key])
    .reduce((sum, note) => sum + noteSize(note).h + NOTE.gap, 0);

  // Measure each cluster as a block first, so the blocks can wrap into rows.
  const blocks = [];
  for (const id of CLUSTERS) {
    const cards = model.cards.filter(card => card.cluster === id);
    if (!cards.length) continue;
    const n = cards.length;
    const cols = n <= 3 ? n : n === 4 ? 2 : n <= 6 || n === 9 ? 3 : 4;
    const baseW = CARD_W[id], slot = baseW + NOTE.gutter + NOTE.w + SLOT_GAP;
    const rows = [];
    for (let start = 0; start < n; start += cols) {
      const row = cards.slice(start, start + cols).map(card => ({ card, baseH: measure(card.key)?.h || 380 }));
      rows.push({ row, height: Math.max(...row.map(({ card, baseH }) => Math.max(baseH, autoNotesHeight(card.key)))) });
    }
    const height = rows.reduce((sum, row) => sum + row.height, 0) + ROW_GAP * (rows.length - 1);
    blocks.push({ id, rows, baseW, slot, w: cols * slot - SLOT_GAP, h: height });
  }

  // Wrap clusters into rows. Of a few row widths, keep the one that frames best in a landscape window.
  const wrap = limit => {
    const lines = [];
    for (const block of blocks) {
      const line = lines[lines.length - 1];
      if (line && line.w + CLUSTER_GAP + block.w <= limit) {
        line.blocks.push(block);
        line.w += CLUSTER_GAP + block.w;
        line.h = Math.max(line.h, block.h);
      } else lines.push({ blocks: [block], w: block.w, h: block.h });
    }
    const w = Math.max(1, ...lines.map(line => line.w));
    const h = Math.max(1, lines.reduce((sum, line) => sum + line.h, 0) + CLUSTER_ROW_GAP * (lines.length - 1));
    return { lines, fit: Math.min(1600 / w, 940 / h) };
  };
  const { lines } = [2600, 3400, 4400, Infinity].map(wrap).reduce((best, next) => (next.fit > best.fit + 0.001 ? next : best));

  const clusters = [];
  let top = 0;
  for (const line of lines) {
    let left = 0;
    for (const block of line.blocks) {
      let y = top;
      for (const { row, height } of block.rows) {
        row.forEach(({ card, baseH }, col) => {
          const position = saved[card.key];
          const w = position?.w || block.baseW;
          const rect = position
            ? { x: position.x, y: position.y, w, h: baseH * (w / block.baseW) }
            : { x: left + col * block.slot, y, w: block.baseW, h: baseH, auto: true };
          rects.set(card.key, rect);
          stack(notesOf.get(card.key) || [], rect.x + rect.w + NOTE.gutter, rect.y);
        });
        y += height + ROW_GAP;
      }
      clusters.push({ id: block.id, x: left, y: top, more: model.more[block.id] });
      left += block.w + CLUSTER_GAP;
    }
    top += line.h + CLUSTER_ROW_GAP;
  }

  const free = notesOf.get(null) || [];
  if (free.length) stack(free, -(NOTE.w + 96), 0);
  if (free.some(note => !saved[note.key])) clusters.push({ id: "notes", x: -(NOTE.w + 96), y: 0 });
  return { rects, clusters };
}

// The server labels a drawing posted without words. The frame already says it, so the sticky stays clean.
const DEFAULT_FRAME_TEXT = /^Frame anotado(?: @[\d:]+)?$/;
export function noteWords(ann) {
  const text = String(ann.text || "");
  return ann.frameFile && DEFAULT_FRAME_TEXT.test(text.trim()) ? "" : text;
}

export function annotationFrameUrl(projId, frameFile) {
  return projId && frameFile ? mediaUrl(projId, `annotations-frames/${encodeURIComponent(frameFile)}`) : "";
}
