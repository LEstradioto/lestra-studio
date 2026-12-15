import { overlayStyles } from "./overlay-styles.mjs";

/**
 * Shadow DOM stylesheet for <eyeball-inspector>.
 * Uses @container queries, public --eb-* design tokens, WCAG AA+ contrast & focus rings,
 * and GPU-only composited properties (transform, opacity, clip-path, mix-blend-mode).
 */

export const INSPECTOR_STYLES = /* css */ `
:host {
  --eb-stage: #060607;
  --eb-surface: #111114;
  --eb-glass: rgba(20, 20, 24, 0.78);
  --eb-ink: #ededef;
  --eb-ink-2: #a6a6b0;
  --eb-line: rgba(255, 255, 255, 0.10);
  --eb-accent: #c66b3d;
  --eb-ref: #f5a524;
  --eb-cand: #30d158;
  --eb-diff: #e83e8c;
  --eb-focus: #f5a524;
  --eb-radius: 10px;
  --eb-font: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --eb-mono: "Cascadia Code PL", ui-monospace, SFMono-Regular, Menlo, monospace;
  --eb-ease-out: cubic-bezier(0.23, 1, 0.32, 1);

  display: block;
  position: relative;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  container-type: size;
  container-name: eb-root;
  background: var(--eb-stage);
  color: var(--eb-ink);
  font: 13px/1.45 var(--eb-font);
  overflow: hidden;
  overflow: clip;
  -webkit-font-smoothing: antialiased;
}

:host([chrome="minimal"]) {
  --eb-stage: transparent;
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

button {
  font: inherit;
  color: inherit;
  background: none;
  border: 0;
  padding: 0;
  cursor: pointer;
  touch-action: manipulation;
}

:focus-visible {
  outline: 2px solid var(--eb-focus);
  outline-offset: 2px;
  box-shadow: 0 0 0 4px var(--eb-stage);
}

.eb-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.eb-root {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  --eb-tx: 0px;
  --eb-ty: 0px;
  --eb-scale: 1;
  --eb-cut: 50%;
  --eb-mix: 0.5;
  --eb-gain: 1;
}

.eb-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--eb-stage-pad, 56px 24px 92px);
  overflow: hidden;
  overflow: clip;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: none;
  outline: none;
  container-type: size;
  container-name: eb-stage;
}

:host([chrome="minimal"]) .eb-stage {
  padding: var(--eb-stage-pad, 12px 12px 48px);
  touch-action: pan-y;
}

:host([chrome="minimal"][data-active="true"]) .eb-stage {
  touch-action: none;
}

.eb-stage:focus-visible {
  outline: 2px solid var(--eb-focus);
  outline-offset: -3px;
  box-shadow: inset 0 0 0 5px var(--eb-stage);
}

.eb-root[data-columns="on"] .eb-stage {
  align-items: flex-start;
  overflow-y: auto;
  overflow-x: hidden;
  touch-action: pan-y;
}

.eb-root[data-lens="panic"] .eb-stage {
  cursor: pointer;
}

.eb-root[data-lens="slider"] .eb-stage {
  cursor: ew-resize;
}

.eb-root[data-zoomed="true"] .eb-stage {
  cursor: grab;
}

.eb-root[data-zoomed="true"][data-panning="true"] .eb-stage {
  cursor: grabbing;
}

.eb-root[data-pin-mode="true"] .eb-stage,
.eb-root[data-pin-mode="true"] .eb-stage * {
  cursor: crosshair !important;
}

/* Single GPU-composited camera wrapper */
.eb-viewport {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  max-width: 100%;
  max-height: 100%;
  transform-origin: 50% 50%;
  transform: translate3d(var(--eb-tx), var(--eb-ty), 0) scale(var(--eb-scale));
  backface-visibility: hidden;
}

.eb-viewport.is-gesturing {
  will-change: transform;
}

/* Single stacked persistent frame (Panic, Slider, Overlay share exact same DOM) */
.eb-frame {
  position: relative;
  line-height: 0;
  display: inline-block;
  isolation: isolate;
}

:host([chrome="minimal"]) .eb-frame {
  border-radius: var(--eb-radius);
  box-shadow: 0 0 0 1px var(--eb-line);
  overflow: hidden;
  overflow: clip;
}

.eb-img {
  display: block;
  max-width: 100cqw;
  max-height: 100cqh;
  -webkit-user-drag: none;
  pointer-events: none;
}

.eb-layer-cand {
  position: relative;
  z-index: 1;
}

.eb-layer-ref {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  z-index: 2;
}

.eb-layer-diff {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 3;
  pointer-events: none;
  display: none;
}

/* ── Lens: Panic (0ms hard cut via visibility, zero crossfade) ── */
.eb-root[data-lens="panic"][data-show="after"] .eb-layer-ref {
  visibility: hidden;
}

.eb-root[data-lens="panic"][data-show="before"] .eb-layer-cand {
  visibility: hidden;
}

.eb-root[data-lens="panic"][data-show="before"] .eb-layer-ref {
  visibility: visible;
}

/* Peek overrides any stacked lens to show reference while held */
.eb-root[data-peeking="true"] .eb-layer-ref {
  visibility: visible !important;
  opacity: 1 !important;
  clip-path: none !important;
  z-index: 5 !important;
}

/* ── Lens: Slider / Curtain (GPU clip-path + GPU translate3d handle) ── */
.eb-root[data-lens="slider"] .eb-layer-ref {
  visibility: visible;
  clip-path: inset(0 calc(100% - var(--eb-cut)) 0 0);
}

.eb-root[data-lens="slider"] .eb-viewport.is-gesturing .eb-layer-ref {
  will-change: clip-path;
}

.eb-cut-rail {
  position: absolute;
  inset: 0;
  z-index: 6;
  pointer-events: none;
  display: none;
  overflow: hidden;
  overflow: clip;
}

.eb-root[data-lens="slider"] .eb-cut-rail {
  display: block;
}

.eb-root[data-peeking="true"] .eb-cut-rail {
  opacity: 0;
}

.eb-cut-mover {
  position: absolute;
  inset: 0;
  transform: translate3d(var(--eb-cut), 0, 0);
  pointer-events: none;
}

.eb-cut-line {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 2px;
  margin-left: -1px;
  background: #ffffff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}

.eb-cut-grip {
  position: absolute;
  top: 50%;
  left: 0;
  width: 44px;
  height: 44px;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: auto;
  cursor: ew-resize;
  opacity: 0;
  transition: opacity 120ms var(--eb-ease-out);
}

.eb-cut-grip::before {
  content: "";
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--eb-glass);
  border: 1.5px solid rgba(255, 255, 255, 0.85);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.eb-cut-grip::after {
  content: "◂▸";
  position: absolute;
  font: 700 10px/1 var(--eb-mono);
  letter-spacing: 1px;
  color: var(--eb-ink);
}

.eb-frame:hover .eb-cut-grip,
.eb-col:hover .eb-cut-grip,
.eb-cut-grip:focus-visible,
.eb-root[data-dragging-cut="true"] .eb-cut-grip,
.eb-root[data-coarse="true"] .eb-cut-grip {
  opacity: 1;
}

/* ── Lens: Overlay (Onion / Difference / Heatmap) ── */
.eb-root[data-lens="overlay"][data-overlay="onion"] .eb-layer-ref {
  z-index: 1;
  visibility: visible;
}

.eb-root[data-lens="overlay"][data-overlay="onion"] .eb-layer-cand {
  z-index: 2;
  visibility: visible;
  opacity: var(--eb-mix);
}

.eb-pair-stack {
  position: relative;
  line-height: 0;
  isolation: isolate;
}

.eb-root[data-bands="on"][data-band-aligned="true"] .eb-pair-stack {
  opacity: 0;
  pointer-events: none;
}

.eb-root[data-bands="on"][data-band-aligned="true"] .eb-pair-stack .eb-img {
  visibility: hidden !important;
}

.eb-band-stage {
  display: none;
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: hidden;
  pointer-events: none;
}

.eb-root[data-bands="on"][data-band-aligned="true"] .eb-band-stage {
  display: block;
}

.eb-band-slice {
  position: absolute;
  left: 0;
  right: 0;
  overflow: hidden;
  isolation: isolate;
}

.eb-band-clip {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  overflow: hidden;
}

.eb-band-slice-img {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: auto;
  max-width: none;
  max-height: none;
  object-fit: fill !important;
  user-select: none;
  -webkit-user-drag: none;
  pointer-events: none;
}

.eb-band-slice .eb-band-slack {
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--eb-stage) 92%, var(--eb-diff) 8%) 0 6px,
    color-mix(in srgb, var(--eb-stage) 98%, transparent) 6px 12px
  );
}

.eb-root[data-lens="overlay"][data-overlay="difference"] .eb-pair-stack,
.eb-root[data-lens="overlay"][data-overlay="difference"] .eb-col-track,
.eb-root[data-lens="overlay"][data-overlay="difference"] .eb-band-slice {
  isolation: isolate;
  filter: brightness(var(--eb-gain)) sepia(1) saturate(9) hue-rotate(290deg) brightness(1.15);
}

.eb-root[data-lens="overlay"][data-overlay="difference"] .eb-layer-ref {
  z-index: 1;
  visibility: visible;
}

.eb-root[data-lens="overlay"][data-overlay="difference"] .eb-layer-cand {
  z-index: 2;
  visibility: visible;
  mix-blend-mode: difference;
}

.eb-root[data-lens="overlay"][data-overlay="heatmap"] .eb-layer-ref {
  visibility: hidden;
}

.eb-root[data-lens="overlay"][data-overlay="heatmap"] .eb-layer-cand {
  z-index: 1;
  visibility: visible;
  opacity: 0.35;
}

.eb-root[data-lens="overlay"][data-overlay="heatmap"] .eb-layer-diff {
  display: block;
  background-color: var(--eb-diff);
  opacity: var(--eb-mix);
  mask-size: 100% 100%;
  -webkit-mask-size: 100% 100%;
  mask-repeat: no-repeat;
  -webkit-mask-repeat: no-repeat;
}

.eb-root[data-lens="overlay"][data-overlay="heatmap"][data-diff-mode="blend"] .eb-layer-diff {
  background-color: transparent;
  background-size: 100% 100%;
  background-repeat: no-repeat;
  opacity: var(--eb-mix);
}

/* ── Long-Page Column Spread (crisp 1px hairline divider, zero 16px gaps) ── */
.eb-cols {
  display: none;
  align-items: flex-start;
  justify-content: center;
  gap: 1px;
  background: var(--eb-line);
  margin: auto 0;
}

.eb-root[data-columns="on"]:not([data-lens="mosaic"]) .eb-frame {
  display: none;
}

.eb-root[data-columns="on"]:not([data-lens="mosaic"]) .eb-cols {
  display: flex;
}

.eb-col {
  position: relative;
  overflow: hidden;
  overflow: clip;
  background: var(--eb-stage);
  flex-shrink: 0;
  isolation: isolate;
}

.eb-col-track {
  position: relative;
  line-height: 0;
  transform: translate3d(0, var(--eb-col-y, 0px), 0);
  will-change: transform;
}

.eb-col-track .eb-img {
  max-width: none;
  max-height: none;
  width: 100%;
  height: auto;
}

/* ── Band Alignment Gutter Markers (+48px) ── */
.eb-band-gutter {
  position: absolute;
  top: 0;
  bottom: 0;
  right: calc(100% + 8px);
  width: 68px;
  pointer-events: none;
  display: none;
  z-index: 6;
}

.eb-root[data-bands="on"] .eb-band-gutter {
  display: block;
}

.eb-band-mark {
  position: absolute;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  pointer-events: auto;
  min-height: 16px;
}

.eb-band-bar {
  width: 2px;
  height: 100%;
  min-height: 12px;
  border-radius: 1px;
  background: color-mix(in srgb, var(--eb-diff) 60%, transparent);
  flex-shrink: 0;
}

.eb-band-lbl {
  font: 600 10.5px/1 var(--eb-mono);
  font-variant-numeric: tabular-nums;
  color: var(--eb-ink-2);
  white-space: nowrap;
  padding: 2px 4px;
  border-radius: 4px;
  background: var(--eb-stage);
}

.eb-band-gutter[data-dense="true"] .eb-band-lbl {
  opacity: 0;
  transition: opacity 120ms var(--eb-ease-out);
}

.eb-band-gutter[data-dense="true"] .eb-band-mark:hover .eb-band-lbl,
.eb-band-gutter[data-dense="true"] .eb-band-mark:focus-visible .eb-band-lbl {
  opacity: 1;
}

${overlayStyles}
`;
