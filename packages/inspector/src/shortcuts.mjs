/**
 * Pure image-inspector keyboard resolver & Auto-Panic safety policy.
 * Covers the inspector's own keys (flip, lenses, zoom, variants, decisions) and WCAG AA / 2.1.4 / 2.3.1 rules.
 * App-level keys (mode and project zapping, recording, other modes) live in the host app's keymap.
 */

export const AUTO_PANIC_MIN_MS = 350; // WCAG 2.3.1 floor (< 3 flashes/sec)
export const AUTO_PANIC_MAX_MS = 1200;
export const AUTO_PANIC_DEFAULT_MS = 450;
export const AUTO_PANIC_MAX_DURATION_MS = 30000;
export const REDUCED_MOTION_PANIC_MS = 1000;
export const REDUCED_MOTION_MAX_CYCLES = 10;

/**
 * Resolve Auto-Panic timing & safety policy honoring WCAG 2.3.1 and prefers-reduced-motion.
 */
export function getAutoPanicPolicy({
  requestedMs = AUTO_PANIC_DEFAULT_MS,
  reducedMotion = false,
  explicit = true,
} = {}) {
  const clamped = Math.min(
    AUTO_PANIC_MAX_MS,
    Math.max(AUTO_PANIC_MIN_MS, Number.isFinite(requestedMs) ? Math.round(requestedMs) : AUTO_PANIC_DEFAULT_MS)
  );
  if (reducedMotion) {
    if (!explicit) {
      return {
        allowed: false,
        intervalMs: Math.max(REDUCED_MOTION_PANIC_MS, clamped),
        maxCycles: REDUCED_MOTION_MAX_CYCLES,
        maxDurationMs: AUTO_PANIC_MAX_DURATION_MS,
      };
    }
    return {
      allowed: true,
      intervalMs: Math.max(REDUCED_MOTION_PANIC_MS, clamped),
      maxCycles: REDUCED_MOTION_MAX_CYCLES,
      maxDurationMs: AUTO_PANIC_MAX_DURATION_MS,
    };
  }
  return {
    allowed: true,
    intervalMs: clamped,
    maxCycles: Infinity,
    maxDurationMs: AUTO_PANIC_MAX_DURATION_MS,
  };
}

/**
 * Parse Digit0..Digit9 from KeyboardEvent.code (immune to Shift+1 -> "!" layout shifts).
 */
function parseDigitCode(code, key) {
  const m = /^Digit([0-9])$/.exec(String(code || ""));
  if (m) return Number(m[1]);
  if (/^[0-9]$/.test(String(key || ""))) return Number(key);
  return null;
}

/**
 * Pure image-inspector shortcut resolver.
 *
 * @param {object} event - KeyboardEvent-like object ({ key, code, shiftKey, ctrlKey, metaKey, altKey })
 * @param {object} ctx - Focus context
 * @param {boolean} [ctx.isTyping=false] - Focus inside input/textarea/select/contentEditable
 * @param {boolean} [ctx.isWidgetFocused=false] - Focus inside [role=slider|radiogroup|toolbar|listbox|combobox] or drawer/pop
 * @param {boolean} [ctx.singleKeyShortcuts=true] - WCAG 2.1.4 user toggle for single-character shortcuts
 * @param {boolean} [ctx.isZoomed=false] - Whether camera zoom > 1x (enables Shift+Arrow pan)
 * @param {boolean} [ctx.isVideo=false] - Whether current item is video
 * @returns {object|null} Resolved action descriptor or null (let browser handle natively)
 */
