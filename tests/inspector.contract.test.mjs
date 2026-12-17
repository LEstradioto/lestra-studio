import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MIN_ZOOM,
  MAX_ZOOM,
  clampPan,
  zoomAtPoint,
  wheelZoom,
  computePinchTransform,
  computeLoupeCoords,
  createCamera,
  computeColumnLayout,
  columnPointToNormalized,
  AUTO_PANIC_DEFAULT_MS,
  AUTO_PANIC_DIFF_DURATION_MS,
  AUTO_PANIC_DIFF_EVERY_MS,
  AUTO_PANIC_MAX_MS,
  AUTO_PANIC_MIN_MS,
  DIFF_MAX_PIXELS,
  computePinkDiff,
  fitDiffSize,
  REDUCED_MOTION_PANIC_MS,
  getAutoPanicPolicy,
  resolveShortcut,
  EyeballInspector,
  INSPECTOR_STYLES,
} from "../packages/inspector/src/index.mjs";
import { createStudioServer } from "../packages/server/server.mjs";
import { resolveAppShortcut, SHORTCUT_GROUPS } from "../packages/web/core/keymap.mjs";

function makeTempProjectsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eyeball-inspector-test-"));
  fs.mkdirSync(path.join(dir, "_template"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "_template", "project.json"),
    JSON.stringify({ id: "tpl", name: "Template", brand: { palette: { primary: "#c66b3d" } }, compliance: { forbiddenTerms: [], forbiddenPairs: [] } })
  );
  return dir;
}

test("camera.mjs: fit, zoom 1x-8x clamp, pointer-centered zoom, pinch, pan clamp, and loupe", () => {
  // Clamp zoom to [1, 8]
  const base = { scale: 1, tx: 0, ty: 0, viewportWidth: 1000, viewportHeight: 800, contentWidth: 1000, contentHeight: 800 };
  assert.equal(zoomAtPoint(base, 0.2, 500, 400).scale, MIN_ZOOM);
  assert.equal(zoomAtPoint(base, 25, 500, 400).scale, MAX_ZOOM);

  // Pointer-centered zoom keeps anchored screen point fixed in content space
  const anchorX = 700; // +200 from center
  const anchorY = 300; // -100 from center
  const zoomed = zoomAtPoint(base, 2, anchorX, anchorY);
  assert.equal(zoomed.scale, 2);
  // rx = 200 -> tx = 200 * (1 - 2) = -200, ry = -100 -> ty = -100 * (1 - 2) = +100
  assert.equal(zoomed.tx, -200);
  assert.equal(zoomed.ty, 100);

  // clampPan resets to (0, 0) at fit and bounds pan when zoomed
  assert.deepEqual(clampPan({ tx: 150, ty: -90, scale: 1, viewportWidth: 1000, viewportHeight: 800, contentWidth: 1000, contentHeight: 800 }), { tx: 0, ty: 0 });
  const bounded = clampPan({ tx: 9999, ty: -9999, scale: 2, viewportWidth: 1000, viewportHeight: 800, contentWidth: 1000, contentHeight: 800 });
  assert.equal(bounded.tx, 500);
  assert.equal(bounded.ty, -400);

  // Wheel zoom in & out
  const wIn = wheelZoom(base, -120, 500, 400);
  assert.ok(wIn.scale > 1, "negative wheel deltaY zooms in");
  const wOut = wheelZoom(wIn, 500, 500, 400);
  assert.equal(wOut.scale, 1, "positive wheel deltaY zooms back to fit");

  // Two-finger pinch zoom + centroid pan
  const pinched = computePinchTransform(
    base,
    { x: 450, y: 400 },
    { x: 550, y: 400 },
    { x: 400, y: 420 },
    { x: 600, y: 420 }
  );
  assert.equal(pinched.scale, 2);
  assert.equal(pinched.ty, 20);

  // Loupe calculation: pixelated at >= 4x, smooth below 4x
  const loupe3 = computeLoupeCoords(base, 500, 400, { loupeZoom: 3, loupeSize: 200 });
  assert.equal(loupe3.nx, 0.5);
  assert.equal(loupe3.ny, 0.5);
  assert.equal(loupe3.pixelated, false);
  assert.equal(loupe3.boxX, 400);
  assert.equal(loupe3.boxY, 300);

  const loupe4 = computeLoupeCoords(base, 20, 20, { loupeZoom: 4, loupeSize: 200 });
  assert.equal(loupe4.pixelated, true);
  assert.equal(loupe4.boxX, 8, "loupe box clamps inside stage margin");
  assert.equal(loupe4.boxY, 8);

  // Stateful camera controller
  const cam = createCamera({ viewportWidth: 1200, viewportHeight: 800, contentWidth: 600, contentHeight: 800, naturalWidth: 1800, naturalHeight: 2400 });
  assert.equal(cam.isZoomed(), false);
  cam.toggleFit100(600, 400);
  assert.equal(cam.getState().scale, 3);
  assert.equal(cam.isZoomed(), true);
  cam.toggleFit100(600, 400);
  assert.equal(cam.getState().scale, 1);
  assert.equal(cam.isZoomed(), false);
});

