import { formatDecimal, t as tr } from "./i18n.mjs";
// Core shared state, API helpers, drafts/session stores, URL deep-link, undo bar, Reframe panel & voice dictation
const CONFIGURED_BASE = typeof window.__STUDIO_BASE_PATH__ === "string" ? window.__STUDIO_BASE_PATH__.replace(/\/+$/, "") : "";
const INFERRED_BASE = location.pathname.replace(/\/(?:index\.html)?$/, "");
export const BASE = CONFIGURED_BASE && (location.pathname === CONFIGURED_BASE || location.pathname.startsWith(CONFIGURED_BASE + "/")) ? CONFIGURED_BASE : INFERRED_BASE;
export const apiUrl = (p) => BASE + p;
export const mediaUrl = (projId, rel) => {
  const clean = String(rel || "").replace(/^\/+/, "");
  if (!projId || !clean) return "";
  return apiUrl(`/media/${encodeURIComponent(projId)}/${clean}`);
};
export const AUTO_PANIC_MS = 250;

/* ───────── Shared mutable runtime ───────── */
export const runtime = {
  sseConnected: false,
  pointerDownInMain: false,
  reusableDesignStripSig: "",
  isIntentionalReload: false,
  initialSessionApplied: false,
  pendingDeepLink: null,
  displayedReview: null,
  eyeballMod: null,
  inspectorLoadFailed: false,
  pendingDraftsSyncedOnce: false,
  lastAppliedRevision: "",
  activeVaCleanup: null,
  activeVaTextNoteFlusher: null,
  activeVaActionBridge: null, // { openNote(), startVoice(), jumpNote(), reframe(), hasDraft() }
  hqData: null,
  sysStatus: null,
  sysLoading: false,
  savingLanguage: false,
  sysUpdating: false,
  sysConfirmUntil: 0,
  sysConfirmTimer: null,
  sysChangelogExpanded: false,
};


export const MODES = [
  { id: "design", label: "Design", icon: "layers" },
  { id: "reels", get label() { return tr("videos"); }, icon: "film" },
  { id: "texts", get label() { return tr("copy"); }, icon: "file" },
  { id: "guide", get label() { return tr("guide"); }, icon: "book" },
];

export function normalizeMode(raw) {
  const m = String(raw || "").trim().toLowerCase();
  if (m === "brand") return "guide";
  if (m === "canvas") return "design";
  if (m === "videos" || m === "video" || m === "vídeos" || m === "vídeo") return "reels";
  if (m === "hq" || m === "portfolio") return "hq";
  return MODES.some((x) => x.id === m) ? m : "";
}

export const STATUS_LABEL = {
  draft: "Draft",
  get needs_changes() { return tr("adjust"); },
  get approved_draft() { return tr("draftApproved"); },
  get ready_for_final() { return tr("finalHdQueue"); },
  final: "Final HD",
  get discarded() { return tr("discarded"); },
  get approved() { return tr("approved"); },
  get rejected() { return tr("rejected"); },
  get pending() { return tr("pending"); },
};

