/**
 * @lestra/inspector · public ESM entry point of the Lestra Studio inspector (custom element <eyeball-inspector>).
 * Zero runtime dependencies; safe to import in both browser and Node.
 */

export {
  MIN_ZOOM,
  MAX_ZOOM,
  MIN_LOUPE_ZOOM,
  MAX_LOUPE_ZOOM,
  ZOOM_PRESETS,
  clamp,
  clampPan,
  zoomAtPoint,
  wheelZoom,
  panBy,
  computePinchTransform,
  stageToNormalized,
  computeOneToOneScale,
  stepZoom,
  computeLoupeCoords,
  createCamera,
} from "./camera.mjs";

export {
  TALL_ASPECT_THRESHOLD,
  AUTO_HINT_ASPECT_THRESHOLD,
  MIN_COLUMNS,
  MAX_COLUMNS,
  DEFAULT_MIN_COL_WIDTH,
  DEFAULT_HAIRLINE_GAP,
  QUIET_CUT_SNAP_PX,
  computeColumnLayout,
  columnPointToNormalized,
} from "./column-spread.mjs";

export {
  AUTO_PANIC_MIN_MS,
  AUTO_PANIC_MAX_MS,
  AUTO_PANIC_DEFAULT_MS,
  AUTO_PANIC_DIFF_EVERY_MS,
  AUTO_PANIC_DIFF_DURATION_MS,
  AUTO_PANIC_MAX_DURATION_MS,
  REDUCED_MOTION_PANIC_MS,
  getAutoPanicPolicy,
  resolveShortcut,
} from "./shortcuts.mjs";

export { DIFF_MAX_PIXELS, computePinkDiff, createDiffRenderer, fitDiffSize } from "./diff-canvas.mjs";
export { INSPECTOR_STYLES } from "./styles.mjs";
export { EyeballInspector, defineEyeballInspector } from "./eyeball-inspector.mjs";

import { defineEyeballInspector } from "./eyeball-inspector.mjs";

// Auto-register when loaded in a browser environment
if (typeof customElements !== "undefined") {
  defineEyeballInspector();
}