test("column-spread.mjs: auto-detects tall 1440x8000 vs normal 1440x900, hairline divider, quiet cuts, and pin mapping", () => {
  // Normal 1440x900 capture -> stays 1 column
  const normal = computeColumnLayout({
    naturalWidth: 1440,
    naturalHeight: 900,
    viewportWidth: 1440,
    viewportHeight: 900,
  });
  assert.equal(normal.isTall, false);
  assert.equal(normal.shouldHint, false);
  assert.equal(normal.columns, 1);
  assert.equal(normal.segments.length, 1);

  // Tall 1440x8000 capture -> multi-column (2..6) with crisp 1px hairline divider
  const tall = computeColumnLayout({
    naturalWidth: 1440,
    naturalHeight: 8000,
    viewportWidth: 1440,
    viewportHeight: 900,
  });
  assert.equal(tall.isTall, true);
  assert.equal(tall.shouldHint, true);
  assert.ok(tall.columns >= 2 && tall.columns <= 6, `Expected 2..6 columns, got ${tall.columns}`);
  assert.equal(tall.gap, 1, "Default gap must be crisp 1px hairline divider, not 16px");
  assert.ok(tall.columnWidth >= 240, "Column width must respect minColWidth");
  assert.equal(tall.segments.length, tall.columns);
  assert.equal(tall.segments[0].gpuOffsetY, 0);
  assert.ok(tall.segments[1].gpuOffsetY < 0, "Subsequent columns translate upward via negative GPU offset");
  assert.equal(tall.segments[tall.columns - 1].naturalEndY, 8000);

  // Quiet-line cut snapping (±48px)
  const nominalCut1 = Math.round(8000 / tall.columns);
  const quietCut = nominalCut1 + 24;
  const snapped = computeColumnLayout({
    naturalWidth: 1440,
    naturalHeight: 8000,
    viewportWidth: 1440,
    viewportHeight: 900,
    cuts: [quietCut, nominalCut1 + 200],
  });
  assert.equal(snapped.segments[0].naturalEndY, quietCut);
  assert.equal(snapped.segments[1].naturalStartY, quietCut);

  // Pin mapping from column 1 center back to full-page normalized coordinates
  const pt = columnPointToNormalized(tall, 1, tall.columnWidth / 2, tall.segments[1].segmentHeight / 2);
  assert.ok(pt);
  assert.ok(Math.abs(pt.x - 0.5) < 0.01);
  const expectedY = (tall.segments[1].naturalStartY + tall.segments[1].naturalHeight / 2) / 8000;
  assert.ok(Math.abs(pt.y - expectedY) < 0.01);

  // Narrow mobile viewport cannot fit 2 columns of 240px -> falls back to 1 column
  const mobile = computeColumnLayout({
    naturalWidth: 1440,
    naturalHeight: 8000,
    viewportWidth: 390,
    viewportHeight: 844,
    minColWidth: 240,
  });
  assert.equal(mobile.columns, 1);
});

