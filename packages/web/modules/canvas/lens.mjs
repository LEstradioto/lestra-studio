// The Stage ↔ Canvas view lens. Stage (the carousel) is always the default; Canvas is opt-in.
import { safeGet, safeSet, ui } from "../../core/context.mjs";

const CANVAS_EXPERIMENT_KEY = "ls_exp_canvas";

export const canvasExperimentOn = () => safeGet(CANVAS_EXPERIMENT_KEY, "0") === "1";

export function setCanvasExperiment(on) {
  safeSet(CANVAS_EXPERIMENT_KEY, on ? "1" : "0");
}

/** The header toggle and the palette commands appear once the reviewer opted in, or arrived by a canvas link. */
export const lensAvailable = () => canvasExperimentOn() || ui.view === "canvas";

/** Canvas replaces the stage for the three review modes. Portfolio HQ and Guide keep their own screens. */
export const canvasShowing = () => ui.view === "canvas" && ui.mode !== "hq" && ui.mode !== "guide";
