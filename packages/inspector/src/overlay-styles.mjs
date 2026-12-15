export const overlayStyles = /* css */ `
.eb-band-slack-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 4;
  display: none;
}

.eb-root[data-bands="on"] .eb-band-slack-layer {
  display: block;
}

.eb-band-slack {
  position: absolute;
  left: 0;
  right: 0;
  background: color-mix(in srgb, var(--eb-stage) 82%, transparent);
  border-top: 1px solid var(--eb-line);
  border-bottom: 1px solid var(--eb-line);
}

/* ── Lens: Mosaic (2-up / N-up Grid with shared zoom & pan) ── */
.eb-mosaic {
  display: none;
  width: 100%;
  height: 100%;
  gap: 12px;
  align-items: stretch;
  justify-items: stretch;
}

.eb-root[data-lens="mosaic"] .eb-viewport {
  display: none;
}

.eb-root[data-lens="mosaic"] .eb-mosaic {
  display: grid;
  grid-template-columns: repeat(var(--eb-grid-cols, 2), minmax(0, 1fr));
}

.eb-mosaic-pane[hidden] {
  display: none !important;
}

.eb-mosaic-pane {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: stretch;
  overflow: hidden;
  overflow: clip;
  border-radius: 6px;
  box-shadow: inset 0 0 0 1px var(--eb-line);
  background: var(--eb-stage);
  container-type: size;
  cursor: pointer;
}

.eb-mosaic-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  background: var(--eb-glass);
  border-bottom: 1px solid var(--eb-line);
  z-index: 4;
}

.eb-mosaic-body {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  overflow: clip;
  container-type: size;
}

.eb-mosaic-pane[data-role="anchor"] {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--eb-ref) 45%, transparent);
}

.eb-mosaic-pane[data-selected="true"] {
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--eb-cand) 60%, transparent);
}

.eb-mosaic-pane[data-favorite="true"] {
  box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--eb-ref) 80%, transparent);
}

.eb-mosaic-pane[data-favorite="true"][data-selected="true"] {
  box-shadow:
    inset 0 0 0 1.5px color-mix(in srgb, var(--eb-cand) 70%, transparent),
    0 0 0 1.5px color-mix(in srgb, var(--eb-ref) 75%, transparent);
}

.eb-mosaic-pane[data-eliminated="true"] {
  opacity: 0.42;
  filter: saturate(0.35);
  transition: opacity 150ms var(--eb-ease-out), filter 150ms var(--eb-ease-out);
}

.eb-mosaic-pane[data-eliminated="true"]:hover,
.eb-mosaic-pane[data-eliminated="true"]:focus-within {
  opacity: 0.68;
}

.eb-mosaic-acts {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
  flex-shrink: 0;
}

.eb-mosaic-act {
  width: 22px;
  height: 22px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font: 600 12px/1 var(--eb-font);
  color: var(--eb-ink-2);
  background: transparent;
  transition: background-color 120ms var(--eb-ease-out), color 120ms var(--eb-ease-out);
}

.eb-mosaic-act:hover {
  color: var(--eb-ink);
  background: color-mix(in srgb, var(--eb-ink) 10%, transparent);
}

.eb-mosaic-act.fav.on,
.eb-mosaic-act.fav[aria-pressed="true"] {
  color: var(--eb-ref);
  background: color-mix(in srgb, var(--eb-ref) 16%, transparent);
}

.eb-mosaic-act.elim.on,
.eb-mosaic-act.elim[aria-pressed="true"] {
  color: var(--eb-ink);
  background: color-mix(in srgb, var(--eb-ink) 14%, transparent);
}

.eb-mosaic-inner {
  position: relative;
  line-height: 0;
  transform-origin: 50% 50%;
  transform: translate3d(var(--eb-tx), var(--eb-ty), 0) scale(var(--eb-scale));
  backface-visibility: hidden;
}

.eb-mosaic-pane img {
  display: block;
  max-width: 100cqw;
  max-height: 100cqh;
  -webkit-user-drag: none;
  pointer-events: none;
}

.eb-mosaic-badge {
  position: static;
  display: inline-block;
  min-width: 0;
  flex: 0 1 auto;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  z-index: 4;
  height: 20px;
  padding: 0 2px;
  border-radius: 0;
  font: 600 11px/20px var(--eb-mono);
  color: var(--eb-ink);
  background: transparent;
  border: 0;
  pointer-events: none;
}

.eb-mosaic-pane[data-role="anchor"] .eb-mosaic-badge {
  border-bottom: 2px solid var(--eb-ref);
}

.eb-mosaic-pane[data-selected="true"] .eb-mosaic-badge {
  border-bottom: 2px solid var(--eb-cand);
}

/* ── Eval Highlight Box (single 1px --eb-diff box on hover/focus only) ── */
.eb-eval-box {
  position: absolute;
  z-index: 7;
  border: 1px solid var(--eb-diff);
  background: color-mix(in srgb, var(--eb-diff) 10%, transparent);
  pointer-events: none;
}

/* ── Spatial Pins (counter-scaled to remain constant physical size) ── */
.eb-pins-layer {
  position: absolute;
  inset: 0;
  z-index: 8;
  pointer-events: none;
}

.eb-pin {
  position: absolute;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--eb-accent);
  color: #ffffff;
  font: 700 11px/22px var(--eb-font);
  text-align: center;
  box-shadow: 0 0 0 2px #ffffff, 0 4px 12px rgba(0, 0, 0, 0.45);
  transform: translate(-50%, -50%) scale(calc(1 / var(--eb-scale)));
  transform-origin: 50% 50%;
  pointer-events: none;
}

.eb-pin.is-pending {
  background: var(--eb-ref);
  color: #1a1200;
}

/* ── Magnifier Loupe (200px circular glass, pixelated >= 4x) ── */
.eb-loupe {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 12;
  width: 200px;
  height: 200px;
  border-radius: 50%;
  overflow: hidden;
  overflow: clip;
  border: 1.5px solid rgba(255, 255, 255, 0.78);
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(0, 0, 0, 0.35);
  background: var(--eb-stage);
  pointer-events: none;
  transform: translate3d(var(--eb-lx, 0px), var(--eb-ly, 0px), 0);
  will-change: transform;
}

.eb-loupe-img {
  position: absolute;
  top: 0;
  left: 0;
  max-width: none;
  max-height: none;
  pointer-events: none;
  transform-origin: 0 0;
}

.eb-loupe[data-pixelated="true"] .eb-loupe-img {
  image-rendering: pixelated;
}

.eb-loupe-tag {
  position: absolute;
  bottom: 8px;
  left: 50%;
  transform: translateX(-50%);
  padding: 1px 6px;
  border-radius: 999px;
  font: 600 10px/16px var(--eb-mono);
  background: var(--eb-glass);
  color: var(--eb-ink);
  border: 1px solid var(--eb-line);
}

/* ── Empty state ── */
.eb-empty {
  display: none;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: var(--eb-ink-2);
  text-align: center;
  padding: 24px;
}

.eb-root[data-empty="true"] .eb-empty {
  display: flex;
}

.eb-root[data-empty="true"] .eb-viewport,
.eb-root[data-empty="true"] .eb-mosaic {
  display: none;
}

/* ── Built-in Minimal / Standalone Chrome Bar (hidden in Studio shell) ── */
.eb-shell-bar {
  position: absolute;
  z-index: 10;
  left: 50%;
  bottom: max(12px, env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  display: none;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 10px;
  background: var(--eb-glass);
  border: 1px solid var(--eb-line);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  transition: opacity 180ms var(--eb-ease-out);
  max-width: calc(100% - 24px);
}

:host([chrome="minimal"]) .eb-shell-bar,
:host([chrome="standalone"]) .eb-shell-bar {
  display: inline-flex;
}

.eb-root[data-idle="true"] .eb-shell-bar {
  opacity: 0;
  pointer-events: none;
}

.eb-shell-btn {
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--eb-ink-2);
  white-space: nowrap;
}

.eb-shell-btn:hover {
  color: var(--eb-ink);
  background: rgba(255, 255, 255, 0.08);
}

.eb-shell-btn[aria-checked="true"],
.eb-shell-btn[aria-pressed="true"] {
  color: var(--eb-ink);
  background: rgba(255, 255, 255, 0.14);
}

.eb-shell-cap {
  font-size: 11.5px;
  color: var(--eb-ink-2);
  padding: 0 6px;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── Container queries (no viewport queries inside Shadow DOM) ── */
@container eb-root (max-width: 720px) {
  .eb-stage {
    padding: var(--eb-stage-pad-sm, 52px 8px 84px);
  }
  .eb-shell-cap {
    display: none;
  }
  .eb-root[data-lens="mosaic"] .eb-mosaic {
    gap: 6px;
  }
}

@container eb-root (max-width: 540px) {
  .eb-root[data-lens="mosaic"][data-mosaic="grid"] .eb-mosaic {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .eb-root[data-lens="mosaic"] .eb-mosaic-head {
    padding: 0 4px 0 6px;
    gap: 4px;
  }
  .eb-root[data-lens="mosaic"] .eb-mosaic-act {
    min-width: 30px;
    min-height: 30px;
  }
}

/* ── Coarse touch hit targets (>= 44x44) ── */
@media (pointer: coarse) {
  .eb-shell-btn {
    min-height: 44px;
    min-width: 44px;
    padding: 0 12px;
  }
  .eb-cut-grip {
    width: 48px;
    height: 48px;
  }
  .eb-mosaic-head {
    height: 38px;
    padding: 0 4px 0 8px;
  }
  .eb-mosaic-act {
    min-width: 36px;
    min-height: 36px;
    font-size: 14px;
  }
}

/* ── Accessibility: Contrast, Transparency, Forced Colors, Reduced Motion ── */
@media (prefers-contrast: more) {
  :host {
    --eb-line: rgba(255, 255, 255, 0.28);
    --eb-glass: var(--eb-surface);
  }
  :focus-visible,
  .eb-stage:focus-visible {
    outline-width: 3px;
  }
}

@media (prefers-reduced-transparency: reduce) {
  :host {
    --eb-glass: var(--eb-surface);
  }
  .eb-cut-grip::before,
  .eb-shell-bar {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
}

@media (forced-colors: active) {
  .eb-cut-line {
    background: CanvasText;
  }
  .eb-eval-box {
    border-color: Highlight;
  }
  .eb-mosaic-pane[data-selected="true"],
  .eb-mosaic-pane[data-favorite="true"] {
    outline: 2px solid Highlight;
  }
  :focus-visible {
    outline: 2px solid Highlight;
    box-shadow: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0s !important;
    animation: none !important;
  }
}
`;
