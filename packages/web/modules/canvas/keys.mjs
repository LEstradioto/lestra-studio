// Keyboard for the Spatial Canvas. While the board is showing it owns the single-key grammar,
// so Stage decision keys (A, C, R, Space) can never fire from here.
import { history } from "./actions.mjs";
import { canvasBoard, fitCanvas, zoomCanvas, zoomCanvasTo } from "./view.mjs";

const TOOL_KEYS = { v: "select", h: "hand", d: "pen", a: "arrow", r: "box", n: "sticky", t: "text", e: "eraser" };
const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
let spaceAt = 0;

function togglePlayback(board) {
  const { scene } = board;
  const videos = scene.model.cards.filter(card => card.kind === "video").map(card => scene.video(card.key)).filter(Boolean);
  const playing = videos.filter(video => !video.paused);
  if (playing.length) return playing.forEach(video => video.pause());
  const chosen = scene.selection.map(key => scene.video(key)).find(Boolean);
  chosen?.play().catch(() => {});
}

/** True when the key belonged to the board, whether it did something or was left to a focused control. */
export function handleCanvasKeydown(event) {
  const board = canvasBoard();
  if (!board) return false;
  const { tools, camera } = board;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    if (key === "z" || event.code === "KeyZ") {
      event.preventDefault();
      if (event.shiftKey) history.redo();
      else history.undo();
      return true;
    }
    if (key === "y") {
      event.preventDefault();
      history.redo();
      return true;
    }
    if (key === "a") {
      event.preventDefault();
      tools.selectAll();
      return true;
    }
    return false;
  }
  if (event.altKey) return false;
  // A focused button, slider or video keeps its own Space, Enter and arrow keys.
  const widget = document.activeElement?.closest?.('button, a[href], video, [role="slider"]');
  if (widget && (key === " " || key === "Enter" || ARROWS[key])) return true;
  if (key === " ") {
    event.preventDefault();
    if (!event.repeat) {
      spaceAt = performance.now();
      tools.holdPan(true);
    }
    return true;
  }
  if (event.shiftKey && !ARROWS[key] && key !== "+" && key !== "_") return false;
  if (TOOL_KEYS[key]) {
    if (!event.repeat) tools.setTool(TOOL_KEYS[key]);
  } else if (key === "1") fitCanvas();
  else if (key === "0") zoomCanvasTo(1);
  else if (key === "+" || key === "=") zoomCanvas(1.25);
  else if (key === "-" || key === "_") zoomCanvas(0.8);
  else if (key === "Delete" || key === "Backspace") tools.deleteSelection();
  else if (ARROWS[key]) {
    const [dx, dy] = ARROWS[key], step = event.shiftKey ? 10 : 1;
    if (!tools.nudge(dx * step, dy * step)) camera.panBy(-dx * 60, -dy * 60);
  } else return false;
  event.preventDefault();
  return true;
}

export function handleCanvasKeyup(event) {
  const board = canvasBoard();
  if (!board || event.key !== " ") return false;
  const panned = board.tools.holdPan(false);
  if (!panned && spaceAt && performance.now() - spaceAt < 320) togglePlayback(board);
  spaceAt = 0;
  return true;
}

/** Window lost focus: a held Space would otherwise stay stuck in pan mode. */
export function releaseCanvasKeys() {
  canvasBoard()?.tools.holdPan(false);
  spaceAt = 0;
}

/** One Escape step on the board. False when there was nothing to step out of. */
export function cancelCanvas() {
  return canvasBoard()?.tools.cancel() || false;
}