test("web keymap.mjs: global keys, mode and project zapping, recording, and HQ/Reels/Texts/Guide matrices", () => {
  const resolve = (event, ctx) => resolveAppShortcut(event, ctx, resolveShortcut);

  assert.equal(resolve({ key: "M", code: "KeyM", metaKey: true, shiftKey: true }, { isTyping: true })?.action, "voice-dictate");
  assert.equal(resolve({ key: "M", code: "KeyM", ctrlKey: true, shiftKey: true }, { isTyping: true })?.action, "voice-dictate");
  assert.equal(resolve({ key: "Tab" }, { isBodyOrStageFocused: true }), null);
  assert.equal(resolve({ key: "Tab" }, { isBodyOrStageFocused: false }), null);
  assert.equal(resolve({ key: "Tab", shiftKey: true }, { isBodyOrStageFocused: true }), null);
  assert.equal(resolve({ key: "F6" }, { isBodyOrStageFocused: true }), null);
  assert.equal(resolve({ key: "k", metaKey: true }, { isTyping: true })?.action, "command-palette");
  assert.equal(resolve({ key: "k", ctrlKey: true }, { isTyping: true })?.action, "command-palette");
  assert.equal(resolve({ key: "Escape" }, { singleKeyShortcuts: false })?.action, "escape");
  assert.equal(resolve({ key: "k", metaKey: true }, { singleKeyShortcuts: false })?.action, "command-palette");
  assert.deepEqual(resolve({ key: "a", code: "KeyA" }, { mode: "reels" }), { action: "decide", status: "approved_draft", advance: false, preventDefault: true });
  assert.deepEqual(resolve({ key: "A", code: "KeyA", shiftKey: true }, { mode: "reels" }), { action: "promote-final", status: "ready_for_final", preventDefault: true });
  assert.equal(resolve({ key: "c", code: "KeyC" }, { mode: "reels" })?.action, "comment");
  assert.equal(resolve({ key: "C", code: "KeyC", shiftKey: true }, { mode: "reels" })?.action, "time-pin");
  assert.equal(resolve({ key: "Enter", code: "Enter" }, { mode: "reels" })?.action, "time-pin");
  assert.equal(resolve({ key: "Enter", code: "Enter" }, { mode: "reels", singleKeyShortcuts: false })?.action, "time-pin");
  assert.equal(resolve({ key: "Enter", code: "Enter", shiftKey: true }, { mode: "reels" }), null);
  assert.equal(resolve({ key: "Enter", code: "Enter" }, { mode: "reels", isWidgetFocused: true }), null);
  assert.equal(resolve({ key: "Enter", code: "Enter" }, { mode: "reels", isTyping: true }), null);
  assert.equal(resolve({ key: "g", code: "KeyG" }, { mode: "reels" })?.action, "voice-dictate");
  assert.equal(resolve({ key: " ", code: "Space" }, { mode: "reels" })?.action, "video-play-toggle");
  assert.equal(resolve({ key: " ", code: "Space" }, { mode: "reels", isWidgetFocused: true }), null);
  assert.deepEqual(resolve({ key: "ArrowLeft", shiftKey: true }, { mode: "reels" }), { action: "video-seek", deltaSec: -5, preventDefault: true });
  assert.deepEqual(resolve({ key: "[", code: "BracketLeft" }, { mode: "reels" }), { action: "video-frame", delta: -1, preventDefault: true });
  assert.equal(resolve({ key: "s", code: "KeyS" }, { mode: "reels" }), null, "Design lens keys stay inert in Reels");
  assert.deepEqual(resolve({ key: "ArrowRight" }, { mode: "texts" }), { action: "nav", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "a", code: "KeyA" }, { mode: "texts" }), { action: "decide", status: "approved", advance: false, preventDefault: true });
  assert.deepEqual(resolve({ key: "n", code: "KeyN" }, { mode: "texts" }), { action: "decide", status: "rejected", advance: false, preventDefault: true });
  assert.deepEqual(resolve({ key: "u", code: "KeyU" }, { mode: "texts" }), { action: "decide", status: "pending", advance: false, preventDefault: true });
  assert.equal(resolve({ key: "r", code: "KeyR" }, { mode: "texts" }), null, "R stays free for inline Reframe in Texts");
  assert.equal(resolve({ key: "g", code: "KeyG" }, { mode: "texts" })?.action, "voice-dictate");
  assert.deepEqual(resolve({ key: "d", code: "KeyD" }, { mode: "texts" }), { action: "jump-text-note", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "D", code: "KeyD", shiftKey: true }, { mode: "texts" }), { action: "jump-text-note", delta: -1, preventDefault: true });
  assert.equal(resolve({ key: "q", code: "KeyQ" }, { mode: "design" })?.action, "toggle-strip");
  assert.equal(resolve({ key: "q", code: "KeyQ" }, { mode: "reels" })?.action, "toggle-strip");
  assert.equal(resolve({ key: "q", code: "KeyQ" }, { mode: "texts" })?.action, "toggle-strip");
  assert.equal(resolve({ key: "q", code: "KeyQ" }, { mode: "guide" }), null, "Guide has no bottom strip");
  assert.equal(resolve({ key: "q", code: "KeyQ" }, { mode: "brand" }), null, "Legacy brand alias normalizes to guide");
  assert.equal(resolve({ key: "g", code: "KeyG" }, { mode: "guide" }), null, "Guide keeps single-key G disabled");
  assert.equal(resolve({ key: "g", code: "KeyG" }, { mode: "brand" }), null, "Legacy brand alias keeps single-key G disabled");
  assert.equal(resolve({ key: "g", code: "KeyG" }, { mode: "canvas" }), null, "Canvas mode removed");
  assert.equal(resolve({ key: "?", code: "Slash", shiftKey: true }, { mode: "guide" })?.action, "cheatsheet");
  assert.equal(resolve({ key: "M", code: "KeyM", metaKey: true, shiftKey: true }, { mode: "guide", isTyping: true })?.action, "voice-dictate");
  assert.deepEqual(resolve({ key: "\u00ba", code: "Digit0", altKey: true }), { action: "switch-mode", mode: "hq", preventDefault: true });
  assert.deepEqual(resolve({ key: "0", code: "Digit0", ctrlKey: true }, { mode: "design", singleKeyShortcuts: false }), { action: "switch-mode", mode: "hq", preventDefault: true });
  assert.deepEqual(resolve({ key: "ArrowDown", code: "ArrowDown" }, { mode: "hq" }), { action: "hq-nav", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "ArrowUp", code: "ArrowUp" }, { mode: "hq" }), { action: "hq-nav", delta: -1, preventDefault: true });
  assert.deepEqual(resolve({ key: "Enter", code: "Enter" }, { mode: "hq" }), { action: "hq-open", preventDefault: true });
  assert.deepEqual(resolve({ key: "1", code: "Digit1" }, { mode: "hq" }), { action: "hq-pick", index: 0, preventDefault: true });
  assert.deepEqual(resolve({ key: "9", code: "Digit9" }, { mode: "hq" }), { action: "hq-pick", index: 8, preventDefault: true });
  assert.equal(resolve({ key: "0", code: "Digit0" }, { mode: "hq" }), null, "Digit0 is not an HQ pick");
  assert.equal(resolve({ key: "1", code: "Digit1" }, { mode: "hq", singleKeyShortcuts: false }), null, "HQ digit pick respects WCAG 2.1.4");
  assert.equal(resolve({ key: "?", code: "Slash", shiftKey: true }, { mode: "hq" })?.action, "cheatsheet");
  assert.deepEqual(resolve({ key: "\u00a1", code: "Digit1", altKey: true }), { action: "switch-mode", mode: "design", preventDefault: true });
  assert.deepEqual(resolve({ key: "\u2122", code: "Digit2", altKey: true }), { action: "switch-mode", mode: "reels", preventDefault: true });
  assert.deepEqual(resolve({ key: "\u00a3", code: "Digit3", altKey: true }), { action: "switch-mode", mode: "texts", preventDefault: true });
  assert.deepEqual(resolve({ key: "\u00a2", code: "Digit4", altKey: true }), { action: "switch-mode", mode: "guide", preventDefault: true });
  assert.deepEqual(resolve({ key: "1", code: "Digit1", ctrlKey: true }, { mode: "guide", singleKeyShortcuts: false }), { action: "switch-mode", mode: "design", preventDefault: true });
  assert.deepEqual(resolve({ key: "2", code: "Digit2", ctrlKey: true }, { mode: "design", singleKeyShortcuts: false }), { action: "switch-mode", mode: "reels", preventDefault: true });
  assert.deepEqual(resolve({ key: "3", code: "Digit3", ctrlKey: true }, { mode: "reels", singleKeyShortcuts: false }), { action: "switch-mode", mode: "texts", preventDefault: true });
  assert.deepEqual(resolve({ key: "4", code: "Digit4", ctrlKey: true }, { mode: "texts", singleKeyShortcuts: false }), { action: "switch-mode", mode: "guide", preventDefault: true });
  assert.deepEqual(resolve({ key: "[", code: "BracketLeft", ctrlKey: true }), { action: "cycle-project", delta: -1, preventDefault: true });
  assert.deepEqual(resolve({ key: "]", code: "BracketRight", ctrlKey: true }), { action: "cycle-project", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "\u201d", code: "BracketLeft", altKey: true, shiftKey: true }, { mode: "design" }), { action: "cycle-project", delta: -1, preventDefault: true });
  assert.deepEqual(resolve({ key: "\u2019", code: "BracketRight", altKey: true, shiftKey: true }, { mode: "design" }), { action: "cycle-project", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "ArrowUp", code: "ArrowUp", altKey: true }, { mode: "design", singleKeyShortcuts: false }), { action: "cycle-project", delta: -1, preventDefault: true });
  assert.deepEqual(resolve({ key: "ArrowDown", code: "ArrowDown", altKey: true }, { mode: "guide", singleKeyShortcuts: false }), { action: "cycle-project", delta: 1, preventDefault: true });
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "design" }), { action: "rec-toggle", preventDefault: true });
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "reels" }), { action: "rec-toggle", preventDefault: true });
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "texts" }), { action: "rec-toggle", preventDefault: true });
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "guide" }), { action: "rec-toggle", preventDefault: true }, "Shift+R starts global recording from Guide");
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "hq" }), { action: "rec-toggle", preventDefault: true }, "Shift+R starts global recording from HQ");
  assert.deepEqual(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "guide", isRecording: true }), { action: "rec-toggle", preventDefault: true });
  assert.equal(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "design", isTyping: true }), null);
  assert.equal(resolve({ key: "R", code: "KeyR", shiftKey: true }, { mode: "design", singleKeyShortcuts: false }), null);
  assert.deepEqual(resolve({ key: "t", code: "KeyT" }, { mode: "design", isRecording: true }), { action: "rec-tool-toggle", preventDefault: true });
  assert.deepEqual(resolve({ key: "T", code: "KeyT", shiftKey: true }, { mode: "design", isRecording: true }), { action: "rec-tool-cycle", preventDefault: true });
  assert.deepEqual(resolve({ key: "m", code: "KeyM" }, { mode: "design", isRecording: true }), { action: "rec-mark", preventDefault: true });
  assert.deepEqual(resolve({ key: "m", code: "KeyM" }, { mode: "design", isRecording: false }), { action: "cycle-mosaic", preventDefault: true });
  assert.equal(resolve({ key: "t", code: "KeyT" }, { mode: "design", isRecording: false }), null);

  // Design mode delegates to the image inspector resolver; recording keys preempt it
  assert.deepEqual(resolve({ key: "a", code: "KeyA" }, { mode: "design" }), { action: "decide", status: "approved", advance: true, preventDefault: true });
  assert.deepEqual(resolve({ key: "\u201c", code: "BracketLeft", altKey: true }, { mode: "design" }), { action: "step-bundle", delta: -1, preventDefault: true });

  // App keys never wait for the inspector bundle: without it only Design-only keys go dark
  assert.deepEqual(resolveAppShortcut({ key: "\u00a1", code: "Digit1", altKey: true }, { mode: "reels" }), { action: "switch-mode", mode: "design", preventDefault: true });
  assert.deepEqual(resolveAppShortcut({ key: "R", code: "KeyR", shiftKey: true }, { mode: "design" }), { action: "rec-toggle", preventDefault: true });
  assert.equal(resolveAppShortcut({ key: "k", metaKey: true }, { mode: "design" })?.action, "command-palette");
  assert.equal(resolveAppShortcut({ key: "s", code: "KeyS" }, { mode: "design" }), null);

  // Alt+G (including macOS Option+G producing "©") triggers voice-dictate even while typing in a note textarea
  assert.deepEqual(resolve({ key: "g", code: "KeyG", altKey: true }, { mode: "reels", isTyping: true }), { action: "voice-dictate", preventDefault: true });
  assert.deepEqual(resolve({ key: "\u00a9", code: "KeyG", altKey: true }, { mode: "design", isTyping: true }), { action: "voice-dictate", preventDefault: true });
  assert.deepEqual(resolve({ key: "\u00a9", code: "KeyG", altKey: true }, { mode: "texts", isTyping: true }), { action: "voice-dictate", preventDefault: true });
  assert.equal(resolve({ key: "g", code: "KeyG", altKey: true, ctrlKey: true }, { mode: "reels", isTyping: true }), null, "AltGr (Ctrl+Alt+G) must not fire voice-dictate");
  assert.ok(SHORTCUT_GROUPS.length >= 4 && SHORTCUT_GROUPS.every((g) => g.title && g.items.length));
});

