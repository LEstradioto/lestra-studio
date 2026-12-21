// Spatial Canvas lens: one board per browser tab, attached to #main while the Canvas lens is on.
// The board keeps its DOM between renders, so videos, camera and half-typed notes survive live updates.
import { announce, currentProject, ui } from "../../core/context.mjs";
import { getLang, t as tr } from "../../core/i18n.mjs";
import { openInStage } from "../../shell/navigation.mjs";
import { ic } from "../../ui/icons.mjs";
import { decideCard, flushLayoutNow, history } from "./actions.mjs";
import { createCamera } from "./camera.mjs";
import { h } from "./cards.mjs";
import { NOTE_INPUT_ID } from "./notes.mjs";
import { createScene } from "./scene.mjs";
import { INKS, TOOLS, createTools } from "./tools.mjs";

const TOOL_META = {
  select: ["cursor", "V"], hand: ["hand", "H"], pen: ["pencil", "D"], arrow: ["arrowUpRight", "A"],
  box: ["rect", "R"], sticky: ["sticky", "N"], text: ["textCursor", "T"], eraser: ["eraser", "E"],
};
const MODE_CLUSTER = { design: "design", reels: "video", texts: "copy" };
const CLUSTER_MODE = { design: "design", video: "reels", copy: "texts" };
const SVG = "http://www.w3.org/2000/svg";

let board = null;

function paintChrome() {
  const { dock, zoom, tools } = board;
  const toolButton = id => {
    const [icon, key] = TOOL_META[id], label = tr(`canvasTool_${id}`);
    return `<button type="button" class="cv-tool" data-tool="${id}" aria-pressed="${tools.tool === id}" aria-label="${label}" title="${label} (${key})">${ic(icon)}<kbd aria-hidden="true">${key}</kbd></button>`;
  };
  dock.setAttribute("aria-label", tr("canvasTools"));
  dock.innerHTML = `
    <div class="cv-dock-group" data-group="tools">${TOOLS.map(toolButton).join("")}</div>
    <span class="cv-dock-sep" aria-hidden="true"></span>
    <div class="cv-dock-group" data-group="inks" role="group" aria-label="${tr("canvasInk")}">${INKS.map(id =>
      `<button type="button" class="cv-ink-dot" data-ink="${id}" aria-pressed="${tools.color === id}" aria-label="${tr(`canvasInk_${id}`)}" title="${tr(`canvasInk_${id}`)}"></button>`).join("")}</div>
    <span class="cv-dock-sep" aria-hidden="true"></span>
    <div class="cv-dock-group" data-group="history">
      <button type="button" class="cv-tool" data-history="undo" aria-label="${tr("undo")}" title="${tr("undo")} (⌘Z)">${ic("undo")}</button>
      <button type="button" class="cv-tool" data-history="redo" aria-label="${tr("redo")}" title="${tr("redo")} (⌘⇧Z)">${ic("redo")}</button>
    </div>`;
  zoom.setAttribute("aria-label", tr("canvasZoom"));
  zoom.innerHTML = `
    <button type="button" data-zoom="out" aria-label="${tr("canvasZoomOut")}" title="${tr("canvasZoomOut")} (-)">−</button>
    <button type="button" class="cv-zoom-pct" data-zoom="reset" aria-label="${tr("canvasZoomReset")}" title="${tr("canvasZoomReset")} (0)">100%</button>
    <button type="button" data-zoom="in" aria-label="${tr("canvasZoomIn")}" title="${tr("canvasZoomIn")} (+)">+</button>
    <span class="cv-dock-sep" aria-hidden="true"></span>
    <button type="button" class="cv-zoom-fit" data-zoom="fit" title="${tr("canvasFit")} (1)">${ic("maximize")}<span>${tr("canvasFit")}</span></button>
    <button type="button" class="cv-zoom-fit" data-layout-reset hidden title="${tr("canvasResetLayoutHint")}">${ic("refresh")}<span>${tr("canvasResetLayout")}</span></button>`;
  board.empty.textContent = tr("canvasEmpty");
  syncChrome();
}

