/**
 * <eyeball-inspector> · 120fps Visual Review Web Component
 *
 * Persistent Shadow DOM layers, rAF-coalesced GPU transforms, off-thread img.decode() preloading,
 * 4 lenses (Panic, Slider, Overlay [onion/difference/heatmap], Mosaic), Multi-variant + Anchor pinning,
 * Long-Page Column Spread, Cut-and-Anchor Band Alignment markers, Synchronized Zoom/Pan & Loupe,
 * iPad Safari touch disambiguation, and 3 shells (studio | standalone | minimal).
 */

import { createCamera, clamp } from "./camera.mjs";
import { withLayout } from "./layout.mjs";
import { withInteractions } from "./interactions.mjs";
import {
  AUTO_PANIC_DEFAULT_MS,
  AUTO_PANIC_MIN_MS,
  AUTO_PANIC_MAX_MS,
  getAutoPanicPolicy,
} from "./shortcuts.mjs";

const BaseHTMLElement = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

const PRELOAD_CACHE_MAX = 10;
const IDLE_HIDE_MS = 2500;

function isReducedMotion() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

function isCoarsePointer() {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.("(pointer: coarse)")?.matches);
}

const isImageReady = (img) => Boolean(img && img.complete && img.naturalWidth > 0);

/** Draw an image contained (letterboxed) in cw×ch; returns the painted rect { x, y, w, h }. */
function drawImageContained(c2d, img, cw, ch) {
  const s = Math.min(cw / img.naturalWidth, ch / img.naturalHeight);
  const w = img.naturalWidth * s;
  const h = img.naturalHeight * s;
  const box = { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
  c2d.drawImage(img, box.x, box.y, box.w, box.h);
  return box;
}

export class EyeballInspector extends withInteractions(withLayout(BaseHTMLElement)) {
  static get observedAttributes() {
    return ["src", "chrome", "lens", "readonly", "lang"];
  }

  constructor() {
    super();
    this._mounted = false;
    this._initialized = false;
    this._intersectionObserver = null;
    this._resizeObserver = null;
    this._stageRect = { left: 0, top: 0, width: 1, height: 1 };
    this._frameRect = { left: 0, top: 0, width: 0, height: 0 };
    this._naturalDims = { width: 0, height: 0 };
    this._camera = createCamera();
    this._preloadCache = new Map();
    this._preloadGen = 0;
    this._preloadQueue = [];
    this._preloadRunning = false;
    this._rafId = 0;
    this._gestureClearTimer = null;
    this._idleTimer = null;
    this._announceTimer = null;

    // Auto-Panic timers
    this._autoPanicTimer = null;
    this._autoPanicDeadlineTimer = null;
    this._autoPanicCycles = 0;

    // Pointer / Touch disambiguation state
    this._pointers = new Map();
    this._dragMode = null; // null | "cut" | "pan" | "tap-candidate"
    this._dragPointerId = null;
    this._dragMoved = false;
    this._peekTimer = null;
    this._lastTap = { time: 0, x: 0, y: 0 };
    this._loupeHeld = false;
    this._loupeZoom = 3;
    this._pointerPos = { x: 0, y: 0 };

    // Current item & inspector state
    this._item = null;
    this._columnLayout = null;
    this._overlayOpacityByMode = { onion: 50, heatmap: 100 };
    this._state = {
      lens: "panic", // panic | slider | overlay | mosaic
      show: "after", // before | after
      overlayMode: "onion", // onion | difference | heatmap
      overlayOpacity: 50, // 0..100
      overlayGain: 1, // 1..8 (difference mode)
      cut: 50, // 0..100
      mosaicMode: "pair", // pair | grid
      columns: false,
      bands: false,
      pinMode: false,
      autoPanicActive: false,
      autoPanicMs: AUTO_PANIC_DEFAULT_MS,
      peeking: false,
      zoom: 1,
      anchorId: "before", // "before" | variant.id
      candidateId: null, // variant.id | "before" | null
      evalHighlightBbox: null,
      singleKeyShortcuts: true,
    };

    // Bound global listeners
    this._onVisibilityChange = () => {
      if (document.visibilityState === "hidden") this.stopAutoPanic();
    };
    this._onHostKeyDown = (ev) => this._handleEmbeddedKeyDown(ev);
    this._onHostKeyUp = (ev) => this._handleEmbeddedKeyUp(ev);
  }

  connectedCallback() {
    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" });
    }
    if (!this._mounted) {
      this._buildShadowDom();
      this._mounted = true;
    }

    const chrome = this.getAttribute("chrome") || "studio";
    this._els.root.dataset.chrome = chrome;
    if (isCoarsePointer()) this._els.root.dataset.coarse = "true";

    this._pendingDisconnect = false;

    if (chrome === "minimal" && typeof IntersectionObserver !== "undefined" && !this._initialized) {
      this._intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            this._intersectionObserver?.disconnect();
            this._intersectionObserver = null;
            this._initRuntime();
          }
        },
        { rootMargin: "200px" }
      );
      this._intersectionObserver.observe(this);
    } else {
      this._initRuntime();
    }
  }

  disconnectedCallback() {
    this._pendingDisconnect = true;
    // Defer teardown to microtask so synchronous detach/re-attach (e.g. renderAll) is a no-op
    queueMicrotask(() => {
      if (this.isConnected || !this._pendingDisconnect) return;
      this._detachRuntime();
    });
  }

  _attachRuntime() {
    if (this._runtimeAttached) return;
    this._runtimeAttached = true;

    document.addEventListener("visibilitychange", this._onVisibilityChange);

    if (typeof ResizeObserver !== "undefined" && !this._resizeObserver && this._els?.stage) {
      this._resizeObserver = new ResizeObserver(() => {
        this._measureRects();
        this._syncColumnLayout();
        this._syncBandFrameSize();
        this._schedulePaint();
      });
      this._resizeObserver.observe(this._els.stage);
      if (this._els.frame) this._resizeObserver.observe(this._els.frame);
    }

    if (this.getAttribute("chrome") !== "studio") {
      this.addEventListener("keydown", this._onHostKeyDown);
      this.addEventListener("keyup", this._onHostKeyUp);
    }
  }

  _detachRuntime() {
    this._runtimeAttached = false;
    this.stopAutoPanic();
    this._clearPeek();
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = 0;
    }
    clearTimeout(this._gestureClearTimer);
    clearTimeout(this._idleTimer);
    clearTimeout(this._announceTimer);
    this._intersectionObserver?.disconnect();
    this._intersectionObserver = null;
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    this.removeEventListener("keydown", this._onHostKeyDown);
    this.removeEventListener("keyup", this._onHostKeyUp);
  }

  attributeChangedCallback(name, oldVal, newVal) {
    if (oldVal === newVal) return;
    if (name === "lang" && this._mounted) {
      this._localizeShell();
      this._syncDomState();
    } else if (name === "chrome" && this._els?.root) {
      this._els.root.dataset.chrome = newVal || "studio";
    } else if (name === "lens" && newVal && ["panic", "slider", "overlay", "mosaic"].includes(newVal)) {
      this.setLens(newVal);
    } else if (name === "src" && newVal && this._initialized) {
      this._loadSrcBundle(newVal);
    }
  }

  _initRuntime() {
    this._attachRuntime();
    if (this._initialized) {
      this._measureRects();
      this._syncColumnLayout();
      this._schedulePaint();
      return;
    }
    this._initialized = true;

    this._measureRects();
    this._hydrateFromLightDomOrSrc();
    this._syncDomState();
    this._schedulePaint();
  }

  _hydrateFromLightDomOrSrc() {
    const src = this.getAttribute("src");
    if (src) {
      this._loadSrcBundle(src);
      return;
    }
    const imgs = [...this.querySelectorAll("img")];
    if (imgs.length && !this._item) {
      const beforeEl = this.querySelector('img[data-role="before"]') || imgs[0];
      const afterEl = this.querySelector('img[data-role="after"]') || imgs[1] || imgs[0];
      this.setItem({
        id: this.getAttribute("data-item-id") || "embed",
        title: afterEl?.alt || beforeEl?.alt || this._t("visualComparison"),
        beforeUrl: beforeEl?.src || "",
        afterUrl: afterEl?.src || "",
      });
    }
  }

  async _loadSrcBundle(src) {
    try {
      const res = await fetch(src, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const first = Array.isArray(data?.items) ? data.items[0] : data;
      if (!first) return;
      const base = new URL(src, typeof location !== "undefined" ? location.href : "http://localhost/");
      const resolveRel = (rel) => (rel ? new URL(rel, base).toString() : "");
      this.setItem({
        id: first.id || "item-1",
        title: first.title || "",
        beforeUrl: resolveRel(first.beforeImage),
        afterUrl: resolveRel(first.afterImage || first.variants?.[0]?.afterImage),
        diffUrl: resolveRel(first.diffImage),
        variants: (first.variants || []).map((v) => ({
          id: v.id,
          label: v.label || v.id,
          url: resolveRel(v.afterImage),
          diffUrl: resolveRel(v.diffImage),
          bands: v.bands,
          eval: v.eval,
        })),
        dimensions: first.dimensions,
        bands: first.bands,
        cuts: first.cuts,
        eval: first.eval,
      });
    } catch {
      // Fallback remains visible in light DOM
    }
  }

  _measureRects() {
    if (!this._els?.stage) return;
    const sr = this._els.stage.getBoundingClientRect();
    if (sr.width > 0 && sr.height > 0) {
      this._stageRect = { left: sr.left, top: sr.top, width: sr.width, height: sr.height };
    }
    const fr = this._els.frame.getBoundingClientRect();
    const scale = this._camera.getState().scale || 1;
    const contentW = fr.width > 0 ? fr.width / scale : 0;
    const contentH = fr.height > 0 ? fr.height / scale : 0;
    if (fr.width > 0 && fr.height > 0) {
      this._frameRect = { left: fr.left, top: fr.top, width: fr.width, height: fr.height };
    }
    const nw = this._naturalDims.width || this._item?.dimensions?.after?.width || this._item?.dimensions?.before?.width || 0;
    const nh = this._naturalDims.height || this._item?.dimensions?.after?.height || this._item?.dimensions?.before?.height || 0;
    this._camera.setMetrics({
      viewportWidth: this._stageRect.width,
      viewportHeight: this._stageRect.height,
      contentWidth: contentW,
      contentHeight: contentH,
      naturalWidth: nw,
      naturalHeight: nh,
    });
  }

  _touchIdle() {
    if (!this._els?.root) return;
    this._els.root.dataset.idle = "false";
    clearTimeout(this._idleTimer);
    const chrome = this.getAttribute("chrome") || "studio";
    if (chrome === "minimal" || (typeof document !== "undefined" && Boolean(document.fullscreenElement))) {
      this._idleTimer = setTimeout(() => {
        if (this._els?.root) this._els.root.dataset.idle = "true";
      }, IDLE_HIDE_MS);
    }
  }

  _markGesturing() {
    if (!this._els?.viewport) return;
    this._els.viewport.classList.add("is-gesturing");
    clearTimeout(this._gestureClearTimer);
    this._gestureClearTimer = setTimeout(() => {
      this._els?.viewport?.classList.remove("is-gesturing");
    }, 160);
  }

  _schedulePaint() {
    if (this._rafId) return;
    if (typeof requestAnimationFrame === "undefined") {
      this._flushPaint();
      return;
    }
    this._rafId = requestAnimationFrame(() => {
      this._rafId = 0;
      this._flushPaint();
    });
  }

  _flushPaint() {
    if (!this._els?.root) return;
    const cam = this._camera.getState();
    const { root, cutGrip } = this._els;
    const s = root.style;
    s.setProperty("--eb-tx", `${cam.tx.toFixed(2)}px`);
    s.setProperty("--eb-ty", `${cam.ty.toFixed(2)}px`);
    s.setProperty("--eb-scale", `${cam.scale.toFixed(4)}`);
    s.setProperty("--eb-cut", `${this._state.cut.toFixed(2)}%`);
    s.setProperty("--eb-mix", `${(this._state.overlayOpacity / 100).toFixed(3)}`);
    s.setProperty("--eb-gain", `${this._state.overlayGain.toFixed(2)}`);

    root.dataset.zoomed = cam.scale > 1.01 ? "true" : "false";
    this._state.zoom = Number(cam.scale.toFixed(2));

    const cutPct = Math.round(this._state.cut);
    cutGrip.setAttribute("aria-valuenow", String(cutPct));
    cutGrip.setAttribute("aria-valuetext", this._t("beforeOnTheLeft", { cutPct }));

    if (this._loupeHeld) {
      this._paintLoupe();
    }
  }

  /* ── Public Imperative API ── */

  _applyStatePatch(partial = {}, reason = "state") {
    const prevLens = this._state.lens;
    const prevOverlayMode = this._state.overlayMode;
    const prevAutoPanicMs = this._state.autoPanicMs;
    Object.assign(this._state, partial);
    if (partial.columns === true) this._state.bands = false;
    else if (partial.bands === true) this._state.columns = false;
    if (partial.cut !== undefined) this._state.cut = clamp(partial.cut, 0, 100);
    if (partial.overlayMode && partial.overlayMode !== prevOverlayMode && partial.overlayOpacity === undefined) {
      const modeDefault = this._overlayOpacityByMode?.[partial.overlayMode];
      if (modeDefault !== undefined) this._state.overlayOpacity = modeDefault;
    }
    if (partial.overlayOpacity !== undefined) {
      this._state.overlayOpacity = clamp(partial.overlayOpacity, 0, 100);
      if (reason !== "host-sync" && (this._state.overlayMode === "onion" || this._state.overlayMode === "heatmap")) {
        this._overlayOpacityByMode[this._state.overlayMode] = this._state.overlayOpacity;
      }
    }
    if (partial.overlayGain !== undefined) this._state.overlayGain = clamp(partial.overlayGain, 1, 8);
    if (partial.autoPanicMs !== undefined) {
      const nextMs = clamp(partial.autoPanicMs, AUTO_PANIC_MIN_MS, AUTO_PANIC_MAX_MS);
      this._state.autoPanicMs = nextMs;
      if (this._state.autoPanicActive && nextMs !== prevAutoPanicMs) {
        this.stopAutoPanic({ silent: true });
        this.startAutoPanic({ explicit: true, silent: true });
      }
    }
    if (partial.lens && partial.lens !== prevLens && partial.lens !== "panic") {
      this.stopAutoPanic({ silent: true });
    }
  }

  setItem(item, { resetCamera = true, state = null } = {}) {
    const prevId = this._item?.id;
    const itemChanged = prevId !== item?.id;
    this._item = item || null;
    if (state && typeof state === "object") {
      this._applyStatePatch(state, "host-sync");
    }
    if (itemChanged) {
      this._preloadGen += 1;
      this._preloadQueue = [];
      this._cancelPreloadWait?.();
      this._naturalDims = {
        width: item?.dimensions?.after?.w || item?.dimensions?.after?.width || item?.dimensions?.before?.w || item?.dimensions?.before?.width || 0,
        height: item?.dimensions?.after?.h || item?.dimensions?.after?.height || item?.dimensions?.before?.h || item?.dimensions?.before?.height || 0,
      };
      this._lastBandKey = "";
      this.stopAutoPanic();
      this._state.show = state?.show ?? "after";
      this._state.evalHighlightBbox = null;
      this._state.anchorId = state?.anchorId || item?.anchorId || (item?.beforeUrl ? "before" : item?.previousRoundUrl ? "__prev_round__" : "before");
      this._state.candidateId = state?.candidateId ?? item?.selectedVariant ?? item?.variants?.[0]?.id ?? null;
      if (resetCamera) {
        this._camera.fit();
        this._state.zoom = 1;
      }
      // Auto-enable bands when shift >= 8px with high confidence (only when Columns are not active)
      const manifest = this._activeBands();
      this._state.bands = state?.bands !== undefined
        ? Boolean(state.bands && !this._state.columns)
        : Boolean(!this._state.columns && manifest && Math.abs(manifest.netDeltaHeight || 0) >= 8 && (manifest.matchedRatio ?? 1) >= 0.5);
    } else if (item && !state) {
      if (item.anchorId) this._state.anchorId = item.anchorId;
      if (item.selectedVariant && !this._state.candidateId) this._state.candidateId = item.selectedVariant;
    }

    this._syncDomState();
    this._measureRects();
    this._schedulePaint();
  }

  setState(partial = {}, reason = "state") {
    this._applyStatePatch(partial, reason);
    this._syncDomState();
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason });
  }

  setLens(lens) {
    if (!["panic", "slider", "overlay", "mosaic"].includes(lens)) return;
    if (lens !== "panic") this.stopAutoPanic({ silent: true });
    this.setState({ lens }, "lens");
    this._announce(this._t("lens", { lens: this._lensName(lens) }));
  }

  /**
   * Paint what the stage shows right now (flip side, slider cut, overlay blend, mosaic panes) into a
   * 2D context, for hosts that record or snapshot the review. Returns the media rect { x, y, w, h }
   * inside the canvas, or null while no image has loaded.
   */
  renderToCanvas(c2d, width, height) {
    const { lens, show, cut, overlayMode, overlayOpacity } = this._state;
    const ref = this._els?.imgRef;
    const cand = this._els?.imgCand;
    const refOk = isImageReady(ref);
    const candOk = isImageReady(cand);
    if (lens === "mosaic") {
      const panes = [...(this._els?.mosaic?.querySelectorAll(".eb-mosaic-pane img") || [])].filter(isImageReady);
      if (panes.length >= 2) {
        const gap = 8;
        const colW = (width - gap * (panes.length - 1)) / panes.length;
        panes.forEach((img, idx) => {
          c2d.save();
          c2d.translate(idx * (colW + gap), 0);
          drawImageContained(c2d, img, colW, height);
          c2d.restore();
        });
        return { x: 0, y: 0, w: width, h: height };
      }
    }
    if (lens === "slider" && refOk && candOk) {
      const box = drawImageContained(c2d, cand, width, height);
      const cutX = box.x + (box.w * clamp(cut, 0, 100)) / 100;
      c2d.save();
      c2d.beginPath();
      c2d.rect(box.x, box.y, cutX - box.x, box.h);
      c2d.clip();
      drawImageContained(c2d, ref, width, height);
      c2d.restore();
      c2d.save();
      c2d.strokeStyle = "rgba(255,255,255,0.85)";
      c2d.lineWidth = 2;
      c2d.beginPath();
      c2d.moveTo(cutX, box.y);
      c2d.lineTo(cutX, box.y + box.h);
      c2d.stroke();
      c2d.restore();
      return box;
    }
    if (lens === "overlay" && refOk && candOk) {
      const box = drawImageContained(c2d, ref, width, height);
      c2d.save();
      if (overlayMode === "difference") c2d.globalCompositeOperation = "difference";
      else c2d.globalAlpha = clamp(Number(overlayOpacity ?? 50) / 100, 0, 1);
      drawImageContained(c2d, cand, width, height);
      c2d.restore();
      return box;
    }
    const showingBefore = lens === "panic" && show === "before";
    const target = showingBefore ? (refOk ? ref : cand) : (candOk ? cand : ref);
    return isImageReady(target) ? drawImageContained(c2d, target, width, height) : null;
  }

  /** Viewport rect of the visible media (single frame or mosaic), or null before layout. */
  getMediaRect() {
    for (const el of [this._els?.frame, this._els?.mosaic]) {
      const r = el?.getBoundingClientRect();
      if (r && r.width >= 24 && r.height >= 24) return r;
    }
    return null;
  }

  getState() {
    const cam = this._camera.getState();
    const pair = this._resolveMediaPair();
    return {
      ...this._state,
      zoom: Number(cam.scale.toFixed(2)),
      tx: cam.tx,
      ty: cam.ty,
      hasPair: pair.hasPair,
      refLabel: pair.refLabel,
      candLabel: pair.candLabel,
      columnLayout: this._columnLayout,
      hasBandsData: Boolean(this._activeBands()?.bands?.length),
      hasDiffMask: Boolean(pair.diffUrl),
    };
  }

  flip() {
    if (!this._resolveMediaPair().hasPair) return;
    if (this._state.lens !== "panic") {
      this.setLens("panic");
      return;
    }
    this._state.show = this._state.show === "after" ? "before" : "after";
    this._syncDomState();
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "flip" });
    if (!this._state.autoPanicActive) {
      const pair = this._resolveMediaPair();
      this._announce(this._state.show === "before" ? pair.refLabel : pair.candLabel);
    }
  }

  stepVersion(delta = 1) {
    const item = this._item;
    if (!item) return;
    const variants = item.variants || [];
    if (variants.length <= 1) {
      if (this._state.candidateId === "before") {
        this.setState({ candidateId: variants[0]?.id || null, show: "after" }, "step-version");
        this._announce(this._resolveMediaPair().candLabel);
        return;
      }
      this.flip();
      return;
    }
    const slots = item.beforeUrl ? ["before", ...variants.map((v) => v.id)] : variants.map((v) => v.id);
    const anchorId = this._state.anchorId || "before";
    const curSlot =
      this._state.lens === "panic" && this._state.show === "before" && anchorId === "before"
        ? "before"
        : this._state.candidateId || item.selectedVariant || variants[0]?.id;
    const curIdx = slots.indexOf(curSlot);
    const dir = delta >= 0 ? 1 : -1;
    const nextId = slots[((curIdx >= 0 ? curIdx : 0) + dir + slots.length) % slots.length];
    if (nextId === "before" && anchorId === "before") {
      this.setState({ lens: "panic", show: "before" }, "step-version");
      this._announce(this._t("before"));
    } else {
      this.setState({ candidateId: nextId, show: "after" }, "step-version");
      const nextVar = variants.find((v) => v.id === nextId);
      const nextDisp = typeof nextVar?.displayLabel === "string" && nextVar.displayLabel.trim() ? nextVar.displayLabel.trim() : "";
      this._announce(nextId === "before" ? this._t("before") : (nextDisp || this._t("variant", { nextId })));
    }
  }

  startPeek() {
    if (!this._resolveMediaPair().hasPair || this._state.peeking) return;
    this._state.peeking = true;
    this._syncDomState();
    this._emit("eyeball-change", { state: this.getState(), reason: "peek-start" });
  }

  endPeek() {
    this._clearPeek();
    if (!this._state.peeking) return;
    this._state.peeking = false;
    this._syncDomState();
    this._emit("eyeball-change", { state: this.getState(), reason: "peek-end" });
  }

  _clearPeek() {
    clearTimeout(this._peekTimer);
    this._peekTimer = null;
  }

  startAutoPanic({ explicit = true, silent = false } = {}) {
    if (!this._resolveMediaPair().hasPair) return false;
    const policy = getAutoPanicPolicy({
      requestedMs: this._state.autoPanicMs,
      reducedMotion: isReducedMotion(),
      explicit,
    });
    if (!policy.allowed) return false;

    this.stopAutoPanic({ silent: true });
    if (this._state.lens !== "panic") {
      this._state.lens = "panic";
    }
    this._state.autoPanicActive = true;
    this._state.autoPanicMs = policy.intervalMs;
    this._autoPanicCycles = 0;

    this._autoPanicTimer = setInterval(() => {
      this._autoPanicCycles += 1;
      this._state.show = this._state.show === "after" ? "before" : "after";
      this._syncDomState();
      this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-tick" });
      if (this._autoPanicCycles >= policy.maxCycles) {
        this.stopAutoPanic();
      }
    }, policy.intervalMs);

    this._autoPanicDeadlineTimer = setTimeout(() => {
      this.stopAutoPanic();
    }, policy.maxDurationMs);

    this._syncDomState();
    if (!silent) {
      this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-start" });
    }
    return true;
  }

  stopAutoPanic({ silent = false } = {}) {
    if (!this._autoPanicTimer && !this._state.autoPanicActive) return;
    clearInterval(this._autoPanicTimer);
    clearTimeout(this._autoPanicDeadlineTimer);
    this._autoPanicTimer = null;
    this._autoPanicDeadlineTimer = null;
    this._state.autoPanicActive = false;
    this._syncDomState();
    if (!silent) {
      this._emit("eyeball-change", { state: this.getState(), reason: "auto-panic-stop" });
      this._announce(this._t("autoFlipStopped"));
    }
  }

  cycleOverlay() {
    if (this._state.lens !== "overlay") {
      this.setLens("overlay");
      return;
    }
    const hasDiffMask = Boolean(this._resolveMediaPair().diffUrl);
    const order = hasDiffMask ? ["onion", "difference", "heatmap"] : ["onion", "difference"];
    const next = order[(order.indexOf(this._state.overlayMode) + 1) % order.length];
    const nextOpacity = this._overlayOpacityByMode?.[next];
    this.setState(
      nextOpacity !== undefined ? { overlayMode: next, overlayOpacity: nextOpacity } : { overlayMode: next },
      "overlay-mode"
    );
    this._announce(this._t("overlay", { next: this._t(next) }));
  }

  cycleMosaic() {
    if (this._state.lens !== "mosaic") {
      this.setState({ lens: "mosaic", mosaicMode: "pair" }, "mosaic");
      return;
    }
    const hasMulti = (this._item?.variants?.length || 0) > 1;
    if (this._state.mosaicMode === "pair" && hasMulti) {
      this.setState({ mosaicMode: "grid" }, "mosaic");
    } else {
      this.setLens("panic");
    }
  }

  toggleColumns() {
    const next = !this._state.columns;
    this.setState({ columns: next, ...(next ? { bands: false } : {}) }, "columns");
    this._announce(this._state.columns ? this._t("columnsOn") : this._t("columnsOff"));
  }

  toggleBands() {
    if (!this._activeBands()?.bands?.length) {
      this._emit("eyeball-change", { state: this.getState(), reason: "bands-unavailable" });
      return false;
    }
    const next = !this._state.bands;
    this.setState({ bands: next, ...(next ? { columns: false } : {}) }, "bands");
    this._announce(this._state.bands ? this._t("bandAlignmentOn") : this._t("bandAlignmentOff"));
    return true;
  }

  toggleZoom() {
    this._measureRects();
    this._camera.toggleFit100(this._pointerPos.x || this._stageRect.width / 2, this._pointerPos.y || this._stageRect.height / 2);
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "zoom" });
  }

  stepZoom(direction) {
    this._measureRects();
    this._camera.step(direction, this._pointerPos.x || this._stageRect.width / 2, this._pointerPos.y || this._stageRect.height / 2);
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "zoom" });
  }

  panBy(dx, dy) {
    this._camera.pan(dx, dy);
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "pan" });
  }

  resetZoom() {
    this._camera.fit();
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "zoom-reset" });
  }

  zoomToBox(bbox) {
    if (!bbox) return;
    this._measureRects();
    const nw = this._naturalDims.width || this._item?.dimensions?.after?.width || 1;
    const nh = this._naturalDims.height || this._item?.dimensions?.after?.height || 1;
    const isNorm = bbox.x <= 1 && bbox.y <= 1 && bbox.width <= 1 && bbox.height <= 1;
    const nx = isNorm ? bbox.x + bbox.width / 2 : (bbox.x + bbox.width / 2) / nw;
    const ny = isNorm ? bbox.y + bbox.height / 2 : (bbox.y + bbox.height / 2) / nh;
    const cw = this._camera.getState().contentWidth || this._stageRect.width;
    const ch = this._camera.getState().contentHeight || this._stageRect.height;
    const targetScale = clamp(Math.min(0.6 / Math.max(0.08, isNorm ? bbox.width : bbox.width / nw), 4), 2, 4);
    this._camera.fit();
    const anchorX = this._stageRect.width / 2 + (nx - 0.5) * cw;
    const anchorY = this._stageRect.height / 2 + (ny - 0.5) * ch;
    this._camera.zoomTo(targetScale, anchorX, anchorY);
    // Center the zoomed box in viewport
    const cam = this._camera.getState();
    this._camera.pan(this._stageRect.width / 2 - anchorX, this._stageRect.height / 2 - anchorY);
    this._state.evalHighlightBbox = bbox;
    this._syncDomState();
    this._schedulePaint();
    this._emit("eyeball-change", { state: this.getState(), reason: "zoom-box" });
  }

  setEvalHighlight(bbox) {
    this._state.evalHighlightBbox = bbox || null;
    this._syncDomState();
  }

  adjustParam(delta, multiplier = 1) {
    const dir = delta >= 0 ? 1 : -1;
    const mult = Math.max(1, multiplier);
    if (this._state.lens === "panic" && this._state.autoPanicActive) {
      this.setState({ autoPanicMs: clamp(this._state.autoPanicMs + dir * 50 * mult, AUTO_PANIC_MIN_MS, AUTO_PANIC_MAX_MS) }, "param");
    } else if (this._state.lens === "slider") {
      this.setState({ cut: clamp(this._state.cut + dir * 2 * mult, 0, 100) }, "param");
    } else if (this._state.lens === "overlay") {
      if (this._state.overlayMode === "difference") {
        this.setState({ overlayGain: clamp(this._state.overlayGain + dir * 0.5 * mult, 1, 8) }, "param");
      } else {
        this.setState({ overlayOpacity: clamp(this._state.overlayOpacity + dir * 5 * mult, 0, 100) }, "param");
      }
    }
  }

  preloadUrls(urls = [], { immediate = false } = {}) {
    if (typeof Image === "undefined" || !Array.isArray(urls) || !urls.length) return;
    const activeSrc = this._els?.imgCand?.getAttribute("src") || "";
    const fresh = [];
    for (const url of urls) {
      if (!url || url === activeSrc) continue;
      if (this._preloadCache.has(url)) {
        // Touch LRU entry so recently relevant neighbors stay decoded
        const existing = this._preloadCache.get(url);
        this._preloadCache.delete(url);
        this._preloadCache.set(url, existing);
        continue;
      }
      if (!fresh.includes(url)) fresh.push(url);
    }
    if (!fresh.length) return;
    if (immediate) {
      this._preloadQueue = [...fresh, ...this._preloadQueue.filter((u) => !fresh.includes(u))];
      this._cancelPreloadWait?.();
    } else {
      this._preloadQueue = fresh;
    }
    this._drainPreloadQueue(immediate);
  }

  _waitForActiveImage(gen) {
    const imgCand = this._els?.imgCand;
    if (!imgCand || !imgCand.getAttribute("src") || (imgCand.complete && imgCand.naturalWidth > 0)) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._cancelPreloadWait === done) this._cancelPreloadWait = null;
        imgCand.removeEventListener("load", done);
        imgCand.removeEventListener("error", done);
        resolve();
      };
      this._cancelPreloadWait = done;
      const timer = setTimeout(done, 2500);
      imgCand.addEventListener("load", done, { once: true });
      imgCand.addEventListener("error", done, { once: true });
      if (gen !== this._preloadGen) done();
    });
  }

  async _drainPreloadQueue(immediate = false) {
    if (this._preloadRunning) return;
    this._preloadRunning = true;
    const gen = this._preloadGen;
    try {
      if (!immediate) {
        await this._waitForActiveImage(gen);
      }
      while (this._preloadQueue.length > 0 && gen === this._preloadGen) {
        const url = this._preloadQueue.shift();
        if (!url || this._preloadCache.has(url)) continue;
        const img = new Image();
        img.decoding = "async";
        try { img.fetchPriority = "low"; } catch {}
        img.src = url;
        const promise = typeof img.decode === "function"
          ? img.decode().catch(() => {})
          : new Promise((r) => {
              if (img.complete) r();
              else {
                img.addEventListener("load", r, { once: true });
                img.addEventListener("error", r, { once: true });
              }
            });
        this._preloadCache.set(url, { img, promise });
        if (this._preloadCache.size > PRELOAD_CACHE_MAX) {
          const oldestKey = this._preloadCache.keys().next().value;
          this._preloadCache.delete(oldestKey);
        }
        await promise;
      }
    } finally {
      this._preloadRunning = false;
      if (this._preloadQueue.length > 0) {
        this._drainPreloadQueue(false);
      }
    }
  }

  focusStage() {
    this._els?.stage?.focus?.({ preventScroll: true });
  }

  _announce(text) {
    if (!this._els?.live || !text) return;
    clearTimeout(this._announceTimer);
    this._announceTimer = setTimeout(() => {
      if (this._els?.live) this._els.live.textContent = text;
    }, 400);
  }

  _emit(name, detail) {
    if (typeof CustomEvent === "undefined" || typeof this.dispatchEvent !== "function") return;
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }
}

export function defineEyeballInspector(tagName = "eyeball-inspector") {
  if (typeof customElements !== "undefined" && !customElements.get(tagName)) {
    customElements.define(tagName, EyeballInspector);
  }
  return EyeballInspector;
}