test("inspector shortcuts.mjs: image-inspector keys, WCAG Tab/Shift+Tab/F6, WCAG 2.1.4, and reduced-motion Auto-Panic", () => {
  // Conflict #1: Space = flip, P = Auto-Panic, C = comment/adjust, Shift+C = spatial pin mode, G / Cmd+Shift+M = voice dictate
  assert.equal(resolveShortcut({ key: " ", code: "Space" })?.action, "flip");
  assert.equal(resolveShortcut({ key: "p", code: "KeyP" })?.action, "toggle-auto-panic");
  assert.equal(resolveShortcut({ key: "c", code: "KeyC" })?.action, "comment");
  assert.equal(resolveShortcut({ key: "C", code: "KeyC", shiftKey: true })?.action, "pin-mode");
  assert.equal(resolveShortcut({ key: "g", code: "KeyG" })?.action, "voice-dictate");

  // Conflict #2: Z = Zoom/Loupe, F = Fullscreen
  assert.equal(resolveShortcut({ key: "z", code: "KeyZ" })?.action, "toggle-zoom");
  assert.equal(resolveShortcut({ key: "f", code: "KeyF" })?.action, "toggle-fullscreen");

  // Conflict #3 & #5: V = local variant cycle, 0..9 = local select, Shift+0..9 = pin anchor (via e.code!), A/R/N/U = decisions
  assert.equal(resolveShortcut({ key: "v", code: "KeyV" })?.action, "cycle-variant");
  assert.deepEqual(resolveShortcut({ key: "0", code: "Digit0" }), { action: "select-variant", index: 0, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "3", code: "Digit3" }), { action: "select-variant", index: 3, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "!", code: "Digit1", shiftKey: true }), { action: "pin-anchor", index: 1, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "@", code: "Digit2", shiftKey: true }), { action: "pin-anchor", index: 2, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "a", code: "KeyA" }), { action: "decide", status: "approved", advance: true, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "r", code: "KeyR" }), { action: "decide", status: "rejected", advance: false, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "n", code: "KeyN" }), { action: "decide", status: "rejected", advance: false, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "u", code: "KeyU" }), { action: "decide", status: "pending", advance: false, preventDefault: true });

  // Conflict #4 (WCAG AA): Tab, Shift+Tab, and F6 ALWAYS stay native browser focus navigation (null); Space handles A↔B flip

  // Lenses, viewport modifiers, palette & cheatsheet
  assert.deepEqual(resolveShortcut({ key: "s", code: "KeyS" }), { action: "set-lens", lens: "slider", preventDefault: true });
  assert.equal(resolveShortcut({ key: "o", code: "KeyO" })?.action, "cycle-overlay");
  assert.equal(resolveShortcut({ key: "m", code: "KeyM" })?.action, "cycle-mosaic");
  assert.equal(resolveShortcut({ key: "x", code: "KeyX" })?.action, "toggle-interactive");
  assert.equal(resolveShortcut({ key: "z", metaKey: true }, { isTyping: false })?.action, "undo");
  assert.equal(resolveShortcut({ key: "z", ctrlKey: true }, { isTyping: false })?.action, "undo");
  assert.equal(resolveShortcut({ key: "z", metaKey: true }, { isTyping: true }), null);
  assert.equal(resolveShortcut({ key: "l", code: "KeyL" })?.action, "toggle-columns");
  assert.equal(resolveShortcut({ key: "b", code: "KeyB" })?.action, "toggle-bands");
  assert.equal(resolveShortcut({ key: "e", code: "KeyE" })?.action, "toggle-eval");
  assert.deepEqual(resolveShortcut({ key: ",", code: "Comma" }), { action: "adjust-param", delta: -1, multiplier: 1, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: ">", code: "Period", shiftKey: true }), { action: "adjust-param", delta: 1, multiplier: 5, preventDefault: true });
  assert.equal(resolveShortcut({ key: "?", code: "Slash", shiftKey: true })?.action, "cheatsheet");

  // Widget focus guard: arrows & Space belong to composite ARIA widgets
  assert.equal(resolveShortcut({ key: "ArrowLeft" }, { isWidgetFocused: true }), null);
  assert.equal(resolveShortcut({ key: "ArrowUp" }, { isWidgetFocused: true }), null);
  assert.equal(resolveShortcut({ key: "ArrowDown" }, { isWidgetFocused: true }), null);
  assert.equal(resolveShortcut({ key: " " }, { isWidgetFocused: true }), null);

  // 2D navigation: Left/Right = items, Up/Down = Antes <-> variants of current item (Shift+Arrows pan when zoomed)
  assert.deepEqual(resolveShortcut({ key: "ArrowUp" }), { action: "step-version", delta: -1, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "ArrowDown" }), { action: "step-version", delta: 1, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "ArrowUp", shiftKey: true }, { isZoomed: true }), { action: "pan", dx: 0, dy: 80, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "ArrowDown", shiftKey: true }, { isZoomed: true }), { action: "pan", dx: 0, dy: -80, preventDefault: true });
  assert.equal(resolveShortcut({ key: "ArrowUp" }, { isTyping: true }), null);

  // Alt+[ / Alt+] switches Revision (works on macOS Option+[ where key is "“" via event.code)
  assert.deepEqual(resolveShortcut({ key: "\u201c", code: "BracketLeft", altKey: true }), { action: "step-bundle", delta: -1, preventDefault: true });
  assert.deepEqual(resolveShortcut({ key: "\u2018", code: "BracketRight", altKey: true }), { action: "step-bundle", delta: 1, preventDefault: true });
  assert.equal(resolveShortcut({ key: "[", code: "BracketLeft", altKey: true }, { isTyping: true }), null);

  // WCAG 2.1.4: disabling single-key shortcuts suppresses single letters while preserving Escape & Cmd+K
  assert.equal(resolveShortcut({ key: "a", code: "KeyA" }, { singleKeyShortcuts: false }), null);

  assert.equal(resolveShortcut({ key: "0", code: "Digit0", altKey: true }, { isTyping: true }), null, "Alt+Digit0 does not fire while typing");
  assert.equal(resolveShortcut({ key: "1", code: "Digit1", altKey: true }, { isTyping: true }), null, "Mode zap does not fire while typing");
  assert.equal(resolveShortcut({ key: "4", code: "Digit4", ctrlKey: true }, { isTyping: true }), null, "Ctrl+Digit mode zap does not fire while typing");

  assert.equal(resolveShortcut({ key: "[", code: "BracketLeft", ctrlKey: true }, { isTyping: true }), null);
  assert.equal(resolveShortcut({ key: "{", code: "BracketLeft", altKey: true, shiftKey: true }, { isTyping: true }), null);
  assert.equal(resolveShortcut({ key: "ArrowUp", code: "ArrowUp", altKey: true }, { isTyping: true }), null);

  // App-level keys are no longer resolved by the image inspector
  assert.equal(resolveShortcut({ key: "k", metaKey: true }), null);
  assert.equal(resolveShortcut({ key: "1", code: "Digit1", altKey: true }), null);
  assert.equal(resolveShortcut({ key: "R", code: "KeyR", shiftKey: true }), null);
  assert.equal(resolveShortcut({ key: "[", code: "BracketLeft", ctrlKey: true }), null);

  // Auto-Panic cadence: 250ms flips, a 700ms pink diff every 7s, and no expiry once the reviewer starts it
  assert.deepEqual(
    [AUTO_PANIC_MIN_MS, AUTO_PANIC_DEFAULT_MS, AUTO_PANIC_MAX_MS, AUTO_PANIC_DIFF_EVERY_MS, AUTO_PANIC_DIFF_DURATION_MS],
    [100, 250, 1500, 7000, 700]
  );
  assert.deepEqual(getAutoPanicPolicy(), { allowed: true, intervalMs: 250, maxDurationMs: Infinity });
  assert.equal(getAutoPanicPolicy({ requestedMs: 20 }).intervalMs, AUTO_PANIC_MIN_MS);
  assert.equal(getAutoPanicPolicy({ requestedMs: 9000 }).intervalMs, AUTO_PANIC_MAX_MS);
  assert.ok(Number.isFinite(getAutoPanicPolicy({ explicit: false }).maxDurationMs));

  const reducedAuto = getAutoPanicPolicy({ requestedMs: 450, reducedMotion: true, explicit: false });
  assert.equal(reducedAuto.allowed, false, "Auto-Panic must never auto-start under prefers-reduced-motion");

  const reducedExplicit = getAutoPanicPolicy({ requestedMs: 450, reducedMotion: true, explicit: true });
  assert.equal(reducedExplicit.allowed, true);
  assert.equal(reducedExplicit.intervalMs, REDUCED_MOTION_PANIC_MS);
  assert.equal(reducedExplicit.maxDurationMs, Infinity);

  // Verify custom element class & styles are safely importable in Node
  assert.equal(typeof EyeballInspector, "function");
  assert.ok(INSPECTOR_STYLES.includes("--eb-stage"));
  assert.ok(INSPECTOR_STYLES.includes("@container"));
  assert.ok(INSPECTOR_STYLES.includes("prefers-contrast: more"));
  assert.ok(INSPECTOR_STYLES.includes("[hidden]"), "Stylesheet must enforce [hidden] display:none over display:flex");
  assert.ok(INSPECTOR_STYLES.includes('[data-auto-panic-flash="true"] .eb-layer-diff'));
  assert.doesNotMatch(INSPECTOR_STYLES, /onion|heatmap|mix-blend-mode|"difference"/);
});

