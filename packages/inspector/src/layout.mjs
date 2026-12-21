import { clamp } from "./camera.mjs";
import { computeColumnLayout, MAX_COLUMNS } from "./column-spread.mjs";
import { INSPECTOR_STYLES } from "./styles.mjs";
import { labels } from "./labels.mjs";

function mosaicColsForCount(count) {
  if (count <= 2) return 2;
  if (count === 3) return 3;
  if (count === 4) return 2;
  return 3; // 5-6 -> 3x2, 7-9 -> 3x3
}

const DIFF_LAYER_HTML = `<div class="eb-layer-diff" aria-hidden="true"><img alt="" draggable="false" hidden><canvas hidden></canvas></div>`;

export const withLayout = Base => class InspectorLayout extends Base {
  _t(key, params = {}) {
    const lang = this.lang || globalThis.document?.documentElement?.lang || "en";
    const text = labels[key]?.[lang === "pt-BR" ? 1 : 0] ?? key;
    return text.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? "");
  }

  _lensName(lens) {
    const keys = { panic: "flip", slider: "curtain", overlay: "overlayLabel", mosaic: "mosaic" };
    return this._t(keys[lens] || lens);
  }

  _localizeShell() {
    const { root, stage, shellBar, cutGrip, cols, mosaic, live } = this._els;
    clearTimeout(this._announceTimer);
    live.textContent = "";
    stage.setAttribute("aria-roledescription", this._t("visualRole"));
    shellBar.setAttribute("aria-label", this._t("comparisonLens"));
    cols.setAttribute("aria-label", this._t("longPageColumns"));
    mosaic.setAttribute("aria-label", this._t("variantMosaic"));
    cutGrip.setAttribute("aria-label", this._t("cutPosition"));
    cutGrip.setAttribute("aria-valuetext", this._t("beforeOnTheLeft", { cutPct: Math.round(this._state.cut) }));
    root.querySelector(".eb-empty strong").textContent = this._t("itemWithoutAnImage");
    for (const btn of shellBar.querySelectorAll("[data-shell-lens]")) {
      btn.textContent = this._lensName(btn.dataset.shellLens);
    }
  }

  _buildShadowDom() {
    const style = document.createElement("style");
    style.textContent = `${INSPECTOR_STYLES}
:host([data-recording="true"]) .eb-root[data-lens="panic"] .eb-stage {
  cursor: default;
}
`;

    const root = document.createElement("div");
    root.className = "eb-root";
    root.dataset.lens = this._state.lens;
    root.dataset.show = this._state.show;
    root.dataset.overlay = this._state.overlayMode;
    root.dataset.mosaic = this._state.mosaicMode;
    root.dataset.columns = "off";
    root.dataset.bands = "off";

    root.innerHTML = `
      <div class="eb-stage" role="group" tabindex="0" aria-label="${this._t("visualComparisonStage")}">
        <div class="eb-viewport">
          <div class="eb-frame">
            <div class="eb-pair-stack">
              <img class="eb-img eb-layer-cand" decoding="async" fetchpriority="high" draggable="false" alt="${this._t("after")}">
              <img class="eb-img eb-layer-ref" decoding="async" draggable="false" alt="${this._t("beforeLabel")}">
            </div>
            <div class="eb-band-stage" aria-hidden="true"></div>
            ${DIFF_LAYER_HTML}
            <div class="eb-band-slack-layer" aria-hidden="true"></div>
            <div class="eb-band-gutter"></div>
            <div class="eb-cut-rail">
              <div class="eb-cut-mover">
                <div class="eb-cut-line">
                  <button type="button" class="eb-cut-grip" role="slider" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50"></button>
                </div>
              </div>
            </div>
            <div class="eb-eval-box" hidden></div>
            <div class="eb-pins-layer"></div>
          </div>
          <div class="eb-cols"></div>
        </div>
        <div class="eb-mosaic"></div>
        <div class="eb-loupe" hidden aria-hidden="true">
          <img class="eb-loupe-img" alt="">
          <span class="eb-loupe-tag">3×</span>
        </div>
        <div class="eb-empty"><strong></strong></div>
      </div>
      <div class="eb-shell-bar" role="radiogroup">
        <button type="button" class="eb-shell-btn" role="radio" data-shell-lens="panic" aria-checked="true"></button>
        <button type="button" class="eb-shell-btn" role="radio" data-shell-lens="slider" aria-checked="false"></button>
        <button type="button" class="eb-shell-btn" role="radio" data-shell-lens="overlay" aria-checked="false"></button>
        <button type="button" class="eb-shell-btn" role="radio" data-shell-lens="mosaic" aria-checked="false"></button>
        <span class="eb-shell-cap"></span>
      </div>
      <div class="eb-sr-only" aria-live="polite" aria-atomic="true"></div>
    `;

    this.shadowRoot.replaceChildren(style, root);

    this._els = {
      root,
      stage: root.querySelector(".eb-stage"),
      viewport: root.querySelector(".eb-viewport"),
      frame: root.querySelector(".eb-frame"),
      imgCand: root.querySelector(".eb-layer-cand"),
      imgRef: root.querySelector(".eb-layer-ref"),
      bandStage: root.querySelector(".eb-band-stage"),
      bandSlack: root.querySelector(".eb-band-slack-layer"),
      bandGutter: root.querySelector(".eb-band-gutter"),
      cutGrip: root.querySelector(".eb-cut-grip"),
      evalBox: root.querySelector(".eb-eval-box"),
      pinsLayer: root.querySelector(".eb-pins-layer"),
      cols: root.querySelector(".eb-cols"),
      mosaic: root.querySelector(".eb-mosaic"),
      loupe: root.querySelector(".eb-loupe"),
      loupeImg: root.querySelector(".eb-loupe-img"),
      loupeTag: root.querySelector(".eb-loupe-tag"),
      shellBar: root.querySelector(".eb-shell-bar"),
      shellCap: root.querySelector(".eb-shell-cap"),
      live: root.querySelector(".eb-sr-only"),
    };

    // Pre-mount persistent column slots (0..MAX_COLUMNS-1) so images are never recreated on flip/lens
    this._colSlots = [];
    for (let i = 0; i < MAX_COLUMNS; i++) {
      const col = document.createElement("div");
      col.className = "eb-col";
      col.dataset.colIndex = String(i);
      col.hidden = true;
      col.innerHTML = `
        <div class="eb-col-track">
          <img class="eb-img eb-layer-cand" decoding="async" draggable="false" alt="">
          <img class="eb-img eb-layer-ref" decoding="async" draggable="false" alt="">
          ${DIFF_LAYER_HTML}
        </div>
        <div class="eb-cut-rail">
          <div class="eb-cut-mover">
            <div class="eb-cut-line">
              <button type="button" class="eb-cut-grip" tabindex="-1" aria-hidden="true"></button>
            </div>
          </div>
        </div>
      `;
      this._els.cols.appendChild(col);
      this._colSlots.push({
        col,
        track: col.querySelector(".eb-col-track"),
        imgCand: col.querySelector(".eb-layer-cand"),
        imgRef: col.querySelector(".eb-layer-ref"),
      });
    }

    // One diff layer for the frame (index 0) and one per column, each with a mask image and a canvas
    this._diffLayers = [...root.querySelectorAll(".eb-layer-diff")].map((layer) => ({
      img: layer.querySelector("img"),
      canvas: layer.querySelector("canvas"),
    }));
    for (const { img } of this._diffLayers) {
      img.addEventListener("load", () => this._fitDiffImage(img));
      img.addEventListener("error", () => {
        this._brokenDiffUrl = img.getAttribute("src");
        this._syncDiffLayer();
      });
    }

    this._mosaicSlots = [];
    this._localizeShell();
    this._bindEvents();
  }

  _resolveMediaPair() {
    const item = this._item;
    if (!item) return { refUrl: "", candUrl: "", diffUrl: "", refLabel: this._t("before"), candLabel: this._t("afterBadge"), hasPair: false };
    const variants = item.variants || [];

    const findSource = (id) => {
      if (!id || id === "before") {
        return { url: item.beforeUrl || "", diffUrl: item.diffUrl || "", label: this._t("before"), id: "before", displayLabel: "" };
      }
      if (id === "__prev_round__" && item.previousRoundUrl) {
        const lbl = String(item.previousRoundLabel || "r1").toUpperCase();
        return { url: item.previousRoundUrl, diffUrl: "", label: lbl, id: "__prev_round__", displayLabel: "" };
      }
      const v = variants.find((x) => x.id === id);
      if (v) {
        const displayLabel = typeof v.displayLabel === "string" && v.displayLabel.trim() ? v.displayLabel.trim() : "";
        return {
          url: v.url || item.afterUrl || "",
          diffUrl: v.diffUrl || item.diffUrl || "",
          label: variants.length > 1 ? (displayLabel || this._t("afterVariant", { value: v.id })) : this._t("afterBadge"),
          id: v.id,
          displayLabel,
        };
      }
      return { url: item.afterUrl || "", diffUrl: item.diffUrl || "", label: this._t("afterBadge"), id: variants[0]?.id || "after", displayLabel: "" };
    };

    const defaultAnchor = item.beforeUrl ? "before" : item.previousRoundUrl ? "__prev_round__" : "before";
    const anchor = findSource(this._state.anchorId || defaultAnchor);
    const candId = this._state.candidateId || item.selectedVariant || variants[0]?.id || "after";
    const cand = candId === "before"
      ? { url: item.beforeUrl || "", diffUrl: item.diffUrl || "", label: this._t("before"), id: "before", displayLabel: "" }
      : candId === "__prev_round__" && item.previousRoundUrl
        ? { url: item.previousRoundUrl, diffUrl: "", label: String(item.previousRoundLabel || "r1").toUpperCase(), id: "__prev_round__", displayLabel: "" }
        : findSource(candId);

    const effectiveCandUrl = cand.url || anchor.url;
    const effectiveRefUrl = anchor.url || cand.url;
    const hasPair = Boolean(anchor.url && cand.url && (anchor.id !== cand.id || anchor.url !== cand.url));
    const refLabel = anchor.id === "before"
      ? this._t("before")
      : anchor.id === "__prev_round__"
        ? String(item.previousRoundLabel || "r1").toUpperCase()
        : this._t("anchor", { value: anchor.displayLabel || anchor.id });
    const candLabel = cand.label;

    return {
      refUrl: effectiveRefUrl,
      candUrl: effectiveCandUrl,
      diffUrl: anchor.id === "before" ? (cand.diffUrl || item.diffUrl || "") : "",
      refLabel,
      candLabel,
      hasPair,
    };
  }

  _syncDomState() {
    if (!this._els?.root) return;
    const { root, stage, imgCand, imgRef, evalBox, shellCap, shellBar } = this._els;
    const pair = this._resolveMediaPair();
    const effectiveLens = pair.hasPair || this._state.lens === "mosaic" ? this._state.lens : "panic";

    root.dataset.lens = effectiveLens;
    root.dataset.show = this._state.show;
    root.dataset.overlay = this._state.overlayMode;
    root.dataset.mosaic = this._state.mosaicMode;
    root.dataset.columns = this._state.columns && effectiveLens !== "mosaic" ? "on" : "off";
    root.dataset.bands = this._state.bands && Boolean(this._activeBands()) ? "on" : "off";
    root.dataset.pinMode = this._state.pinMode ? "true" : "false";
    root.dataset.autoPanicFlash = String(this._state.autoPanicDiffFlash);
    root.dataset.peeking = this._state.peeking ? "true" : "false";
    root.dataset.empty = pair.candUrl || pair.refUrl ? "false" : "true";

    // Persistent <img> src updates (only assign when URL actually changes to prevent re-decode flash)
    if (pair.candUrl) {
      if (imgCand.getAttribute("src") !== pair.candUrl) imgCand.setAttribute("src", pair.candUrl);
    } else if (imgCand.hasAttribute("src")) {
      imgCand.removeAttribute("src");
    }
    if (pair.hasPair && pair.refUrl) {
      if (imgRef.getAttribute("src") !== pair.refUrl) imgRef.setAttribute("src", pair.refUrl);
    } else if (imgRef.hasAttribute("src")) {
      imgRef.removeAttribute("src");
    }

    const title = this._item?.title || "";
    imgRef.alt = title ? `${pair.refLabel}: ${title}` : pair.refLabel;
    imgCand.alt = title ? this._t("afterTitle", { title }) : this._t("after");

    // Accessible stage label
    const sideText = this._state.show === "before" ? pair.refLabel : pair.candLabel;
    stage.setAttribute(
      "aria-label",
      this._t("lensShowingAnchor", { first: title || this._item?.id || this._t("comparison"), effectiveLens: this._lensName(effectiveLens), sideText, fourth: pair.refLabel })
    );

    // Sync built-in shell buttons
    shellBar.querySelectorAll("[data-shell-lens]").forEach((btn) => {
      btn.setAttribute("aria-checked", String(btn.dataset.shellLens === effectiveLens));
    });
    if (shellCap) {
      shellCap.textContent = title || this._item?.id || "";
    }

    // Eval single highlight box
    const bbox = this._state.evalHighlightBbox;
    if (bbox && bbox.width > 0 && bbox.height > 0) {
      const nw = this._naturalDims.width || this._item?.dimensions?.after?.w || this._item?.dimensions?.after?.width || 1;
      const nh = this._naturalDims.height || this._item?.dimensions?.after?.h || this._item?.dimensions?.after?.height || 1;
      const isNorm = bbox.x <= 1 && bbox.y <= 1 && bbox.width <= 1 && bbox.height <= 1;
      const leftPct = isNorm ? bbox.x * 100 : (bbox.x / nw) * 100;
      const topPct = isNorm ? bbox.y * 100 : (bbox.y / nh) * 100;
      const wPct = isNorm ? bbox.width * 100 : (bbox.width / nw) * 100;
      const hPct = isNorm ? bbox.height * 100 : (bbox.height / nh) * 100;
      evalBox.hidden = false;
      evalBox.style.left = `${clamp(leftPct, 0, 100)}%`;
      evalBox.style.top = `${clamp(topPct, 0, 100)}%`;
      evalBox.style.width = `${clamp(wPct, 0, 100)}%`;
      evalBox.style.height = `${clamp(hPct, 0, 100)}%`;
    } else {
      evalBox.hidden = true;
    }

    this._syncColumnLayout();
    this._syncBandMarkers();
    this._syncDiffLayer();
    this._syncPins();
    this._syncMosaic();
  }

  /** Precomputed masks share the captures' pixel grid, so size them against the image they cover. */
  _fitDiffImage(img) {
    const { imgCand } = this._els;
    if (!img.naturalWidth || !imgCand.naturalWidth) return;
    img.style.width = `${(img.naturalWidth / imgCand.naturalWidth) * 100}%`;
    img.style.height = `${(img.naturalHeight / imgCand.naturalHeight) * 100}%`;
  }

  /**
   * Fill the pink diff layers when they are on screen, or ahead of time with `prepare`.
   * Returns whether there is a diff to show.
   */
  _syncDiffLayer({ prepare = false } = {}) {
    const { root, imgRef, imgCand } = this._els;
    const { lens, diffTolerance, autoPanicDiffFlash } = this._state;
    const pair = this._resolveMediaPair();
    if (!pair.hasPair || !(prepare || autoPanicDiffFlash || lens === "overlay")) return false;

    const layers = root.dataset.columns === "on" ? this._diffLayers : this._diffLayers.slice(0, 1);
    const bands = root.dataset.bandAligned === "true" ? this._activeBands() : null;
    if (pair.diffUrl && pair.diffUrl !== this._brokenDiffUrl && diffTolerance === 0 && !bands) {
      root.dataset.diffMode = "mask";
      for (const { img, canvas } of layers) {
        canvas.hidden = true;
        img.hidden = false;
        if (img.getAttribute("src") !== pair.diffUrl) img.setAttribute("src", pair.diffUrl);
        this._fitDiffImage(img);
      }
      return layers[0].img.complete && layers[0].img.naturalWidth > 0;
    }

    const diff = this._diffRenderer.render({ imgRef, imgCand, tolerance: diffTolerance, bands, bandKey: bands ? this._lastBandKey : "" });
    root.dataset.diffMode = diff ? "canvas" : "pending";
    for (const { img, canvas } of layers) {
      img.hidden = true;
      canvas.hidden = !diff;
      if (!diff || canvas.dataset.diffKey === diff.key) continue;
      canvas.dataset.diffKey = diff.key;
      canvas.width = diff.canvas.width;
      canvas.height = diff.canvas.height;
      canvas.getContext("2d").drawImage(diff.canvas, 0, 0);
    }
    if (diff) root.dataset.diffPixels = String(diff.changed);
    return Boolean(diff);
  }

  _normalizeBandManifest(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.bands) || raw.bands.length === 0) return null;
    const heightA = Math.max(1, Number(raw.heightA ?? raw.beforeHeight ?? 0) || 1);
    const heightB = Math.max(1, Number(raw.heightB ?? raw.afterHeight ?? 0) || 1);
    let virtualY = 0;
    const normalizedBands = raw.bands.map((b) => {
      const rawKind = String(b?.type ?? b?.kind ?? "changed").toLowerCase();
      const kind =
        rawKind === "matched" || rawKind === "anchored"
          ? "anchored"
          : rawKind === "inserted" || rawKind === "deleted"
            ? rawKind
            : "modified";
      const yA = Number(b?.yA ?? b?.before?.y ?? 0) || 0;
      const hA = Math.max(0, Number(b?.hA ?? b?.before?.height ?? 0) || 0);
      const yB = Number(b?.yB ?? b?.after?.y ?? 0) || 0;
      const hB = Math.max(0, Number(b?.hB ?? b?.after?.height ?? 0) || 0);
      const vh = Math.max(1, Number(b?.virtual?.height ?? Math.max(hA, hB)) || 1);
      const vy = b?.virtual?.y !== undefined ? Number(b.virtual.y) : virtualY;
      virtualY = Math.max(virtualY + vh, vy + vh);
      const deltaHeightPx = b?.deltaHeightPx !== undefined ? Number(b.deltaHeightPx) : hB - hA;
      return {
        kind,
        yA,
        hA,
        yB,
        hB,
        dy: Number(b?.dy ?? yB - yA) || 0,
        deltaHeightPx,
        virtual: { y: vy, height: vh },
      };
    });
    const virtualCanvasHeight = Math.max(1, Number(raw.virtualCanvasHeight || virtualY || Math.max(heightA, heightB)));
    const netDeltaHeight = Number(raw.netDeltaHeight ?? raw.totalDeltaY ?? (heightB - heightA)) || 0;
    const matchedRatio = Number(raw.matchedRatio ?? raw.eliminatedFalseDiffRatio ?? 0) || 0;
    return {
      heightA,
      heightB,
      virtualCanvasHeight,
      netDeltaHeight,
      matchedRatio,
      bands: normalizedBands,
    };
  }

  _rawActiveBands() {
    const item = this._item;
    if (!item) return null;
    // Band manifests are computed against "before"; never apply them when comparing two variants against each other
    if (this._state.anchorId && this._state.anchorId !== "before") return null;
    const candId = this._state.candidateId || item.selectedVariant;
    const variant = item.variants?.find((v) => v.id === candId);
    return variant?.bands || item.bands || null;
  }

  _hasBandsCapability() {
    const raw = this._rawActiveBands();
    if (!raw || typeof raw !== "object") return false;
    return (Array.isArray(raw.bands) && raw.bands.length > 0) || Boolean(raw.deferred && Number(raw.bandCount) > 0);
  }

  _activeBands() {
    return this._normalizeBandManifest(this._rawActiveBands());
  }

  _syncBandFrameSize() {
    const { frame, root } = this._els || {};
    if (!frame || !root) return;
    const manifest = this._activeBands();
    const active = root.dataset.bandAligned === "true" && manifest && !this._state.columns;
    if (!active) {
      if (frame.style.width || frame.style.height) {
        frame.style.width = "";
        frame.style.height = "";
      }
      return;
    }
    const nw =
      this._naturalDims.width ||
      this._item?.dimensions?.after?.w ||
      this._item?.dimensions?.after?.width ||
      this._item?.dimensions?.before?.w ||
      this._item?.dimensions?.before?.width ||
      1440;
    const vh = Math.max(1, manifest.virtualCanvasHeight);
    const padX = this._stageRect.width > 720 ? 112 : 40;
    const padY = this._stageRect.width > 720 ? 148 : 136;
    const availW = Math.max(120, (this._stageRect.width || 800) - padX);
    const availH = Math.max(120, (this._stageRect.height || 600) - padY);
    const scale = Math.min(availW / nw, availH / vh);
    frame.style.width = `${(nw * scale).toFixed(2)}px`;
    frame.style.height = `${(vh * scale).toFixed(2)}px`;
  }

  _syncColumnLayout() {
    if (!this._els?.cols) return;
    const nw =
      this._naturalDims.width ||
      this._item?.dimensions?.after?.w ||
      this._item?.dimensions?.after?.width ||
      this._item?.dimensions?.before?.w ||
      this._item?.dimensions?.before?.width ||
      0;
    const nh =
      this._naturalDims.height ||
      this._item?.dimensions?.after?.h ||
      this._item?.dimensions?.after?.height ||
      this._item?.dimensions?.before?.h ||
      this._item?.dimensions?.before?.height ||
      0;
    if (!nw || !nh) return;

    const padX = this._stageRect.width > 720 ? 48 : 16;
    const padY = this._stageRect.width > 720 ? 148 : 136;
    const availW = Math.max(240, this._stageRect.width - padX);
    const availH = Math.max(240, this._stageRect.height - padY);

    const layout = computeColumnLayout({
      naturalWidth: nw,
      naturalHeight: nh,
      viewportWidth: availW,
      viewportHeight: availH,
      cuts: this._item?.cuts || null,
    });
    this._columnLayout = layout;

    const pair = this._resolveMediaPair();
    const active = this._state.columns && this._state.lens !== "mosaic" && layout.columns > 1;
    this._els.root.dataset.columns = active ? "on" : "off";

    if (!active) {
      for (const slot of this._colSlots) {
        slot.col.hidden = true;
        if (slot.imgCand.hasAttribute("src")) slot.imgCand.removeAttribute("src");
        if (slot.imgRef.hasAttribute("src")) slot.imgRef.removeAttribute("src");
      }
      return;
    }

    for (let i = 0; i < this._colSlots.length; i++) {
      const slot = this._colSlots[i];
      const seg = layout.segments[i];
      if (!seg) {
        slot.col.hidden = true;
        if (slot.imgCand.hasAttribute("src")) slot.imgCand.removeAttribute("src");
        if (slot.imgRef.hasAttribute("src")) slot.imgRef.removeAttribute("src");
        continue;
      }
      slot.col.hidden = false;
      slot.col.style.width = `${layout.columnWidth.toFixed(1)}px`;
      slot.col.style.height = `${layout.displayHeight.toFixed(1)}px`;
      slot.track.style.setProperty("--eb-col-y", `${seg.gpuOffsetY.toFixed(2)}px`);

      if (pair.candUrl) {
        if (slot.imgCand.getAttribute("src") !== pair.candUrl) slot.imgCand.setAttribute("src", pair.candUrl);
      } else if (slot.imgCand.hasAttribute("src")) {
        slot.imgCand.removeAttribute("src");
      }
      if (pair.hasPair && pair.refUrl) {
        if (slot.imgRef.getAttribute("src") !== pair.refUrl) slot.imgRef.setAttribute("src", pair.refUrl);
      } else if (slot.imgRef.hasAttribute("src")) {
        slot.imgRef.removeAttribute("src");
      }
    }
  }

  _syncBandMarkers() {
    const { bandGutter, bandSlack, bandStage, root } = this._els;
    const manifest = this._activeBands();
    const pair = this._resolveMediaPair();
    const active = Boolean(this._state.bands && !this._state.columns && manifest?.bands?.length && pair.hasPair);
    root.dataset.bandAligned = active ? "true" : "false";
    this._syncBandFrameSize();

    if (!active) {
      if (this._lastBandKey !== "") {
        this._lastBandKey = "";
        bandGutter.replaceChildren();
        bandSlack.replaceChildren();
        bandStage.replaceChildren();
      }
      return;
    }

    const bandsSig = manifest.bands.map((b) => `${b.kind}:${b.yA},${b.hA},${b.yB},${b.hB},${b.virtual.y},${b.virtual.height}`).join("|");
    const bandKey = `${this._item?.id || ""}:${pair.refUrl}:${pair.candUrl}:${manifest.heightA}:${manifest.heightB}:${manifest.virtualCanvasHeight}:${bandsSig}`;
    if (this._lastBandKey === bandKey) return;
    this._lastBandKey = bandKey;

    const totalH = Math.max(1, manifest.virtualCanvasHeight);
    const significant = manifest.bands.filter((b) => b.kind !== "anchored" && (b.kind === "modified" || Math.abs(b.deltaHeightPx || 0) >= 2));
    bandGutter.dataset.dense = significant.length > 6 ? "true" : "false";

    // Render aligned visual slices: each band clipped strictly to hA/hB, slack veil ONLY on the empty side
    const sliceFrag = document.createDocumentFragment();
    for (const band of manifest.bands) {
      const topPct = (band.virtual.y / totalH) * 100;
      const hPct = (band.virtual.height / totalH) * 100;
      const slice = document.createElement("div");
      slice.className = "eb-band-slice";
      slice.dataset.bandKind = band.kind;
      slice.style.top = `${topPct.toFixed(4)}%`;
      slice.style.height = `${hPct.toFixed(4)}%`;

      if (band.hB > 0 && pair.candUrl) {
        const clipB = document.createElement("div");
        clipB.className = "eb-band-clip eb-layer-cand";
        const hBPct = Math.min(100, (band.hB / band.virtual.height) * 100);
        clipB.style.height = `${hBPct.toFixed(4)}%`;
        const imgB = document.createElement("img");
        imgB.className = "eb-band-slice-img";
        imgB.decoding = "async";
        imgB.draggable = false;
        imgB.alt = "";
        imgB.src = pair.candUrl;
        const scaleB = (manifest.heightB / band.hB) * 100;
        const shiftB = -(band.yB / manifest.heightB) * 100;
        imgB.style.height = `${scaleB.toFixed(4)}%`;
        imgB.style.transform = `translate3d(0, ${shiftB.toFixed(4)}%, 0)`;
        clipB.appendChild(imgB);
        slice.appendChild(clipB);
        if (band.hB < band.virtual.height) {
          const slackCand = document.createElement("div");
          slackCand.className = "eb-band-slack eb-layer-cand";
          slackCand.style.top = `${hBPct.toFixed(4)}%`;
          slackCand.style.bottom = "0";
          slice.appendChild(slackCand);
        }
      } else if (band.kind === "deleted") {
        // Slack veil ONLY on candidate (After) side; reference (Before) shows deleted content un-veiled
        const slackCand = document.createElement("div");
        slackCand.className = "eb-band-slack eb-layer-cand";
        slice.appendChild(slackCand);
      }

      if (band.hA > 0 && pair.refUrl) {
        const clipA = document.createElement("div");
        clipA.className = "eb-band-clip eb-layer-ref";
        const hAPct = Math.min(100, (band.hA / band.virtual.height) * 100);
        clipA.style.height = `${hAPct.toFixed(4)}%`;
        const imgA = document.createElement("img");
        imgA.className = "eb-band-slice-img";
        imgA.decoding = "async";
        imgA.draggable = false;
        imgA.alt = "";
        imgA.src = pair.refUrl;
        const scaleA = (manifest.heightA / band.hA) * 100;
        const shiftA = -(band.yA / manifest.heightA) * 100;
        imgA.style.height = `${scaleA.toFixed(4)}%`;
        imgA.style.transform = `translate3d(0, ${shiftA.toFixed(4)}%, 0)`;
        clipA.appendChild(imgA);
        slice.appendChild(clipA);
        if (band.hA < band.virtual.height) {
          const slackRef = document.createElement("div");
          slackRef.className = "eb-band-slack eb-layer-ref";
          slackRef.style.top = `${hAPct.toFixed(4)}%`;
          slackRef.style.bottom = "0";
          slice.appendChild(slackRef);
        }
      } else if (band.kind === "inserted") {
        // Slack veil ONLY on reference (Before) side; candidate (After) shows inserted content un-veiled
        const slackRef = document.createElement("div");
        slackRef.className = "eb-band-slack eb-layer-ref";
        slice.appendChild(slackRef);
      }

      sliceFrag.appendChild(slice);
    }
    bandStage.replaceChildren(sliceFrag);
    bandSlack.replaceChildren();

    // Safe DOM construction for gutter markers (zero innerHTML / zero XSS)
    const gutterFrag = document.createDocumentFragment();
    for (const band of significant) {
      const topPct = (band.virtual.y / totalH) * 100;
      const hPct = Math.max(1.2, (band.virtual.height / totalH) * 100);
      const delta = Math.round(band.deltaHeightPx || 0);
      const hasLabel = delta !== 0;
      const label = delta > 0 ? `+${delta}px` : `−${Math.abs(delta)}px`;
      const kindLabel = band.kind === "inserted" ? this._t("inserted") : band.kind === "deleted" ? this._t("removed") : this._t("modified");

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "eb-band-mark";
      btn.dataset.bandY = (topPct / 100).toFixed(4);
      btn.dataset.bandH = (hPct / 100).toFixed(4);
      btn.style.top = `${topPct.toFixed(2)}%`;
      btn.style.height = `${hPct.toFixed(2)}%`;
      btn.title = this._t("band", { kindLabel, second: hasLabel ? ` ${label}` : "" });
      btn.setAttribute("aria-label", btn.title);

      if (hasLabel) {
        const lbl = document.createElement("span");
        lbl.className = "eb-band-lbl";
        lbl.textContent = label;
        btn.appendChild(lbl);
      }
      const bar = document.createElement("span");
      bar.className = "eb-band-bar";
      bar.setAttribute("aria-hidden", "true");
      btn.appendChild(bar);

      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const ny = Number(btn.dataset.bandY || 0);
        const nh = Number(btn.dataset.bandH || 0.1);
        this.zoomToBox({ x: 0.1, y: ny, width: 0.8, height: Math.max(0.08, nh) });
      });
      gutterFrag.appendChild(btn);
    }

    bandGutter.replaceChildren(gutterFrag);
  }

  _syncPins() {
    const { pinsLayer } = this._els;
    const pins = this._item?.pins || [];
    const pending = this._item?.pendingPin || null;
    const frag = document.createDocumentFragment();
    pins.forEach((p, idx) => {
      const el = document.createElement("span");
      el.className = "eb-pin";
      if (p.id !== undefined && p.id !== null && String(p.id) !== "") {
        el.setAttribute("data-ann-id", String(p.id));
      }
      el.title = String(p.text || "");
      el.style.left = `${(Number(p.x) * 100).toFixed(3)}%`;
      el.style.top = `${(Number(p.y) * 100).toFixed(3)}%`;
      el.textContent = String(idx + 1);
      frag.appendChild(el);
    });
    if (pending) {
      const el = document.createElement("span");
      el.className = "eb-pin is-pending";
      el.style.left = `${(Number(pending.x) * 100).toFixed(3)}%`;
      el.style.top = `${(Number(pending.y) * 100).toFixed(3)}%`;
      el.textContent = "+";
      frag.appendChild(el);
    }
    pinsLayer.replaceChildren(frag);
  }

  _syncMosaic() {
    const { mosaic } = this._els;
    if (this._state.lens !== "mosaic" || !this._item) {
      return;
    }
    const item = this._item;
    const pair = this._resolveMediaPair();
    const variants = item.variants || [];
    const hasMulti = variants.length > 1;
    const panes = [];

    if (this._state.mosaicMode === "grid" && hasMulti) {
      if (item.beforeUrl) {
        panes.push({
          id: "before",
          badge: this._t("label0Before"),
          url: item.beforeUrl,
          isAnchor: this._state.anchorId === "before",
          isSelected: this._state.candidateId === "before",
          favorite: false,
          eliminated: false,
          showArenaActs: false,
        });
      }
      const allEliminated = variants.every((v) => v.eliminated === true);
      const indexed = variants.map((v, idx) => ({ v, idx }));
      const visible = item.arenaHideEliminated && !allEliminated
        ? indexed.filter(({ v }) => v.eliminated !== true)
        : indexed;
      visible.forEach(({ v, idx }) => {
        const displayLabel = typeof v.displayLabel === "string" && v.displayLabel.trim() ? v.displayLabel.trim() : "";
        panes.push({
          id: v.id,
          badge: displayLabel || `${idx + 1} · ${v.id}`,
          url: v.url || item.afterUrl || "",
          isAnchor: this._state.anchorId === v.id,
          isSelected: (this._state.candidateId || item.selectedVariant || variants[0]?.id) === v.id,
          favorite: Boolean(v.favorite),
          eliminated: Boolean(v.eliminated),
          showArenaActs: true,
        });
      });
    } else {
      const anchorPaneId = this._state.anchorId || "before";
      const anchorVar = hasMulti ? variants.find((v) => v.id === anchorPaneId) : null;
      const candPaneId = this._state.candidateId || item.selectedVariant || variants[0]?.id || "after";
      const candVar = hasMulti ? variants.find((v) => v.id === candPaneId) : null;
      panes.push({
        id: anchorPaneId,
        badge: pair.refLabel,
        url: pair.refUrl,
        isAnchor: true,
        isSelected: false,
        favorite: Boolean(anchorVar?.favorite),
        eliminated: Boolean(anchorVar?.eliminated),
        showArenaActs: Boolean(hasMulti && anchorVar && anchorPaneId !== "before" && anchorPaneId !== "__prev_round__"),
      });
      panes.push({
        id: candPaneId,
        badge: pair.candLabel,
        url: pair.candUrl,
        isAnchor: false,
        isSelected: true,
        favorite: Boolean(candVar?.favorite),
        eliminated: Boolean(candVar?.eliminated),
        showArenaActs: Boolean(hasMulti && candVar && candPaneId !== "before" && candPaneId !== "__prev_round__"),
      });
    }

    const cols = mosaicColsForCount(panes.length);
    mosaic.style.setProperty("--eb-grid-cols", String(cols));

    // Reuse existing mosaic slots without recreating <img> nodes
    while (this._mosaicSlots.length < panes.length) {
      const pane = document.createElement("div");
      pane.className = "eb-mosaic-pane";
      pane.tabIndex = 0;
      pane.innerHTML = `
        <div class="eb-mosaic-head">
          <span class="eb-mosaic-badge"></span>
          <div class="eb-mosaic-acts" hidden>
            <button type="button" class="eb-mosaic-act fav" data-arena-act="favorite" aria-pressed="false" title="${this._t("favoriteProposal")}" aria-label="${this._t("favoriteProposal")}">★</button>
            <button type="button" class="eb-mosaic-act elim" data-arena-act="eliminate" aria-pressed="false" title="${this._t("eliminateProposal")}" aria-label="${this._t("eliminateProposal")}">×</button>
          </div>
        </div>
        <div class="eb-mosaic-body">
          <div class="eb-mosaic-inner"><img decoding="async" draggable="false" alt=""></div>
          <div class="eb-loupe" hidden aria-hidden="true"><img class="eb-loupe-img" alt=""><span class="eb-loupe-tag"></span></div>
        </div>
      `;
      const acts = pane.querySelector(".eb-mosaic-acts");
      const favBtn = pane.querySelector('[data-arena-act="favorite"]');
      const elimBtn = pane.querySelector('[data-arena-act="eliminate"]');
      acts.addEventListener("pointerdown", (ev) => ev.stopPropagation());
      acts.addEventListener("pointerup", (ev) => ev.stopPropagation());
      acts.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") ev.stopPropagation();
      });
      favBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const pid = pane.dataset.paneId;
        if (pid && pid !== "before" && pid !== "__prev_round__") {
          this._emit("eyeball-command", { command: "arena-favorite", variantId: pid });
        }
      });
      elimBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const pid = pane.dataset.paneId;
        if (pid && pid !== "before" && pid !== "__prev_round__") {
          this._emit("eyeball-command", { command: "arena-eliminate", variantId: pid });
        }
      });
      pane.addEventListener("click", (ev) => {
        if (this._dragMoved) return;
        ev.stopPropagation();
        const pid = pane.dataset.paneId;
        if (pid && pid !== "before" && pid !== "__prev_round__") {
          this.setState({ candidateId: pid }, "mosaic-select");
          this._emit("eyeball-command", { command: "select-variant-id", variantId: pid });
        }
      });
      pane.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          const pid = pane.dataset.paneId;
          if (pid && pid !== "before" && pid !== "__prev_round__") {
            this.setState({ candidateId: pid, lens: "panic" }, "mosaic-enter");
            this._emit("eyeball-command", { command: "select-variant-id", variantId: pid });
          } else {
            this.setLens("panic");
          }
        }
      });
      mosaic.appendChild(pane);
      this._mosaicSlots.push({
        pane,
        body: pane.querySelector(".eb-mosaic-body"),
        badge: pane.querySelector(".eb-mosaic-badge"),
        acts,
        favBtn,
        elimBtn,
        img: pane.querySelector(".eb-mosaic-inner img"),
        loupe: pane.querySelector(".eb-loupe"),
        loupeImg: pane.querySelector(".eb-loupe-img"),
        loupeTag: pane.querySelector(".eb-loupe-tag"),
      });
    }

    for (let i = 0; i < this._mosaicSlots.length; i++) {
      const slot = this._mosaicSlots[i];
      const spec = panes[i];
      if (!spec) {
        slot.pane.hidden = true;
        slot.pane.dataset.paneId = "";
        slot.pane.dataset.selected = "false";
        slot.pane.dataset.favorite = "false";
        slot.pane.dataset.eliminated = "false";
        slot.badge.textContent = "";
        slot.acts.hidden = true;
        slot.favBtn.removeAttribute("aria-label");
        slot.elimBtn.removeAttribute("aria-label");
        slot.img.removeAttribute("src");
        slot.img.alt = "";
        slot.loupe.hidden = true;
        continue;
      }
      slot.pane.hidden = false;
      slot.pane.dataset.paneId = spec.id;
      slot.pane.dataset.role = spec.isAnchor ? "anchor" : "candidate";
      slot.pane.dataset.selected = spec.isSelected ? "true" : "false";
      slot.pane.dataset.favorite = spec.favorite ? "true" : "false";
      slot.pane.dataset.eliminated = spec.eliminated ? "true" : "false";
      slot.badge.textContent = spec.badge;
      slot.acts.hidden = !spec.showArenaActs;
      if (spec.showArenaActs) {
        slot.favBtn.classList.toggle("on", spec.favorite);
        slot.favBtn.setAttribute("aria-pressed", spec.favorite ? "true" : "false");
        slot.favBtn.title = spec.favorite ? this._t("removeFavorite") : this._t("favoriteProposal");
        slot.favBtn.setAttribute("aria-label", spec.favorite ? this._t("removeFromFavorites", { value: spec.badge }) : this._t("favorite", { value: spec.badge }));
        slot.elimBtn.classList.toggle("on", spec.eliminated);
        slot.elimBtn.setAttribute("aria-pressed", spec.eliminated ? "true" : "false");
        slot.elimBtn.textContent = spec.eliminated ? "↺" : "×";
        slot.elimBtn.title = spec.eliminated ? this._t("restoreProposal") : this._t("eliminateProposal");
        slot.elimBtn.setAttribute("aria-label", spec.eliminated ? this._t("restore", { value: spec.badge }) : this._t("eliminate", { value: spec.badge }));
      }
      if (spec.url && slot.img.getAttribute("src") !== spec.url) {
        slot.img.setAttribute("src", spec.url);
      }
      slot.img.alt = spec.badge;
    }
  }
};
