import { t as tr } from "./i18n.mjs";
/**
 * App-level keyboard map: global keys, mode and project zapping, review recording, and the
 * HQ, Reels, Texts and Guide matrices. Design mode delegates to the image inspector's own
 * resolver, which the caller passes in once it has loaded. Pure and DOM-free so Node tests import it.
 */

export const SHORTCUT_GROUPS = [
  {
    get title() { return tr("navigationAndCommands"); },
    items: [
      { keys: "⌥0-4 / ⌃0-4", get label() { return tr("switchModePortfolioHqDesignVideosCopy"); } },
      { keys: "⌃[ / ⌃] · ⌥↑ / ⌥↓", get label() { return tr("previousNextProject"); } },
      { keys: "← / →", get label() { return tr("previousNextItemInTheFilteredQueue"); } },
      { keys: "↑ / ↓", get label() { return tr("switchBetweenBeforeAndItemVariants"); } },
      { keys: "Q", get label() { return tr("toggleQueueFilmstripAndFilters"); } },
      { keys: "⌥[ / ⌥]", get label() { return tr("previousNextReview"); } },
      { keys: "Home / End", get label() { return tr("firstLastItem"); } },
      { keys: "⌘K / Ctrl+K", get label() { return tr("commandPaletteActionsAndTools"); } },
      { keys: "⌘⇧K / Ctrl+Shift+K", get label() { return tr("goToACompanyReviewScreenVideo"); } },
      { keys: "?", get label() { return tr("keyboardShortcuts"); } },
      { keys: "Esc", get label() { return tr("closeLevelReturnToFlip"); } },
    ],
  },
  {
    get title() { return tr("decisionsAndVoiceDesignAndVideos"); },
    items: [
      { keys: "A", get label() { return tr("approveDesignAdvancesVideosApprovesDraft"); } },
      { keys: "Shift+A", get label() { return tr("finalReleaseShortcut"); } },
      { keys: "C", get label() { return tr("requestChangesAndOpenALiveNote"); } },
      { keys: "Shift+C", get label() { return tr("spatialPinDesignTimestampedNoteVideos"); } },
      { keys: "R / N", get label() { return tr("rejectDiscardReframeInCopy"); } },
      { keys: "U", get label() { return tr("returnToPendingDraft"); } },
      { keys: "G / ⌥G / ⌘⇧M", get label() { return tr("startStopVoiceRecordingAutoSave"); } },
      { keys: "⇧R", get label() { return tr("startStopReviewRecordingStageVoiceClicks"); } },
      { keys: "T / ⇧T / M", get label() { return tr("whileRecordingDrawToolMark"); } },
      { keys: "⌘Z / Ctrl+Z", get label() { return tr("undoLastActionOrNote"); } },
      { keys: "I", get label() { return tr("toggleDetails"); } },
    ],
  },
  {
    get title() { return tr("lensesAndControls"); },
    items: [
      { get keys() { return tr("space"); }, get label() { return tr("flipShortcutHint"); } },
      { keys: "P", get label() { return tr("autoFlipMinimum350Ms"); } },
      { keys: "S", get label() { return tr("sliderCurtain"); } },
      { keys: "O", get label() { return tr("overlayModes"); } },
      { keys: "M", get label() { return tr("mosaic2UpGridFlip"); } },
      { keys: "X", get label() { return tr("interactiveHtmlPreviewWhenAvailable"); } },
      { keys: ", / .", get label() { return tr("adjustTheLensParameterShift5"); } },
      { keys: "D / Shift+D", get label() { return tr("nextPreviousDifferenceDesignNoteVideosCopy"); } },
    ],
  },
  {
    get title() { return tr("variantsAndViewport"); },
    items: [
      { keys: "V", get label() { return tr("cycleThroughVariantsLocally"); } },
      { keys: "0 · 1-9", get label() { return tr("showBeforeVariantAI"); } },
      { keys: "Shift+0-9", get label() { return tr("pinComparisonAnchor"); } },
      { get keys() { return tr("zHoldZ"); }, get label() { return tr("zoomFit100LoupeWheel28"); } },
      { keys: "+ / −", get label() { return tr("zoomInOut"); } },
      { keys: "L", get label() { return tr("longPageColumns"); } },
      { keys: "B", get label() { return tr("bandAlignment"); } },
      { keys: "E", get label() { return tr("expandEvaluationSignal"); } },
      { keys: "F", get label() { return tr("fullScreen"); } },
    ],
  },
];