test("pink diff flags changed pixels, honors tolerance, drops lone noise and caps huge pages", () => {
  const px = (...rows) => new Uint8ClampedArray(rows.flat().flatMap(v => [v, v, v, 255]));
  const before = px([0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]);
  const after = px([10, 0, 0, 0], [0, 0, 0, 200], [0, 0, 0, 200]);
  const pink = diff => Array.from({ length: 12 }, (_, i) => i).filter(i => diff.data[i * 4 + 3]);

  const exact = computePinkDiff(before, after, 4, 3);
  assert.deepEqual([exact.changed, pink(exact)], [3, [0, 7, 11]]);
  assert.deepEqual([...exact.data.slice(0, 4)], [255, 46, 147, 255]);
  assert.deepEqual([...exact.data.slice(4, 8)], [0, 0, 0, 0]);
  assert.deepEqual(pink(computePinkDiff(before, after, 4, 3, { tolerance: 9 })), [0, 7, 11]);
  assert.deepEqual(pink(computePinkDiff(before, after, 4, 3, { tolerance: 10 })), [7, 11]);
  assert.deepEqual(pink(computePinkDiff(before, after, 4, 3, { antiAlias: true })), [7, 11]);

  const page = fitDiffSize(1920, 14000);
  assert.ok(page.width * page.height <= DIFF_MAX_PIXELS);
  assert.ok(Math.abs(page.height / page.width - 14000 / 1920) < 0.02);
  assert.deepEqual(fitDiffSize(800, 600), { width: 800, height: 600, scale: 1 });
});