export function resolveShortcut(event, ctx = {}) {
  if (!event) return null;
  const key = String(event.key || "");
  const code = String(event.code || "");
  const k = key.toLowerCase();
  const shift = Boolean(event.shiftKey);
  const ctrl = Boolean(event.ctrlKey);
  const meta = Boolean(event.metaKey);
  const alt = Boolean(event.altKey);

  const {
    isTyping = false,
    isWidgetFocused = false,
    singleKeyShortcuts = true,
    isZoomed = false,
    isVideo = false,
  } = ctx;

  // Cmd+Z / Ctrl+Z undoes last decision/note when outside text inputs (native text undo stays intact while typing)
  if ((meta || ctrl) && !shift && !alt && k === "z" && !isTyping) {
    return { action: "undo", preventDefault: true };
  }

  // Escape always handled by the Escape ladder
  if (key === "Escape") {
    return { action: "escape", preventDefault: true };
  }

  // Tab, Shift+Tab, and F6 MUST always remain native browser focus navigation (WCAG AA)
  if (key === "F6" || key === "Tab") {
    return null;
  }

  // Alt+[ / Alt+] switches Revision (using event.code so macOS Option+[ ("“") works reliably)
  if (alt && !shift && !meta && !ctrl && !isTyping) {
    if (code === "BracketLeft" || key === "[") {
      return { action: "step-bundle", delta: -1, preventDefault: true };
    }
    if (code === "BracketRight" || key === "]") {
      return { action: "step-bundle", delta: 1, preventDefault: true };
    }
  }

  // Never intercept typing or other Alt/Meta/Ctrl combinations
  if (isTyping || meta || ctrl || alt) {
    return null;
  }

  // Inside ARIA composite widgets (slider, radiogroup, toolbar, listbox, video), arrows & Space belong to the widget
  if (isWidgetFocused) {
    if (
      key === "ArrowLeft" ||
      key === "ArrowRight" ||
      key === "ArrowUp" ||
      key === "ArrowDown" ||
      key === "Home" ||
      key === "End" ||
      key === " " ||
      key === "Enter"
    ) {
      return null;
    }
  }

  // Arrow keys & Home/End
  if (key === "ArrowLeft") {
    if (shift && isZoomed) return { action: "pan", dx: 80, dy: 0, preventDefault: true };
    if (!shift) return { action: "nav", delta: -1, preventDefault: true };
    return null;
  }
  if (key === "ArrowRight") {
    if (shift && isZoomed) return { action: "pan", dx: -80, dy: 0, preventDefault: true };
    if (!shift) return { action: "nav", delta: 1, preventDefault: true };
    return null;
  }
  if (key === "ArrowUp") {
    if (shift && isZoomed) return { action: "pan", dx: 0, dy: 80, preventDefault: true };
    if (!shift) return { action: "step-version", delta: -1, preventDefault: true };
    return null;
  }
  if (key === "ArrowDown") {
    if (shift && isZoomed) return { action: "pan", dx: 0, dy: -80, preventDefault: true };
    if (!shift) return { action: "step-version", delta: 1, preventDefault: true };
    return null;
  }
  if (key === "Home" && !shift) {
    return { action: "nav-edge", edge: "first", preventDefault: true };
  }
  if (key === "End" && !shift) {
    return { action: "nav-edge", edge: "last", preventDefault: true };
  }

  // WCAG 2.1.4: allow user to disable single-character shortcuts
  if (!singleKeyShortcuts) {
    return null;
  }

  // Help cheatsheet
  if (key === "?" || (code === "Slash" && shift)) {
    return { action: "cheatsheet", preventDefault: true };
  }

  // Space: manual flip (hold >= 200ms = peek handled by caller)
  if (key === " " && !shift) {
    return { action: "flip", preventDefault: true };
  }

  // Digits 0..9 (candidate local view) & Shift+0..9 (pin anchor) via event.code
  const digit = parseDigitCode(code, key);
  if (digit !== null) {
    if (shift) {
      return { action: "pin-anchor", index: digit, preventDefault: true };
    }
    return { action: "select-variant", index: digit, preventDefault: true };
  }

  // Zoom +/-
  if (key === "+" || key === "=" || code === "NumpadAdd") {
    return { action: "step-zoom", delta: 1, preventDefault: true };
  }
  if ((key === "-" || key === "_" || code === "NumpadSubtract") && !shift) {
    return { action: "step-zoom", delta: -1, preventDefault: true };
  }

  // Lens parameter stepper: , and . (Shift = 5x)
  if (code === "Comma" || key === "," || key === "<") {
    return { action: "adjust-param", delta: -1, multiplier: shift ? 5 : 1, preventDefault: true };
  }
  if (code === "Period" || key === "." || key === ">") {
    return { action: "adjust-param", delta: 1, multiplier: shift ? 5 : 1, preventDefault: true };
  }

  // Video shortcuts
  if (isVideo) {
    if (key === "[") return { action: "video-frame", delta: -1, preventDefault: true };
    if (key === "]") return { action: "video-frame", delta: 1, preventDefault: true };
    if (key === "{") return { action: "video-peak", delta: -1, preventDefault: true };
    if (key === "}") return { action: "video-peak", delta: 1, preventDefault: true };
    if (k === "k" && !shift) return { action: "video-play-toggle", preventDefault: true };
  }

  // Shift-modified letter shortcuts
  if (shift) {
    if (k === "c") return { action: "pin-mode", preventDefault: true };
    if (k === "d") return { action: "jump-diff-region", delta: -1, preventDefault: true };
    return null;
  }

  // Single-letter shortcuts (Fable's approved matrix)
  switch (k) {
    case "a":
      return { action: "decide", status: "approved", advance: true, preventDefault: true };
    case "r":
    case "n":
      return { action: "decide", status: "rejected", advance: false, preventDefault: true };
    case "u":
      return { action: "decide", status: "pending", advance: false, preventDefault: true };
    case "c":
      return { action: "comment", preventDefault: true };
    case "g":
      return { action: "voice-dictate", preventDefault: true };
    case "i":
      return { action: "toggle-drawer", preventDefault: true };
    case "q":
      return { action: "toggle-strip", preventDefault: true };
    case "v":
      return { action: "cycle-variant", preventDefault: true };
    case "p":
      return { action: "toggle-auto-panic", preventDefault: true };
    case "s":
      return { action: "set-lens", lens: "slider", preventDefault: true };
    case "o":
      return { action: "cycle-overlay", preventDefault: true };
    case "m":
      return { action: "cycle-mosaic", preventDefault: true };
    case "x":
      return { action: "toggle-interactive", preventDefault: true };
    case "z":
      return { action: "toggle-zoom", preventDefault: true };
    case "l":
      return { action: "toggle-columns", preventDefault: true };
    case "b":
      return { action: "toggle-bands", preventDefault: true };
    case "f":
      return { action: "toggle-fullscreen", preventDefault: true };
    case "e":
      return { action: "toggle-eval", preventDefault: true };
    case "d":
      return { action: "jump-diff-region", delta: 1, preventDefault: true };
    default:
      return null;
  }
}