const MODE_ZAP_MAP = { 0: "hq", 1: "design", 2: "reels", 3: "texts", 4: "guide" };
const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", " ", "Enter"]);

/** Digit from KeyboardEvent.code, immune to Shift+1 -> "!" and macOS Option+digit characters. */
function parseDigitCode(code, key) {
  const m = /^Digit([0-9])$/.exec(String(code || ""));
  if (m) return Number(m[1]);
  if (/^[0-9]$/.test(String(key || ""))) return Number(key);
  return null;
}

export function normalizeKeymapMode(raw) {
  const mode = String(raw || "design").toLowerCase();
  return mode === "brand" ? "guide" : mode === "portfolio" ? "hq" : mode;
}

const act = (action, extra = {}) => ({ action, ...extra, preventDefault: true });

function resolveGlobal({ key, code, k, shift, ctrl, meta, alt }, { isTyping }) {
  if ((meta || ctrl) && !alt && k === "k") return act("command-palette");
  if ((meta || ctrl) && shift && !alt && k === "m") return act("voice-dictate");
  if (alt && !ctrl && !meta && !shift && (code === "KeyG" || k === "g")) return act("voice-dictate");
  if ((meta || ctrl) && !shift && !alt && k === "z" && !isTyping) return act("undo");
  if (key === "Escape") return act("escape");
  if (isTyping || meta) return null;
  if ((alt && !ctrl) || (ctrl && !alt)) {
    const digit = shift ? null : parseDigitCode(code, key);
    if (digit !== null && MODE_ZAP_MAP[digit]) return act("switch-mode", { mode: MODE_ZAP_MAP[digit] });
  }
  const prev = code === "BracketLeft" || key === "[";
  const next = code === "BracketRight" || key === "]";
  if (ctrl && !alt && !shift && (prev || next)) return act("cycle-project", { delta: prev ? -1 : 1 });
  if (alt && shift && !ctrl && (prev || next || key === "{" || key === "}")) return act("cycle-project", { delta: prev || key === "{" ? -1 : 1 });
  if (alt && !ctrl && !shift && (code === "ArrowUp" || key === "ArrowUp")) return act("cycle-project", { delta: -1 });
  if (alt && !ctrl && !shift && (code === "ArrowDown" || key === "ArrowDown")) return act("cycle-project", { delta: 1 });
  return null;
}

function resolveRecording({ k, shift }, { isRecording }) {
  if (shift && k === "r") return act("rec-toggle");
  if (!isRecording) return null;
  if (k === "t") return act(shift ? "rec-tool-cycle" : "rec-tool-toggle");
  if (!shift && k === "m") return act("rec-mark");
  return null;
}

const REELS_KEYS = {
  a: act("decide", { status: "approved_draft", advance: false }),
  c: act("comment"),
  r: act("decide", { status: "discarded", advance: false }),
  n: act("decide", { status: "discarded", advance: false }),
  u: act("decide", { status: "draft", advance: false }),
  g: act("voice-dictate"),
  d: act("jump-time-note", { delta: 1 }),
  k: act("video-play-toggle"),
  i: act("toggle-drawer"),
  q: act("toggle-strip"),
};
const REELS_SHIFT_KEYS = {
  a: act("promote-final", { status: "ready_for_final" }),
  c: act("time-pin"),
  d: act("jump-time-note", { delta: -1 }),
};
const TEXTS_KEYS = {
  a: act("decide", { status: "approved", advance: false }),
  c: act("comment"),
  n: act("decide", { status: "rejected", advance: false }),
  u: act("decide", { status: "pending", advance: false }),
  g: act("voice-dictate"),
  d: act("jump-text-note", { delta: 1 }),
  i: act("toggle-drawer"),
  q: act("toggle-strip"),
};
const TEXTS_SHIFT_KEYS = { d: act("jump-text-note", { delta: -1 }) };