function syncChrome() {
  if (!board) return;
  const { dock, zoom, tools, scene, camera } = board;
  for (const button of dock.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", String(button.dataset.tool === tools.tool));
  for (const button of dock.querySelectorAll("[data-ink]")) button.setAttribute("aria-pressed", String(button.dataset.ink === tools.color));
  dock.querySelector('[data-history="undo"]').disabled = !history.canUndo();
  dock.querySelector('[data-history="redo"]').disabled = !history.canRedo();
  zoom.querySelector(".cv-zoom-pct").textContent = `${Math.round(camera.z * 100)}%`;
  zoom.querySelector("[data-layout-reset]").hidden = !scene.savedKeys().length;
  board.empty.hidden = scene.model.cards.length + scene.model.notes.length > 0;
}

function build() {
  const world = h("div", { class: "cv-world" });
  const layers = {
    labels: h("div", { class: "cv-layer cv-labels" }),
    cards: h("div", { class: "cv-layer cv-cards" }),
    ink: document.createElementNS(SVG, "svg"),
    notes: h("div", { class: "cv-layer cv-notes" }),
    overlay: h("div", { class: "cv-overlay" }),
  };
  layers.ink.setAttribute("class", "cv-ink");
  layers.ink.setAttribute("aria-hidden", "true");
  world.append(layers.labels, layers.cards, layers.ink, layers.notes);
  const empty = h("p", { class: "cv-empty-board", hidden: true });
  const viewport = h("div", { class: "cv-viewport" }, world, layers.overlay, empty);
  const dock = h("div", { class: "cv-dock", role: "toolbar" });
  const zoom = h("div", { class: "cv-zoom", role: "group" });
  const root = h("section", { class: "cv-root", id: "canvasLens" }, viewport, dock, zoom);

  const camera = createCamera(viewport, world, cam => {
    if (!board) return;
    board.scene.drawSelection();
    board.zoom.querySelector(".cv-zoom-pct").textContent = `${Math.round(cam.z * 100)}%`;
  });
  const project = () => {
    const proj = currentProject();
    return proj?.id === board.projectId ? proj : null;
  };
  const card = key => board.scene.model.byKey.get(key);
  const ctx = {
    t: tr, lang: getLang, projectId: () => board.projectId,
    onDecide(key, status) {
      const proj = project(), target = card(key);
      if (proj && target) decideCard(proj, target, status, ctx.onOpenStage);
    },
    onOpenStage(key, { interactive = false, note = null } = {}) {
      const target = card(key);
      if (!target) return;
      const time = note && target.kind === "video" && Number.isFinite(note.timeSec) ? { time: note.timeSec } : {};
      openInStage({ project: board.projectId, ...target.stage, ...time }, { interactive });
    },
    onAddNote(key, index) {
      const rect = board.scene.rectOf(key), target = card(key);
      const part = board.scene.entry(key)?.view.partPoint?.(index, false);
      if (!rect || !target || !part) return;
      board.tools.setTool("select");
      board.scene.startNote({ x: rect.x + rect.w, y: rect.y + part.y * board.scene.scaleOf(key) }, "sticky", { card: target, part: index });
    },
    onLayout() {
      board.scene.scheduleArrange();
      // Media that loads right after opening changes card heights: keep the first framing honest.
      if (!board.touched && performance.now() < board.autoFitUntil) requestAnimationFrame(() => fitCanvas({ animate: false }));
    },
    onNoteAct: (key, name) => board.scene.noteAct(key, name),
    onMore: cluster => openInStage({
      project: board.projectId, mode: CLUSTER_MODE[cluster],
      ...(cluster === "design" && board.scene.model.nextDesign),
    }),
    onSelection: () => syncChrome(),
  };
  board = { root, viewport, world, dock, zoom, empty, camera, projectId: "", lang: "", mode: "", fitted: false, touched: false, autoFitUntil: 0 };
  board.scene = createScene({ layers, camera, ctx });
  board.tools = createTools({ viewport, camera, scene: board.scene, getProject: project, onChange: syncChrome });
  history.watch(syncChrome);

  for (const type of ["pointerdown", "wheel"]) viewport.addEventListener(type, () => { board.touched = true; }, { passive: true, capture: true });
  // A clicked control never keeps keyboard focus, so Space stays "pan" and can never press it again.
  // The note being typed still commits, which also lets the click's result paint right away.
  root.addEventListener("mousedown", event => {
    if (!event.target.closest("button")) return;
    event.preventDefault();
    if (document.activeElement?.id === NOTE_INPUT_ID) document.activeElement.blur();
  });
  dock.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.tool) board.tools.setTool(button.dataset.tool);
    else if (button.dataset.ink) board.tools.setColor(button.dataset.ink);
    else if (button.dataset.history === "undo") history.undo();
    else if (button.dataset.history === "redo") history.redo();
  });
  zoom.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.zoom === "fit") fitCanvas();
    else if (button.dataset.zoom === "reset") zoomCanvasTo(1);
    else if (button.dataset.zoom) zoomCanvas(button.dataset.zoom === "in" ? 1.25 : 0.8);
    else if ("layoutReset" in button.dataset) resetCanvasLayout();
  });
  const flush = () => {
    board.scene.finishEditing({ keepalive: true });
    flushLayoutNow({ keepalive: true });
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
  window.addEventListener("resize", () => { if (board.root.isConnected) board.scene.drawSelection(); });
  return board;
}