test("HTTP server serves /inspector/*.mjs safely, rejects path traversal, and upgrades GET /", async () => {
  const root = makeTempProjectsDir();
  const { server } = createStudioServer({ projectsDir: root, config: { port: 0, basePath: "/apps/eyeball-test" } });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  try {
    // Serve index.mjs and eyeball-inspector.mjs with application/javascript
    const idxRes = await fetch(`http://127.0.0.1:${port}/apps/eyeball-test/inspector/index.mjs`);
    assert.equal(idxRes.status, 200);
    assert.match(idxRes.headers.get("content-type") || "", /application\/javascript/i);
    assert.match(idxRes.headers.get("cache-control") || "", /no-cache/i);
    const idxText = await idxRes.text();
    assert.match(idxText, /EyeballInspector/);

    const compRes = await fetch(`http://127.0.0.1:${port}/inspector/eyeball-inspector.mjs`);
    assert.equal(compRes.status, 200);
    assert.match(compRes.headers.get("content-type") || "", /application\/javascript/i);
    const compText = await compRes.text();
    assert.match(compText, /class EyeballInspector/);

    // Reject path traversal (both literal ../ and percent-encoded %2e%2e)
    const trav1 = await fetch(`http://127.0.0.1:${port}/inspector/../server/server.mjs`);
    assert.ok(trav1.status === 404 || trav1.status === 400, `Expected 404/400 for ../ traversal, got ${trav1.status}`);

    const trav2 = await fetch(`http://127.0.0.1:${port}/inspector/%2e%2e/server/server.mjs`);
    assert.ok(trav2.status === 404 || trav2.status === 400, `Expected 404/400 for encoded traversal, got ${trav2.status}`);

    const trav3 = await fetch(`http://127.0.0.1:${port}/inspector/..%5cserver%5cserver.mjs`);
    assert.ok(trav3.status === 404 || trav3.status === 400, `Expected 404/400 for backslash traversal, got ${trav3.status}`);

    // GET / serves modular shell referencing ./web/app.mjs and Eyeball v2 UX elements
    const htmlRes = await fetch(`http://127.0.0.1:${port}/apps/eyeball-test/`);
    assert.equal(htmlRes.status, 200);
    const uiVerHeader = htmlRes.headers.get("x-studio-version");
    const html = await htmlRes.text();
    assert.match(html, /\.\/web\/tokens\.css/);
    assert.match(html, /\.\/web\/styles\.css/);
    assert.match(html, /\.\/web\/app\.mjs/);
    assert.match(html, /id="cmdModal"/);
    assert.match(html, /id="cheatModal"/);
    assert.match(html, /id="liveAnnouncer"/);

    // Modular design view loads /inspector/index.mjs and mounts <eyeball-inspector>
    const designModRes = await fetch(`http://127.0.0.1:${port}/apps/eyeball-test/web/modules/design/view.mjs`);
    assert.equal(designModRes.status, 200);
    assert.match(designModRes.headers.get("content-type") || "", /application\/javascript/i);
    const designMod = await designModRes.text();
    assert.match(designMod, /\/inspector\/index\.mjs/);
    assert.match(designMod, /<eyeball-inspector/);

    // Health uiVersion matches X-Studio-Version (includes inspector assets in hash)
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.uiVersion, uiVerHeader);
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("EyeballInspector normalizes @eyeball/band-align manifests directly (Phase 1 -> Phase 2 contract)", () => {
  const manifest = {
    version: 1,
    heightA: 4000,
    heightB: 4048,
    totalDeltaY: 48,
    matchedRatio: 0.988,
    bands: [
      { type: "matched", yA: 0, hA: 800, yB: 0, hB: 800, dy: 0, score: 0 },
      { type: "inserted", yA: 800, hA: 0, yB: 800, hB: 48, dy: 0, score: 0 },
      { type: "matched", yA: 800, hA: 3200, yB: 848, hB: 3200, dy: 48, score: 0 },
    ],
    markers: [{ yA: 800, yB: 800, deltaY: 48, label: "+48px" }],
  };
  const norm = EyeballInspector.prototype._normalizeBandManifest(manifest);
  assert.ok(norm);
  assert.equal(norm.virtualCanvasHeight, 4048);
  assert.equal(norm.netDeltaHeight, 48);
  assert.equal(norm.bands.length, 3);
  assert.equal(norm.bands[0].kind, "anchored");
  assert.equal(norm.bands[1].kind, "inserted");
  assert.equal(norm.bands[1].deltaHeightPx, 48);
  assert.equal(norm.bands[2].kind, "anchored");
  assert.equal(norm.bands[2].virtual.y, 848);
});

test("EyeballInspector Mosaic Arena contract: blind displayLabel, favorite/eliminate actions, hide-eliminated guard, and single-variant zero-bloat", () => {
  // Verify Arena CSS selectors live in INSPECTOR_STYLES
  assert.ok(INSPECTOR_STYLES.includes('.eb-mosaic-pane[data-favorite="true"]'));
  assert.ok(INSPECTOR_STYLES.includes('.eb-mosaic-pane[data-eliminated="true"]'));
  assert.ok(INSPECTOR_STYLES.includes(".eb-mosaic-acts"));
  assert.ok(INSPECTOR_STYLES.includes(".eb-mosaic-act"));

  // Minimal DOM stub for exercising _resolveMediaPair + _syncMosaic in Node
  const makeEl = (tag = "div") => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      hidden: false,
      tabIndex: 0,
      textContent: "",
      title: "",
      alt: "",
      children: [],
      style: {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, v); },
        getPropertyValue(k) { return this._props.get(k) || ""; },
      },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, force) {
          const next = force !== undefined ? Boolean(force) : !classes.has(c);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) { this.children.push(child); return child; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      _sub: {},
      querySelector(sel) { return this._sub[sel] || null; },
      set innerHTML(_) {
        const badge = makeEl("span");
        const acts = makeEl("div");
        acts.hidden = true;
        const favBtn = makeEl("button");
        const elimBtn = makeEl("button");
        const body = makeEl("div");
        const img = makeEl("img");
        const loupe = makeEl("div");
        loupe.hidden = true;
        const loupeImg = makeEl("img");
        const loupeTag = makeEl("span");
        this._sub = {
          ".eb-mosaic-body": body,
          ".eb-mosaic-badge": badge,
          ".eb-mosaic-acts": acts,
          '[data-arena-act="favorite"]': favBtn,
          '[data-arena-act="eliminate"]': elimBtn,
          ".eb-mosaic-inner img": img,
          ".eb-loupe": loupe,
          ".eb-loupe-img": loupeImg,
          ".eb-loupe-tag": loupeTag,
        };
      },
    };
    return el;
  };

  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => makeEl(tag) };
  try {
    const insp = new EyeballInspector();
    const emitted = [];
    insp._emit = (name, detail) => emitted.push({ name, detail });
    insp._els = { mosaic: makeEl("div") };
    insp._mosaicSlots = [];
    insp._state.lens = "mosaic";
    insp._state.mosaicMode = "grid";

    // 1. Multi-variant Arena item in blind mode with favorite + eliminated
    insp._item = {
      id: "arena-1",
      beforeUrl: "/before.png",
      afterUrl: "/a.png",
      selectedVariant: "fable-v1",
      arenaHideEliminated: false,
      variants: [
        { id: "fable-v1", displayLabel: "Proposta 1", url: "/a.png", favorite: true, eliminated: false },
        { id: "astra-v2", displayLabel: "Proposta 2", url: "/b.png", favorite: false, eliminated: true },
        { id: "neon-v3", displayLabel: "Proposta 3", url: "/c.png", favorite: false, eliminated: false },
      ],
    };
    insp._state.candidateId = "fable-v1";
    insp._state.anchorId = "astra-v2";

    // _resolveMediaPair hides model/variant IDs when displayLabel is provided
    const pair = insp._resolveMediaPair();
    assert.equal(pair.candLabel, "Proposta 1");
    assert.equal(pair.refLabel, "ANCHOR · Proposta 2");
    insp.lang = "pt-BR";
    assert.equal(insp._resolveMediaPair().refLabel, "ÂNCORA · Proposta 2");
    insp.lang = "en";

    // _syncMosaic renders Before (no arena acts) + 3 variant panes with blind labels and Arena state
    insp._state.anchorId = "before";
    insp._syncMosaic();
    assert.equal(insp._mosaicSlots.length, 4);
    assert.equal(insp._mosaicSlots[0].pane.dataset.paneId, "before");
    assert.equal(insp._mosaicSlots[0].acts.hidden, true, "Before pane must never show Arena actions");
    assert.equal(insp._mosaicSlots[1].badge.textContent, "Proposta 1");
    assert.equal(insp._mosaicSlots[1].pane.dataset.favorite, "true");
    assert.equal(insp._mosaicSlots[1].pane.dataset.eliminated, "false");
    assert.equal(insp._mosaicSlots[1].acts.hidden, false);
    assert.equal(insp._mosaicSlots[1].favBtn.getAttribute("aria-pressed"), "true");
    assert.equal(insp._mosaicSlots[1].elimBtn.textContent, "×");
    assert.equal(insp._mosaicSlots[2].badge.textContent, "Proposta 2");
    assert.equal(insp._mosaicSlots[2].pane.dataset.eliminated, "true");
    assert.equal(insp._mosaicSlots[2].elimBtn.textContent, "↺");
    assert.equal(insp._mosaicSlots[2].elimBtn.getAttribute("aria-pressed"), "true");

    // Action buttons emit eyeball-command and stop propagation
    let stopped = 0;
    insp._mosaicSlots[1].favBtn.dispatch("click", { stopPropagation() { stopped += 1; } });
    insp._mosaicSlots[2].elimBtn.dispatch("click", { stopPropagation() { stopped += 1; } });
    assert.equal(stopped, 2);
    assert.deepEqual(emitted, [
      { name: "eyeball-command", detail: { command: "arena-favorite", variantId: "fable-v1" } },
      { name: "eyeball-command", detail: { command: "arena-eliminate", variantId: "astra-v2" } },
    ]);

    // 2. arenaHideEliminated filters out eliminated variants when at least one remains
    insp._item.arenaHideEliminated = true;
    insp._syncMosaic();
    const visibleIds = insp._mosaicSlots.filter((s) => !s.pane.hidden).map((s) => s.pane.dataset.paneId);
    assert.deepEqual(visibleIds, ["before", "fable-v1", "neon-v3"]);
    assert.equal(insp._mosaicSlots[2].badge.textContent, "Proposta 3");

    // 3. When ALL variants are eliminated, keep them visible dimmed so screen is never blank
    insp._item.variants.forEach((v) => { v.eliminated = true; });
    insp._syncMosaic();
    const visibleAllElim = insp._mosaicSlots.filter((s) => !s.pane.hidden).map((s) => s.pane.dataset.paneId);
    assert.deepEqual(visibleAllElim, ["before", "fable-v1", "astra-v2", "neon-v3"]);

    // 4. Single-variant item renders ZERO Arena action buttons (acts hidden on all panes)
    insp._item = {
      id: "single-1",
      beforeUrl: "/before.png",
      afterUrl: "/after.png",
      variants: [{ id: "A", url: "/after.png" }],
    };
    insp._state.candidateId = "A";
    insp._syncMosaic();
    const visibleSingle = insp._mosaicSlots.filter((s) => !s.pane.hidden);
    assert.equal(visibleSingle.length, 2);
    for (const slot of visibleSingle) {
      assert.equal(slot.acts.hidden, true, "Single-variant mosaic panes must hide Arena actions");
    }
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