export function safeGet(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
export function safeSet(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

function numberPref(key, fallback, min, max) {
  const value = Number(safeGet(key, ""));
  return safeGet(key, "") !== "" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Remember how the reviewer likes to look at comparisons, across items, reviews and reloads. */
export function saveViewerPrefs() {
  safeSet("ls_columns", ui.columnsPreferred ? "1" : "0");
  safeSet("ls_overlay_opacity", String(ui.overlayOpacity));
  safeSet("ls_diff_tolerance", String(ui.diffTolerance));
  safeSet("ls_auto_panic_ms", String(ui.autoPanicMs));
  safeSet("ls_auto_panic", ui.autoPanicWanted ? "1" : "0");
  safeSet("ls_nerd_metrics", ui.nerdMetrics ? "1" : "0");
}

/* ───────── Rascunhos persistentes & recuperação de sessão (global) ───────── */
export const DRAFT_STORE_KEY = "ls_drafts_v1";
export const SESSION_STORE_KEY = "ls_session_v1";
export const RELOAD_FOCUS_KEY = "ls_reload_focus_v1";
export const DRAFT_MAX_ENTRIES = 200;

export const draftBaselines = new Map();
export const draftMeta = {};

export function loadDraftStore() {
  const out = {};
  try {
    const raw = localStorage.getItem(DRAFT_STORE_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return out;
    for (const [k, entry] of Object.entries(parsed)) {
      if (typeof entry === "string") {
        out[k] = entry;
        draftMeta[k] = Date.now();
      } else if (entry && typeof entry.v === "string") {
        out[k] = entry.v;
        draftMeta[k] = Number(entry.t) || Date.now();
      }
    }
  } catch {}
  return out;
}

export function persistDraftStore() {
  try {
    const entries = Object.keys(ui.drafts)
      .map((k) => [k, { v: ui.drafts[k], t: draftMeta[k] || Date.now() }])
      .sort((a, b) => b[1].t - a[1].t)
      .slice(0, DRAFT_MAX_ENTRIES);
    if (entries.length === 0) {
      localStorage.removeItem(DRAFT_STORE_KEY);
      return;
    }
    const payload = {};
    for (const [k, v] of entries) payload[k] = v;
    localStorage.setItem(DRAFT_STORE_KEY, JSON.stringify(payload));
  } catch {}
}

export function registerDraftBaseline(key, baseline = "") {
  if (!key) return;
  draftBaselines.set(key, String(baseline ?? ""));
}

export function getDraft(key) {
  return key && Object.prototype.hasOwnProperty.call(ui.drafts, key) ? ui.drafts[key] : undefined;
}

export function hasDraft(key, baseline = undefined) {
  if (!key || !Object.prototype.hasOwnProperty.call(ui.drafts, key)) return false;
  const base = baseline !== undefined ? String(baseline ?? "") : (draftBaselines.get(key) ?? "");
  const val = String(ui.drafts[key] ?? "");
  return val !== base && (val.trim().length > 0 || base.trim().length > 0);
}

export function setDraft(key, value, baseline = undefined) {
  if (!key) return;
  const base = baseline !== undefined ? String(baseline ?? "") : (draftBaselines.get(key) ?? "");
  const val = String(value ?? "");
  if (val === base || (!base && val.length === 0)) {
    if (Object.prototype.hasOwnProperty.call(ui.drafts, key)) {
      delete ui.drafts[key];
      delete draftMeta[key];
      persistDraftStore();
    }
    return;
  }
  ui.drafts[key] = val;
  draftMeta[key] = Date.now();
  persistDraftStore();
}

export function clearDraft(key) {
  if (!key) return;
  if (Object.prototype.hasOwnProperty.call(ui.drafts, key)) {
    delete ui.drafts[key];
    delete draftMeta[key];
    persistDraftStore();
  }
  syncDraftBadges();
}

export function syncDraftBadges() {
  document.querySelectorAll("[data-draft-badge]").forEach((badge) => {
    const keys = String(badge.dataset.draftBadge || "").split(",").map((s) => s.trim()).filter(Boolean);
    badge.hidden = !keys.some((k) => hasDraft(k));
  });
}

export function flushAllVisibleDrafts() {
  document.querySelectorAll("[data-draft-key]").forEach((el) => {
    const key = el.dataset.draftKey;
    if (!key || !("value" in el)) return;
    const modal = el.closest(".modal");
    if (modal && !modal.classList.contains("open")) return;
    setDraft(key, el.value);
  });
}

export function hasActiveScreenDraft() {
  let dirty = false;
  document.querySelectorAll("[data-draft-key]").forEach((el) => {
    if (dirty) return;
    const key = el.dataset.draftKey;
    if (!key || !("value" in el)) return;
    const modal = el.closest(".modal");
    if (modal && !modal.classList.contains("open")) return;
    const base = draftBaselines.get(key) ?? "";
    const val = String(el.value ?? "");
    if (val !== base && (val.trim().length > 0 || base.trim().length > 0)) {
      dirty = true;
    }
  });
  return dirty;
}

export function loadSessionStore() {
  const empty = { bundleByProject: {}, itemByBundle: {}, drawerOpen: false, reelByProject: {}, reelTab: "notes", textByProject: {} };
  try {
    const raw = localStorage.getItem(SESSION_STORE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return empty;
    return {
      bundleByProject: parsed.bundleByProject && typeof parsed.bundleByProject === "object" ? parsed.bundleByProject : {},
      itemByBundle: parsed.itemByBundle && typeof parsed.itemByBundle === "object" ? parsed.itemByBundle : {},
      drawerOpen: Boolean(parsed.drawerOpen),
      reelByProject: parsed.reelByProject && typeof parsed.reelByProject === "object" ? parsed.reelByProject : {},
      reelTab: parsed.reelTab === "script" ? "script" : "notes",
      textByProject: parsed.textByProject && typeof parsed.textByProject === "object" ? parsed.textByProject : {},
    };
  } catch {
    return empty;
  }
}

export const sessionStore = loadSessionStore();

export function persistSessionStore() {
  try {
    localStorage.setItem(SESSION_STORE_KEY, JSON.stringify(sessionStore));
  } catch {}
}

export function parseUrlDeepLink(rawUrl = null) {
  try {
    const parsed = rawUrl ? new URL(rawUrl, location.href) : new URL(location.href);
    const search = parsed.searchParams;
    const hashRaw = String(parsed.hash || "").replace(/^#/, "");
    const hash = hashRaw.includes("=") ? new URLSearchParams(hashRaw) : new URLSearchParams();
    const pick = (...names) => {
      for (const n of names) {
        const v = search.get(n) ?? hash.get(n);
        if (v !== null && v.trim() !== "") return v.trim();
      }
      return "";
    };
    const project = pick("project", "company", "p");
    const review = pick("review", "bundle", "b");
    const item = pick("item", "i");
    const reel = pick("reel", "video");
    const text = pick("text");
    const filter = pick("filter", "status");
    const drawerRaw = pick("drawer");
    const drawer = drawerRaw ? (drawerRaw === "1" || drawerRaw.toLowerCase() === "true") : null;
    const timeRaw = pick("t", "time");
    const time = timeRaw && Number.isFinite(Number(timeRaw)) && Number(timeRaw) >= 0 ? Number(timeRaw) : null;
    const rev = Number(pick("rev")) || null;
    // `view=canvas|stage` picks the lens. Any other `view` value stays the older alias for `mode`.
    const viewRaw = pick("view").toLowerCase();
    const view = viewRaw === "canvas" || viewRaw === "stage" ? viewRaw : "";
    let mode = normalizeMode(view ? pick("mode", "tab", "m") : pick("mode", "view", "tab", "m"));
    if (!mode) {
      if (review || item) mode = "design";
      else if (reel) mode = "reels";
      else if (text) mode = "texts";
    }
    const hasAny = Boolean(project || mode || review || item || reel || text || filter || drawer !== null || view);
    return { hasAny, project, mode, review, item, reel, text, filter, drawer, time, rev, view };
  } catch {
    return { hasAny: false, project: "", mode: "", review: "", item: "", reel: "", text: "", filter: "", drawer: null, time: null, rev: null, view: "" };
  }
}

runtime.pendingDeepLink = parseUrlDeepLink();

export function draftBarHtml(keys, discardTargetId = "") {
  const keyList = Array.isArray(keys) ? keys : [keys];
  const visible = keyList.some((k) => hasDraft(k));
  return `<span class="draft-bar" data-draft-badge="${esc(keyList.join(","))}" ${visible ? "" : "hidden"}>
    <span class="draft-dot" aria-hidden="true"></span><span>${tr("draftSaved")}</span>${discardTargetId ? ` · <button type="button" class="link" data-draft-discard="${esc(keyList.join(","))}" data-draft-target="${esc(discardTargetId)}">${tr("discard")}</button>` : ""}
  </span>`;
}

export const REEL_SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const initialReelSpeed = (() => {
  const n = Number(safeGet("ls_reel_speed", "1"));
  return REEL_SPEEDS.includes(n) ? n : 1;
})();

export const ui = {
  state: null,
  projectId: runtime.pendingDeepLink.project || safeGet("ls_project", ""),
  mode: normalizeMode(runtime.pendingDeepLink.mode || safeGet("ls_mode", "design")) || "design",
  view: runtime.pendingDeepLink.view === "canvas" ? "canvas" : "stage", // stage (carousel) | canvas (opt-in lens)
  mobileProjOpen: false,
  toolsOpen: false,
  sysOpen: false,
  hqActiveIdx: 0,
  hqMenuCompanyId: "",
  updatesQueue: null,
  reelSpeed: initialReelSpeed,
  guideOpen: { palette: false, terms: false },
  guideDocByProject: {},
  reelId: "",
  reelTab: "notes",
  reelPanelOpen: false,
  reelTimeCursor: -1,
  textKey: "", // "text:<id>" ou "reel:<id>"
  textPanelOpen: false,
  stripOpen: { design: false, reels: false, texts: false },
  stripPinned: {
    design: safeGet("ls_design_strip_pin", "0") === "1",
    reels: safeGet("ls_reel_strip_pin", "0") === "1",
    texts: safeGet("ls_text_strip_pin", "0") === "1",
  },
  stripPeek: { design: false, reels: false, texts: false },
  freeSelectMode: safeGet("ls_free_select", "0") === "1",
  textMarkdown: safeGet("ls_text_md", "1") !== "0",
  tapWordMode: false,
  bundleId: "",
  designIdx: 0,
  filter: { surface: "all", status: "active", q: "" },
  bucketFilter: { design: "active", reels: "active", texts: "active" },
  pinnedInFilter: { design: null, reels: null, texts: null },
  textNoteCursor: -1,
  lens: safeGet("ls_lens", safeGet("ls_view", "panic")), // panic | slider | overlay | mosaic
  show: "after", // before | after (Modo Pânico)
  overlayOpacity: numberPref("ls_overlay_opacity", 85, 0, 100),
  diffTolerance: numberPref("ls_diff_tolerance", 0, 0, 40),
  mosaicMode: "pair", // pair | grid
  autoPanicWanted: safeGet("ls_auto_panic", "0") === "1", // reviewer intent, survives navigation and reload
  autoPanicExplicit: false, // pressed in this session, so it may resume under reduced motion
  autoPanicHold: false, // paused on the current item only
  autoPanicActive: false, // flipping right now
  autoPanicMs: numberPref("ls_auto_panic_ms", AUTO_PANIC_MS, 100, 1500),
  nerdMetrics: safeGet("ls_nerd_metrics", "0") === "1",
  cut: 50,
  zoom: 1,
  columns: safeGet("ls_columns", "1") !== "0", // what this item shows; aligning bands turns it off temporarily
  columnsPreferred: safeGet("ls_columns", "1") !== "0",
  longHintShown: false,
  longHintVisible: false,
  bands: false,
  anchorByItem: {}, // itemId -> "before" | variantId
  viewedVariantByItem: {}, // itemId -> "before" | variantId (local view, does not mutate server!)
  evalExpanded: false,
  evalDiffCursor: -1,
  moreOpen: false,
  cmdOpen: false,
  cheatOpen: false,
  historyOpen: false,
  lightboxOpen: false,
  frameAnnotating: false,
  reelDrawing: false, // inline drawing over the paused video, with the note composer still live
  singleKeyShortcuts: safeGet("ls_single_keys", "1") !== "0",
  decisionFrame: safeGet("ls_decision_frame", "1") !== "0",
  pinMode: false,
  pendingPin: null,
  drawerOpen: sessionStore.drawerOpen,
  pkgOpen: false,
  filterOpen: false,
  interactive: false,
  interactiveFullscreen: false,
  interactiveViewport: "fit",
  interactiveViewportByItem: {},
  drafts: loadDraftStore(),
  recording: false,
  recognition: null,
  reframing: false,
  vaNoteEditing: false,
  rec: {
    active: false,
    starting: false,
    saving: false,
    scope: safeGet("ls_rec_scope", "stage") === "screen" ? "screen" : "stage",
    effectiveScope: "stage",
    startedAt: 0,
    elapsedSec: 0,
    tool: "interact",
    lastDrawTool: "pen",
    pinned: false,
    muted: false,
    noMic: false,
    micSilent: false,
    hasVideo: false,
    hasAudio: false,
    uploading: [],
    highlightRecId: "",
    compactToolsOpen: false,
    expandedTranscripts: {},
  },
};
if (ui.lens === "side") ui.lens = "mosaic";
if (!["panic", "slider", "overlay", "mosaic"].includes(ui.lens)) ui.lens = "panic";
ui.mode = normalizeMode(ui.mode) || "design";
safeSet("ls_mode", ui.mode);

let liveAnnounceTimer = null;
export function announce(msg, { immediate = false } = {}) {
  const el = document.getElementById("liveAnnouncer");
  if (!el || (!msg && !immediate)) return;
  clearTimeout(liveAnnounceTimer);
  if (immediate) {
    el.textContent = msg;
    return;
  }
  liveAnnounceTimer = setTimeout(() => {
    el.textContent = msg;
  }, 400);
}

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function fmtSec(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return "";
  const s = Math.max(0, Math.floor(Number(sec)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}
export function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2200);
}
export async function req(p, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  const urlPath = method === "GET" && (p === "/api/state" || p.startsWith("/api/state?"))
    ? `${p}${p.includes("?") ? "&" : "?"}_=${Date.now()}`
    : p;
  if (method === "DELETE") {
    const headers = new Headers(opts.headers);
    headers.set("Content-Type", "application/json");
    opts = { ...opts, headers };
  }
  const r = await fetch(apiUrl(urlPath), { cache: "no-store", ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data.error || `HTTP ${r.status}`);
    err.status = r.status;
    err.code = data.code || "";
    err.data = data;
    throw err;
  }
  return data;
}
export function send(p, method, body) {
  return req(p, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
}
export function makeClientAnnId() {
  return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export const projPath = (proj, sub) => `/api/projects/${encodeURIComponent(proj.id)}${sub}`;

export function currentProject() {
  if (!ui.state?.projects?.length) return null;
  return ui.state.projects.find((p) => p.id === ui.projectId) || ui.state.projects[0];
}

export function isRecBusy() {
  return Boolean(ui.rec?.active || ui.rec?.starting || ui.rec?.saving || (ui.rec?.uploading && ui.rec.uploading.length > 0));
}

export function toggleInstantNoAnim(el) {
  if (!el) return;
  el.classList.add("no-anim");
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove("no-anim")));
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 KB";
  if (n >= 1024 * 1024) return `${formatDecimal(n / (1024 * 1024))} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