/** Show the board for `proj` inside #main and bring it up to date with the live state. */
export function renderCanvasLens(proj, main) {
  board ||= build();
  const attached = board.root.parentElement === main;
  if (!attached) main.replaceChildren(board.root);
  if (main.lang !== getLang()) main.lang = getLang();
  const projectChanged = board.projectId !== proj.id;
  if (projectChanged || board.mode !== ui.mode) board.scene.finishEditing();
  board.projectId = proj.id;
  if (board.lang !== getLang()) {
    board.lang = getLang();
    paintChrome();
  }
  board.scene.sync(proj);
  syncChrome();
  if (projectChanged || !board.fitted) {
    board.fitted = true;
    board.touched = false;
    board.autoFitUntil = performance.now() + 1600;
    fitCanvas({ animate: false });
  } else if (board.mode !== ui.mode && MODE_CLUSTER[ui.mode]) {
    const rect = board.scene.clusterRect(MODE_CLUSTER[ui.mode]);
    if (rect) board.camera.fit(rect, { maxZoom: 1 });
  } else if (!attached) board.scene.arrange();
  board.mode = ui.mode;
}

/** Leave the board alone while another view owns #main: pause playback and save what is queued. */
export function releaseCanvasLens() {
  if (!board) return;
  board.scene.finishEditing();
  if (!board.root.isConnected) return;
  board.tools.cancel();
  board.tools.holdPan(false);
  board.scene.pauseAll();
  flushLayoutNow();
}

export const canvasBoard = () => (board?.root.isConnected ? board : null);

export function fitCanvas(options = {}) {
  const rect = canvasBoard()?.scene.bounds();
  if (rect) board.camera.fit(rect, options);
}

export function zoomCanvas(factor) {
  if (!canvasBoard()) return;
  const { w, h: height } = board.camera.size();
  board.camera.zoomAt(w / 2, height / 2, factor);
}

export function zoomCanvasTo(z) {
  if (canvasBoard()) zoomCanvas(z / board.camera.z);
}

/** Put every card and note back in its automatic place. Board ink stays, and Undo restores the layout. */
export function resetCanvasLayout() {
  if (!canvasBoard()) return;
  const { scene } = board;
  const changes = new Map(scene.savedKeys().map(key => [key, { before: scene.position(key), after: null }]));
  if (!changes.size) return;
  scene.commitPositions(changes, { immediate: true });
  fitCanvas();
  announce(tr("canvasLayoutReset"), { immediate: true });
}