function resolveNavigation({ key, shift }, mode) {
  if (mode === "reels" && (key === "ArrowLeft" || key === "ArrowRight")) {
    const dir = key === "ArrowLeft" ? -1 : 1;
    return shift ? act("video-seek", { deltaSec: 5 * dir }) : act("nav", { delta: dir });
  }
  if (shift) return null;
  if (mode === "reels" && key === "Enter") return act("time-pin");
  if (mode === "reels" || mode === "texts") {
    if (key === "ArrowLeft" || key === "ArrowRight") return act("nav", { delta: key === "ArrowLeft" ? -1 : 1 });
    if (key === "Home" || key === "End") return act("nav-edge", { edge: key === "Home" ? "first" : "last" });
  }
  if (mode === "hq") {
    if (key === "ArrowUp" || key === "ArrowDown") return act("hq-nav", { delta: key === "ArrowUp" ? -1 : 1 });
    if (key === "Enter") return act("hq-open");
  }
  return null;
}

function resolveModeLetters(e, mode) {
  const { key, code, k, shift } = e;
  if (key === "?" || (code === "Slash" && shift)) return act("cheatsheet");
  if (mode === "hq") {
    const digit = parseDigitCode(code, key);
    return !shift && digit !== null && digit >= 1 ? act("hq-pick", { index: digit - 1 }) : null;
  }
  if (mode === "reels") {
    if (!shift && key === " ") return act("video-play-toggle");
    if (!shift && (key === "[" || key === "]")) return act("video-frame", { delta: key === "[" ? -1 : 1 });
    return (shift ? REELS_SHIFT_KEYS : REELS_KEYS)[k] || null;
  }
  if (mode === "texts") return (shift ? TEXTS_SHIFT_KEYS : TEXTS_KEYS)[k] || null;
  return null; // guide: only global shortcuts and ?
}

/**
 * Resolve a KeyboardEvent-like object to an app action, or null to let the browser handle it.
 * @param {object} event - { key, code, shiftKey, ctrlKey, metaKey, altKey }
 * @param {object} ctx - { mode, isTyping, isWidgetFocused, singleKeyShortcuts, isRecording, ...inspector context }
 * @param {Function|null} resolveInspectorShortcut - the image inspector's resolver for Design mode, when loaded
 */
export function resolveAppShortcut(event, ctx = {}, resolveInspectorShortcut = null) {
  if (!event) return null;
  const key = String(event.key || "");
  const e = {
    key,
    code: String(event.code || ""),
    k: key.toLowerCase(),
    shift: Boolean(event.shiftKey),
    ctrl: Boolean(event.ctrlKey),
    meta: Boolean(event.metaKey),
    alt: Boolean(event.altKey),
  };
  const { isTyping = false, isWidgetFocused = false, singleKeyShortcuts = true, isRecording = false } = ctx;
  const mode = normalizeKeymapMode(ctx.mode);

  if (key === "F6" || key === "Tab") return null;
  const global = resolveGlobal(e, { isTyping });
  if (global) return global;

  const plainKey = !isTyping && !e.meta && !e.ctrl && !e.alt;
  if (plainKey && singleKeyShortcuts) {
    const rec = resolveRecording(e, { isRecording });
    if (rec) return rec;
  }

  if (mode === "design") {
    return typeof resolveInspectorShortcut === "function" ? resolveInspectorShortcut(event, ctx) : null;
  }
  if (!plainKey) return null;
  if (isWidgetFocused && NAV_KEYS.has(key)) return null;
  const nav = resolveNavigation(e, mode);
  if (nav) return nav;
  if (!singleKeyShortcuts) return null;
  return resolveModeLetters(e, mode);
}
