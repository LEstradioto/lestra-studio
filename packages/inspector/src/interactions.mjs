import { clamp, MIN_LOUPE_ZOOM, MAX_LOUPE_ZOOM } from "./camera.mjs";
import { columnPointToNormalized } from "./column-spread.mjs";
import { resolveShortcut } from "./shortcuts.mjs";

const PEEK_HOLD_MS = 220;
const DOUBLE_TAP_MS = 280;
const SWIPE_MIN_DX = 56;
const EDGE_GUARD_PX = 20;
const CUT_TOUCH_RADIUS_PX = 22;

export const withInteractions = Base => class InspectorInteractions extends Base {
  _bindEvents() {
    const { stage, imgCand, imgRef, cutGrip, shellBar } = this._els;

    // Natural image dimension measurement when loaded
    const onImgLoad = () => {
      const nw = imgCand.naturalWidth || imgRef.naturalWidth || 0;
      const nh = imgCand.naturalHeight || imgRef.naturalHeight || 0;
      if (nw > 0 && nh > 0) {
        this._naturalDims = { width: nw, height: nh };
        this._measureRects();
        this._syncColumnLayout();
        this._syncBandFrameSize();
        this._syncDiffLayer();
        this._schedulePaint();
        this._emit("eyeball-change", { state: this.getState(), reason: "image-loaded" });
      }
    };
    imgCand.addEventListener("load", onImgLoad);
    imgRef.addEventListener("load", onImgLoad);

    // Pointer events for tap/flip, hold-to-peek, slider drag, pan, pinch, swipe, pin placement
    stage.addEventListener("pointerdown", (ev) => this._onPointerDown(ev));
    stage.addEventListener("pointermove", (ev) => this._onPointerMove(ev));
    stage.addEventListener("pointerup", (ev) => this._onPointerUp(ev));
    stage.addEventListener("pointercancel", (ev) => this._onPointerCancel(ev));

    // Wheel zoom (Ctrl/Cmd+wheel) or loupe zoom or pan
    stage.addEventListener("wheel", (ev) => this._onWheel(ev), { passive: false });

    // Slider grip keyboard & double-click reset to 50%
    cutGrip.addEventListener("dblclick", (ev) => {
      ev.stopPropagation();
      this.setState({ cut: 50 }, "cut-reset");
    });
    cutGrip.addEventListener("keydown", (ev) => {
      if (this._state.lens !== "slider") return;
      const step = ev.shiftKey ? 5 : 1;
      let next = null;
      if (ev.key === "ArrowLeft") next = this._state.cut - step;
      else if (ev.key === "ArrowRight") next = this._state.cut + step;
      else if (ev.key === "PageDown") next = this._state.cut - 10;
      else if (ev.key === "PageUp") next = this._state.cut + 10;
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = 100;
      if (next !== null) {
        ev.preventDefault();
        ev.stopPropagation();
        this.setState({ cut: clamp(next, 0, 100) }, "cut-key");
      }
    });

    // Built-in shell bar (minimal / standalone)
    shellBar.addEventListener("click", (ev) => {
      const btn = ev.target.closest?.("[data-shell-lens]");
      if (!btn) return;
      ev.stopPropagation();
      this.setLens(btn.dataset.shellLens);
    });
  }

  /* ── Pointer & Touch Disambiguation (iPad Safari + Desktop) ── */

  _onPointerDown(ev) {
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    this._touchIdle();
    if (this.getAttribute("chrome") === "minimal") {
      this.setAttribute("data-active", "true");
    }

    const pt = { x: ev.clientX, y: ev.clientY, startX: ev.clientX, startY: ev.clientY, time: performance.now(), type: ev.pointerType };
    this._pointers.set(ev.pointerId, pt);
    this._pointerPos = { x: ev.clientX - this._stageRect.left, y: ev.clientY - this._stageRect.top };
    this._measureRects();

    // Two pointers -> Pinch-to-zoom + pan (cleanly terminate any active hold-peek first!)
    if (this._pointers.size === 2) {
      this.endPeek();
      this._dragMode = "pinch";
      this._dragMoved = true;
      this._els.root.dataset.panning = "true";
      this._markGesturing();
      return;
    }
    if (this._pointers.size > 2) return;

    this._dragPointerId = ev.pointerId;
    this._dragMoved = false;

    // Spatial pin mode
    if (this._state.pinMode) {
      this._dragMode = "pin";
      return;
    }

    // Slider cut handle or mouse drag on slider
    if (this._state.lens === "slider") {
      const cutClientX = this._frameRect.left + (this._frameRect.width * this._state.cut) / 100;
      const nearCut = Math.abs(ev.clientX - cutClientX) <= CUT_TOUCH_RADIUS_PX;
      const onGrip = Boolean(ev.target.closest?.(".eb-cut-grip"));
      if (ev.pointerType !== "touch" || nearCut || onGrip) {
        this._dragMode = "cut";
        this._els.root.dataset.draggingCut = "true";
        this._els.stage.setPointerCapture?.(ev.pointerId);
        this._updateCutFromClientX(ev.clientX);
        return;
      }
    }

    // Zoomed -> pan drag
    if (this._camera.isZoomed()) {
      this._dragMode = "pan";
      this._els.root.dataset.panning = "true";
      this._els.stage.setPointerCapture?.(ev.pointerId);
      this._markGesturing();
      return;
    }

    // Unzoomed stacked lens: arm hold-to-peek (>=220ms) and tap/swipe candidate
    this._dragMode = "tap-candidate";
    if (!this.hasAttribute("data-recording") && this._state.lens !== "mosaic" && this._resolveMediaPair().hasPair) {
      this._peekTimer = setTimeout(() => {
        if (this._dragMode === "tap-candidate" && !this._dragMoved && this._pointers.size === 1) {
          this.startPeek();
        }
      }, PEEK_HOLD_MS);
    }
  }

  _onPointerMove(ev) {
    this._touchIdle();
    const localX = ev.clientX - this._stageRect.left;
    const localY = ev.clientY - this._stageRect.top;
    this._pointerPos = { x: localX, y: localY };

    if (this._loupeHeld) {
      this._schedulePaint();
    }

    const prev = this._pointers.get(ev.pointerId);
    if (!prev) return;

    // Pinch with 2 active pointers
    if (this._pointers.size === 2 && this._dragMode === "pinch") {
      const entries = [...this._pointers.entries()];
      const otherEntry = entries.find(([id]) => id !== ev.pointerId);
      if (otherEntry) {
        const prevA = { x: prev.x - this._stageRect.left, y: prev.y - this._stageRect.top };
        const prevB = { x: otherEntry[1].x - this._stageRect.left, y: otherEntry[1].y - this._stageRect.top };
        const nextA = { x: localX, y: localY };
        const nextB = prevB;
        this._camera.pinch(prevA, prevB, nextA, nextB);
        prev.x = ev.clientX;
        prev.y = ev.clientY;
        this._markGesturing();
        this._schedulePaint();
      }
      return;
    }

    const dxFromStart = ev.clientX - prev.startX;
    const dyFromStart = ev.clientY - prev.startY;
    const distFromStart = Math.hypot(dxFromStart, dyFromStart);

    if (this._dragMode === "cut") {
      this._dragMoved = true;
      this._updateCutFromClientX(ev.clientX);
      prev.x = ev.clientX;
      prev.y = ev.clientY;
      return;
    }

    if (this._dragMode === "pan") {
      if (distFromStart >= 4) this._dragMoved = true;
      this._camera.pan(ev.clientX - prev.x, ev.clientY - prev.y);
      prev.x = ev.clientX;
      prev.y = ev.clientY;
      this._markGesturing();
      this._schedulePaint();
      return;
    }

    if (this._dragMode === "tap-candidate" && distFromStart >= 8) {
      this._dragMoved = true;
      clearTimeout(this._peekTimer);
      this._peekTimer = null;
    }

    prev.x = ev.clientX;
    prev.y = ev.clientY;
  }

  _onPointerCancel(ev) {
    this._pointers.delete(ev.pointerId);
    clearTimeout(this._peekTimer);
    this._peekTimer = null;
    if (this._state.peeking) this.endPeek();
    this._els.root.dataset.draggingCut = "false";
    this._els.root.dataset.panning = "false";
    if (this._pointers.size === 0) {
      this._dragMode = null;
      this._dragPointerId = null;
      this._dragMoved = false;
    } else if (this._pointers.size === 1) {
      const [remId, remPt] = [...this._pointers.entries()][0];
      remPt.startX = remPt.x;
      remPt.startY = remPt.y;
      this._dragPointerId = remId;
      this._dragMode = this._camera.isZoomed() ? "pan" : null;
      this._dragMoved = true;
    }
  }

  _onPointerUp(ev) {
    const pt = this._pointers.get(ev.pointerId);
    this._pointers.delete(ev.pointerId);
    clearTimeout(this._peekTimer);
    this._peekTimer = null;

    if (this._state.peeking) {
      this.endPeek();
      this._dragMode = null;
      this._dragPointerId = null;
      return;
    }

    // Pinch handoff: if one finger lifts while another remains, hand pan to remaining finger
    if (this._dragMode === "pinch" && this._pointers.size === 1) {
      const [remId, remPt] = [...this._pointers.entries()][0];
      remPt.startX = remPt.x;
      remPt.startY = remPt.y;
      this._dragPointerId = remId;
      this._dragMoved = true;
      if (this._camera.isZoomed()) {
        this._dragMode = "pan";
        this._els.root.dataset.panning = "true";
      } else {
        this._dragMode = null;
        this._els.root.dataset.panning = "false";
      }
      this._emit("eyeball-change", { state: this.getState(), reason: "camera" });
      return;
    }

    if (this._dragMode === "cut") {
      this._els.root.dataset.draggingCut = "false";
      this._emit("eyeball-change", { state: this.getState(), reason: "cut" });
    } else if (this._dragMode === "pan" || this._dragMode === "pinch") {
      this._els.root.dataset.panning = "false";
      if (!this._dragMoved && this._state.lens === "panic" && pt) {
        if (!this.hasAttribute("data-recording")) {
          // Movement < 4px still counts as flip in Panic even when zoomed (Fable spec)
          if (this._state.autoPanicActive) this.pauseAutoPanic();
          else this.flip();
        }
      } else {
        this._emit("eyeball-change", { state: this.getState(), reason: "camera" });
      }
    } else if (this._dragMode === "pin" && pt && !this._dragMoved) {
      this._handlePinClick(ev);
    } else if (this._dragMode === "tap-candidate" && pt) {
      const dx = ev.clientX - pt.startX;
      const dy = ev.clientY - pt.startY;
      const awayFromEdge = pt.startX > EDGE_GUARD_PX && pt.startX < (typeof window !== "undefined" ? window.innerWidth - EDGE_GUARD_PX : 9999);
      const isSwipe = pt.type === "touch" && !this._camera.isZoomed() && awayFromEdge && Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > 2 * Math.abs(dy);

      if (isSwipe) {
        this._emit("eyeball-command", { command: "nav", delta: dx < 0 ? 1 : -1 });
      } else if (!this._dragMoved) {
        if (this._state.lens === "panic") {
          if (!this.hasAttribute("data-recording")) {
            if (this._state.autoPanicActive) this.pauseAutoPanic();
            else this.flip();
          }
        } else {
          // Double-tap toggles Fit <-> 100% in Slider, Overlay, Mosaic (never in Panic!)
          const now = performance.now();
          if (now - this._lastTap.time <= DOUBLE_TAP_MS && Math.hypot(ev.clientX - this._lastTap.x, ev.clientY - this._lastTap.y) < 32) {
            this._lastTap = { time: 0, x: 0, y: 0 };
            this._camera.toggleFit100(ev.clientX - this._stageRect.left, ev.clientY - this._stageRect.top);
            this._schedulePaint();
            this._emit("eyeball-change", { state: this.getState(), reason: "zoom" });
          } else {
            this._lastTap = { time: now, x: ev.clientX, y: ev.clientY };
          }
        }
      }
    }

    if (this._pointers.size === 0) {
      this._dragMode = null;
      this._dragPointerId = null;
    }
  }

  _updateCutFromClientX(clientX) {
    let left = this._frameRect.left;
    let width = this._frameRect.width;
    if (this._state.columns && this._els.cols) {
      // Find column under pointer without full reflow
      for (const slot of this._colSlots) {
        if (slot.col.hidden) continue;
        const r = slot.col.getBoundingClientRect();
        if (clientX >= r.left && clientX <= r.right) {
          left = r.left;
          width = r.width;
          break;
        }
      }
    }
    if (width <= 0) return;
    this._state.cut = clamp(((clientX - left) / width) * 100, 0, 100);
    this._markGesturing();
    this._schedulePaint();
  }

  _handlePinClick(ev) {
    // Support column spread pin coordinate projection
    if (this._state.columns && this._columnLayout?.columns > 1) {
      for (let i = 0; i < this._colSlots.length; i++) {
        const slot = this._colSlots[i];
        if (slot.col.hidden) continue;
        const r = slot.col.getBoundingClientRect();
        if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom && r.width > 0 && r.height > 0) {
          // Map client coords through displayed scaled rect back into layout-space column pixels
          const localColX = ((ev.clientX - r.left) / r.width) * this._columnLayout.columnWidth;
          const localColY = ((ev.clientY - r.top) / r.height) * this._columnLayout.displayHeight;
          const pt = columnPointToNormalized(this._columnLayout, i, localColX, localColY);
          if (pt) {
            this._emit("eyeball-pin", { itemId: this._item?.id || "", x: pt.x, y: pt.y, side: this._state.show, columnIndex: i });
          }
          return;
        }
      }
      return;
    }

    const fr = this._els.frame.getBoundingClientRect();
    if (!fr.width || !fr.height) return;
    const x = (ev.clientX - fr.left) / fr.width;
    const y = (ev.clientY - fr.top) / fr.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    this._emit("eyeball-pin", { itemId: this._item?.id || "", x, y, side: this._state.show });
  }

  _onWheel(ev) {
    this._touchIdle();
    const localX = ev.clientX - this._stageRect.left;
    const localY = ev.clientY - this._stageRect.top;
    this._pointerPos = { x: localX, y: localY };

    // Loupe magnification via wheel (2x..8x)
    if (this._loupeHeld) {
      ev.preventDefault();
      const step = ev.deltaY < 0 ? 0.5 : -0.5;
      this._loupeZoom = clamp(this._loupeZoom + step, MIN_LOUPE_ZOOM, MAX_LOUPE_ZOOM);
      this._schedulePaint();
      return;
    }

    // Pinch-wheel / Cmd+wheel / Ctrl+wheel continuous zoom
    if (ev.ctrlKey || ev.metaKey) {
      ev.preventDefault();
      this._measureRects();
      this._camera.zoomByWheel(ev.deltaY, localX, localY);
      this._markGesturing();
      this._schedulePaint();
      this._emit("eyeball-change", { state: this.getState(), reason: "zoom" });
      return;
    }

    // In minimal embed, never hijack page vertical scroll when unzoomed
    if (this.getAttribute("chrome") === "minimal" && !this._camera.isZoomed()) {
      return;
    }

    // When zoomed in, wheel pans smoothly
    if (this._camera.isZoomed()) {
      ev.preventDefault();
      this._camera.pan(-ev.deltaX, -ev.deltaY);
      this._markGesturing();
      this._schedulePaint();
    }
  }

  /* ── Loupe Rendering (single & mirrored across Mosaic panes) ── */

  _paintLoupe() {
    const pair = this._resolveMediaPair();
    const activeSrc = this._state.show === "before" ? pair.refUrl : pair.candUrl;
    const coords = this._camera.getLoupe(this._pointerPos.x, this._pointerPos.y, {
      loupeZoom: this._loupeZoom,
      loupeSize: 200,
    });

    if (this._state.lens === "mosaic") {
      this._els.loupe.hidden = true;
      for (const slot of this._mosaicSlots) {
        if (slot.pane.hidden) continue;
        const rect = (slot.body || slot.pane).getBoundingClientRect();
        const imgRect = slot.img.getBoundingClientRect();
        const lw = Math.min(180, Math.max(100, rect.width * 0.45));
        const half = lw / 2;
        const imgW = Math.max(1, imgRect.width) * coords.zoom;
        const imgH = Math.max(1, imgRect.height) * coords.zoom;
        const bx = clamp(coords.nx * rect.width - half, 6, Math.max(6, rect.width - lw - 6));
        const by = clamp(coords.ny * rect.height - half, 6, Math.max(6, rect.height - lw - 6));
        slot.loupe.hidden = false;
        slot.loupe.style.width = `${lw}px`;
        slot.loupe.style.height = `${lw}px`;
        slot.loupe.style.setProperty("--eb-lx", `${bx.toFixed(1)}px`);
        slot.loupe.style.setProperty("--eb-ly", `${by.toFixed(1)}px`);
        slot.loupe.dataset.pixelated = coords.pixelated ? "true" : "false";
        if (slot.img.src && slot.loupeImg.getAttribute("src") !== slot.img.src) {
          slot.loupeImg.setAttribute("src", slot.img.src);
        }
        slot.loupeImg.style.width = `${imgW.toFixed(1)}px`;
        slot.loupeImg.style.height = `${imgH.toFixed(1)}px`;
        slot.loupeImg.style.transform = `translate3d(${(half - coords.nx * imgW).toFixed(1)}px, ${(half - coords.ny * imgH).toFixed(1)}px, 0)`;
        slot.loupeTag.textContent = `${coords.zoom.toFixed(coords.zoom % 1 ? 1 : 0)}×`;
      }
      return;
    }

    const { loupe, loupeImg, loupeTag } = this._els;
    loupe.hidden = false;
    loupe.style.setProperty("--eb-lx", `${coords.boxX.toFixed(1)}px`);
    loupe.style.setProperty("--eb-ly", `${coords.boxY.toFixed(1)}px`);
    loupe.dataset.pixelated = coords.pixelated ? "true" : "false";
    if (activeSrc && loupeImg.getAttribute("src") !== activeSrc) {
      loupeImg.setAttribute("src", activeSrc);
    }
    loupeImg.style.width = `${coords.imgW.toFixed(1)}px`;
    loupeImg.style.height = `${coords.imgH.toFixed(1)}px`;
    loupeImg.style.transform = `translate3d(${coords.offsetX.toFixed(1)}px, ${coords.offsetY.toFixed(1)}px, 0)`;
    loupeTag.textContent = `${coords.zoom.toFixed(coords.zoom % 1 ? 1 : 0)}×`;
  }

  setLoupeActive(active) {
    this._loupeHeld = Boolean(active);
    if (!this._loupeHeld) {
      if (this._els?.loupe) this._els.loupe.hidden = true;
      for (const slot of this._mosaicSlots) slot.loupe.hidden = true;
    } else {
      this._measureRects();
      this._schedulePaint();
    }
  }

  /* ── Embedded Shell Keyboard Handling (standalone / minimal) ── */

  _handleEmbeddedKeyDown(ev) {
    if (this.getAttribute("chrome") === "studio") return;
    const active = this.shadowRoot?.activeElement || document.activeElement;
    const isWidget = Boolean(active?.closest?.('[role="slider"], [role="radiogroup"], [role="toolbar"]'));
    const act = resolveShortcut(ev, {
      isTyping: ["INPUT", "TEXTAREA", "SELECT"].includes(active?.tagName),
      isWidgetFocused: isWidget,
      singleKeyShortcuts: this._state.singleKeyShortcuts,
      isZoomed: this._camera.isZoomed(),
    });
    if (!act) return;
    if (act.preventDefault) ev.preventDefault();
    if (act.action === "flip") this.flip();
    else if (act.action === "step-version") this.stepVersion(act.delta);
    else if (act.action === "toggle-auto-panic") this._state.autoPanicActive ? this.stopAutoPanic() : this.startAutoPanic({ explicit: true });
    else if (act.action === "set-lens") this.setLens(act.lens);
    else if (act.action === "cycle-overlay") this.cycleOverlay();
    else if (act.action === "cycle-mosaic") this.cycleMosaic();
    else if (act.action === "toggle-zoom") this.toggleZoom();
    else if (act.action === "step-zoom") this.stepZoom(act.delta);
    else if (act.action === "toggle-columns") this.toggleColumns();
    else if (act.action === "toggle-bands") this.toggleBands();
    else if (act.action === "adjust-param") this.adjustParam(act.delta, act.multiplier);
    else if (act.action === "escape") {
      if (this._state.autoPanicActive) this.stopAutoPanic();
      else if (this._camera.isZoomed()) this.resetZoom();
      else if (this._state.lens !== "panic") this.setLens("panic");
      else this.removeAttribute("data-active");
    }
  }

  _handleEmbeddedKeyUp(ev) {
    if (ev.key.toLowerCase() === "z" && this._loupeHeld) {
      this.setLoupeActive(false);
    }
  }
};
