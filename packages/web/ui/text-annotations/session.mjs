import { applyState, flushPendingStateAfterVoice, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// One mounted Textos annotation session: selection → draft anchor, voice and typed notes, hover and tap targets,
// and the action bridge that shortcuts and the palette call. A new render disposes the old session first.
import {
  apiUrl, clearDraft, getDraft, makeClientAnnId, projPath, registerDraftBaseline, req, runtime, send, toast, ui,
} from "../../core/context.mjs";
import { pushAnnotationUndo } from "../annotations.mjs";
import { VA_CONTEXT, vaBuildTextIndex, vaQuoteFromRange, vaResolveQuote, vaWordFromPoint } from "./anchors.mjs";
import { renderOverlay } from "./overlay.mjs";
import { applyActiveReframe, chooseClarifyOption, requestReframe, selectReframeVariant } from "./reframe.mjs";

export class TextAnnotationSession {
  constructor({ rootEl, layerEl, proj, targetType, targetId, rawBody = "", annotations, sourceMeta = {}, onStartVoice = null }) {
    this.rootEl = rootEl;
    this.layerEl = layerEl;
    this.proj = proj;
    this.targetType = targetType;
    this.targetId = targetId;
    this.rawBody = rawBody;
    this.annotations = annotations;
    this.sourceMeta = sourceMeta;
    this.onStartVoice = onStartVoice;
    this.wrapEl = this.layerEl.parentElement;
    this.baseHtml = this.rootEl.innerHTML;
    this.previewMounted = false;
    this.hoverTarget = null;
    this.draft = null; // { quote, anchor: { left, top }, blockMeta?: { blockIdx, sentStartIdx, sentEndIdx, scope, sentCount } }
    this.activeAnn = null; // { ann, anchor: { left, top } }
    this.hiAnnId = null;
    this.recState = "idle"; // idle | recording | uploading | text | reframe
    this.reframe = null; // { status, runId, bodyHash, variants, activeIdx, questions, answers, reason, error, errorCode, sourceThreadId, callbackUrl }
    this.recObj = null;
    this.recStartedAt = 0;
    this.recTimer = null;
    this.recElapsed = 0;
    this.selTimer = null;
    this.vaLive = { annId: null, created: false, lastSavedText: "", dirty: false, seq: 0, timer: null };
    this.vaSaveChains = new Map();
    this.vaCreatedIds = new Set();
    this.vaSavedTextById = new Map();
    this.vaQueuedTextById = new Map();
    this.hoverMoveTimer = null;
    // Handlers passed by reference keep one identity, so they can be removed again.
    this.flushVaTextNote = this.flushVaTextNote.bind(this);
    this.captureSelection = this.captureSelection.bind(this);
    this.onMouseUp = this.onMouseUp.bind(this);
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onTapClick = this.onTapClick.bind(this);
    this.onSelChange = this.onSelChange.bind(this);
    this.onVaKeyDown = this.onVaKeyDown.bind(this);
    this.onResize = this.onResize.bind(this);
  }

  resetVaLive() {
    clearTimeout(this.vaLive.timer);
    this.vaLive = { annId: null, created: false, lastSavedText: "", dirty: false, seq: 0, timer: null };
  }

  setVaNoteSaveState(kind, label) {
    const el = document.getElementById("vaNoteSaveState");
    if (!el) return;
    el.className = `save-state ${kind || ""}`.trim();
    el.textContent = label || "";
  }

  async persistVaTextNote(rawText, { keepalive = false, forceApply = false } = {}) {
    if (!this.draft?.quote) return;
    const text = String(rawText ?? "").trim();
    const quote = this.draft.quote;
    const vaKey = `va:${this.proj.id}::${this.targetType}::${this.targetId}::${quote.exact.slice(0, 60)}`;
    if (!this.vaLive.annId && !text) return;
    if (!this.vaLive.annId) this.vaLive.annId = makeClientAnnId();
    const annId = this.vaLive.annId;
    const snapshotCreated = this.vaLive.created || this.vaCreatedIds.has(annId);
    const snapshotPrevText = this.vaSavedTextById.has(annId) ? this.vaSavedTextById.get(annId) : this.vaLive.lastSavedText;
    const hasPendingChain = this.vaSaveChains.has(annId);

    if (!text) {
      if (!snapshotCreated && !hasPendingChain) {
        this.vaLive.dirty = false;
        this.setVaNoteSaveState("", tr("autoSaveActive"));
        return;
      }
      if (!keepalive && hasPendingChain && this.vaQueuedTextById.get(annId) === "") {
        return this.vaSaveChains.get(annId);
      }
      const seq = ++this.vaLive.seq;
      this.setVaNoteSaveState("saving", tr("removing"));
      if (keepalive) {
        req(projPath(this.proj, `/annotations/${encodeURIComponent(annId)}`), { method: "DELETE", keepalive: true }).catch(() => {});
        this.vaCreatedIds.delete(annId);
        this.vaSavedTextById.delete(annId);
        this.vaQueuedTextById.delete(annId);
        this.resetVaLive();
        clearDraft(vaKey);
        return;
      }
      const runDelete = async () => {
        const actuallyCreated = this.vaCreatedIds.has(annId) || (this.vaLive.annId === annId && this.vaLive.created);
        if (!actuallyCreated) {
          if (this.vaLive.annId === annId && seq === this.vaLive.seq) {
            this.vaLive.dirty = false;
            this.setVaNoteSaveState("", tr("autoSaveActive"));
          }
          return;
        }
        try {
          const prevSavedText = this.vaSavedTextById.has(annId) ? this.vaSavedTextById.get(annId) : snapshotPrevText;
          const res = await req(projPath(this.proj, `/annotations/${encodeURIComponent(annId)}`), { method: "DELETE" });
          this.vaCreatedIds.delete(annId);
          this.vaSavedTextById.delete(annId);
          if (this.vaLive.annId === annId) {
            this.vaLive.created = false;
            this.vaLive.lastSavedText = "";
          }
          if (seq !== this.vaLive.seq && this.vaLive.annId === annId) return;
          pushAnnotationUndo(ui.mode, this.proj.id, {
            kind: "delete",
            ann: { id: annId, targetType: this.targetType, targetId: this.targetId, text: prevSavedText, source: "text", quote },
          }, {
            onUndone: () => {
              this.vaCreatedIds.add(annId);
              this.vaSavedTextById.set(annId, prevSavedText);
            },
          });
          if (this.vaLive.annId === annId) this.resetVaLive();
          clearDraft(vaKey);
          this.setVaNoteSaveState("saved", tr("noteRemoved"));
          if (res?.state) applyState(res.state, { force: !ui.recording && this.recState !== "recording" });
        } catch (err) {
          this.setVaNoteSaveState("err", err.message || tr("couldNotRemove"));
        }
      };
      this.vaQueuedTextById.set(annId, "");
      const prev = this.vaSaveChains.get(annId) || Promise.resolve();
      const next = prev.catch(() => {}).then(runDelete).finally(() => {
        if (this.vaSaveChains.get(annId) === next) {
          this.vaSaveChains.delete(annId);
          this.vaQueuedTextById.delete(annId);
        }
      });
      this.vaSaveChains.set(annId, next);
      return next;
    }

    if (snapshotCreated && text === snapshotPrevText && !hasPendingChain) {
      this.vaLive.dirty = false;
      this.setVaNoteSaveState("saved", tr("saved"));
      return;
    }

    if (!keepalive && hasPendingChain && this.vaQueuedTextById.get(annId) === text) {
      return this.vaSaveChains.get(annId);
    }

    const seq = ++this.vaLive.seq;
    this.setVaNoteSaveState("saving", tr("saving"));
    if (keepalive) {
      const isCreate = !snapshotCreated;
      const endpoint = isCreate ? projPath(this.proj, "/annotations") : projPath(this.proj, `/annotations/${encodeURIComponent(annId)}`);
      const method = isCreate ? "POST" : "PATCH";
      const body = isCreate ? { id: annId, targetType: this.targetType, targetId: this.targetId, text, source: "text", quote } : { text };
      try {
        fetch(apiUrl(endpoint), { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true });
        this.vaLive.created = true;
        this.vaLive.lastSavedText = text;
        this.vaLive.dirty = false;
        this.vaCreatedIds.add(annId);
        this.vaSavedTextById.set(annId, text);
        clearDraft(vaKey);
      } catch {}
      return;
    }

    const runSave = async () => {
      const wasCreated = this.vaCreatedIds.has(annId) || (this.vaLive.annId === annId && this.vaLive.created);
      const prevText = this.vaSavedTextById.has(annId) ? this.vaSavedTextById.get(annId) : "";
      if (wasCreated && text === prevText) {
        if (this.vaLive.annId === annId) {
          this.vaLive.dirty = false;
          this.setVaNoteSaveState("saved", tr("saved"));
        }
        return;
      }
      const isCreate = !wasCreated;
      const endpoint = isCreate ? projPath(this.proj, "/annotations") : projPath(this.proj, `/annotations/${encodeURIComponent(annId)}`);
      const method = isCreate ? "POST" : "PATCH";
      const body = isCreate ? { id: annId, targetType: this.targetType, targetId: this.targetId, text, source: "text", quote } : { text };
      try {
        if (isCreate && ui.mode === "texts") {
          ui.pinnedInFilter.texts = { projId: this.proj.id, key: `${this.targetType === "reel" ? "reel" : "text"}:${this.targetId}` };
        }
        const res = await send(endpoint, method, body);
        this.vaCreatedIds.add(annId);
        this.vaSavedTextById.set(annId, text);
        const isSameVa = this.vaLive.annId === annId;
        if (isCreate) {
          pushAnnotationUndo(ui.mode, this.proj.id, { kind: "create", annId }, {
            onUndone: () => {
              this.vaCreatedIds.delete(annId);
              this.vaSavedTextById.delete(annId);
              this.vaQueuedTextById.delete(annId);
              if (this.vaLive.annId === annId) this.resetVaLive();
            },
          });
        } else if (prevText && prevText !== text) {
          pushAnnotationUndo(ui.mode, this.proj.id, { kind: "edit", annId, prevText }, {
            onUndone: () => {
              this.vaCreatedIds.add(annId);
              this.vaSavedTextById.set(annId, prevText);
              if (this.vaLive.annId === annId) {
                this.vaLive.created = true;
                this.vaLive.lastSavedText = prevText;
                this.vaLive.dirty = false;
              }
            },
          });
        }
        if (isSameVa) {
          this.vaLive.created = true;
          this.vaLive.lastSavedText = text;
          const curTa = document.getElementById("vaTextNote");
          const stillMatches = !curTa || curTa.value.trim() === text;
          this.vaLive.dirty = !stillMatches;
          registerDraftBaseline(vaKey, text);
          if (stillMatches) {
            clearDraft(vaKey);
            if (seq === this.vaLive.seq) this.setVaNoteSaveState("saved", tr("saved"));
          }
        } else if (getDraft(vaKey)?.trim() === text) {
          clearDraft(vaKey);
        }
        // Keep popover open while typing and never interrupt an active recording; sync full state immediately when finalized.
        if (res?.state) {
          const recordingNow = Boolean(ui.recording || this.recState === "recording");
          if ((forceApply || !this.draft) && !recordingNow) {
            applyState(res.state, { force: true });
          } else {
            ui.state = res.state;
            if (forceApply || !this.draft) ui.pendingState = res.state;
            else runtime.lastAppliedRevision = res.state.revision || "";
          }
        }
      } catch (err) {
        if (this.vaLive.annId === annId) {
          this.setVaNoteSaveState("err", err.message || tr("couldNotSave"));
        }
        if (forceApply || !this.draft) {
          toast(err.message || tr("couldNotSave"));
        }
      }
    };
    this.vaQueuedTextById.set(annId, text);
    const prev = this.vaSaveChains.get(annId) || Promise.resolve();
    const next = prev.catch(() => {}).then(runSave).finally(() => {
      if (this.vaSaveChains.get(annId) === next) {
        this.vaSaveChains.delete(annId);
        this.vaQueuedTextById.delete(annId);
      }
    });
    this.vaSaveChains.set(annId, next);
    return next;
  }

  flushVaTextNote({ keepalive = false, forceApply = false } = {}) {
    clearTimeout(this.vaLive.timer);
    this.vaLive.timer = null;
    const el = document.getElementById("vaTextNote");
    if (!this.draft || this.recState !== "text" || !el) return false;
    if (this.vaLive.dirty || (el.value.trim() && !this.vaLive.created)) {
      this.persistVaTextNote(el.value, { keepalive, forceApply });
      return true;
    }
    return false;
  }

  isBlockMode() {
    return this.rootEl.classList.contains("block-mode");
  }

  clearBlockHighlights() {
    this.rootEl.querySelectorAll(".doc-sent.is-selected, .doc-block.is-selected").forEach((el) => el.classList.remove("is-selected"));
  }

  syncBlockHighlights() {
    this.clearBlockHighlights();
    const bm = this.draft?.blockMeta;
    if (!bm || this.previewMounted) return;
    const blockEl = this.rootEl.querySelector(`.doc-block[data-block-idx="${bm.blockIdx}"]`);
    if (!blockEl) return;
    if (bm.scope === "paragraph") {
      blockEl.classList.add("is-selected");
      return;
    }
    const sMin = Math.min(bm.sentStartIdx, bm.sentEndIdx);
    const sMax = Math.max(bm.sentStartIdx, bm.sentEndIdx);
    blockEl.querySelectorAll(".doc-sent").forEach((el) => {
      const idx = Number(el.dataset.sentIdx);
      if (idx >= sMin && idx <= sMax) el.classList.add("is-selected");
    });
  }

  makeQuoteFromOffsets(rawStart, rawEnd) {
    const src = this.rawBody || vaBuildTextIndex(this.rootEl).fullText;
    let s = Math.max(0, Math.min(rawStart, src.length));
    let e = Math.max(s, Math.min(rawEnd, src.length));
    while (s < e && /\s/.test(src[s])) s += 1;
    while (e > s && /\s/.test(src[e - 1])) e -= 1;
    if (e <= s) return null;
    return {
      exact: src.slice(s, e),
      prefix: src.slice(Math.max(0, s - VA_CONTEXT), s),
      suffix: src.slice(e, Math.min(src.length, e + VA_CONTEXT)),
      start: s,
      end: e,
    };
  }

  anchorBelowEl(el) {
    const base = this.wrapEl.getBoundingClientRect();
    const rects = [...el.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    const r = rects[rects.length - 1] || el.getBoundingClientRect();
    return { left: r.left - base.left + r.width * 0.5, top: r.top - base.top + r.height };
  }

  selectBlockOrSentences(blockIdx, { scope = "sentence", sentStartIdx = 0, sentEndIdx = 0 } = {}) {
    const blockEl = this.rootEl.querySelector(`.doc-block[data-block-idx="${blockIdx}"]`);
    if (!blockEl) return;
    const sents = [...blockEl.querySelectorAll(".doc-sent")];
    const sentCount = sents.length;
    let rawStart = Number(blockEl.dataset.rawStart);
    let rawEnd = Number(blockEl.dataset.rawEnd);
    let anchorEl = blockEl.querySelector("p.doc-p") || blockEl;
    let resolvedScope = scope;
    let sStart = sentStartIdx;
    let sEnd = sentEndIdx;

    if (resolvedScope === "sentence" && sentCount > 0) {
      sStart = Math.max(0, Math.min(sentStartIdx, sentCount - 1));
      sEnd = Math.max(0, Math.min(sentEndIdx, sentCount - 1));
      const a = Math.min(sStart, sEnd);
      const b = Math.max(sStart, sEnd);
      rawStart = Number(sents[a].dataset.rawStart);
      rawEnd = Number(sents[b].dataset.rawEnd);
      anchorEl = sents[b];
      if (a === 0 && b === sentCount - 1 && sentCount === 1) resolvedScope = "paragraph";
    }
    const quote = this.makeQuoteFromOffsets(rawStart, rawEnd);
    if (!quote) return;
    this.restoreBaseDom();
    this.hoverTarget = null;
    this.activeAnn = null;
    this.recState = "idle";
    this.reframe = null;
    ui.reframing = false;
    this.draft = {
      quote,
      anchor: this.anchorBelowEl(anchorEl),
      blockMeta: { blockIdx, sentStartIdx: sStart, sentEndIdx: sEnd, scope: resolvedScope, sentCount },
    };
    this.syncBlockHighlights();
    this.renderOverlay();
  }

  relRects(range) {
    const base = this.wrapEl.getBoundingClientRect();
    return [...range.getClientRects()]
      .filter((r) => r.width > 0.5 && r.height > 0.5)
      .map((r) => ({ left: r.left - base.left, top: r.top - base.top, width: r.width, height: r.height }));
  }

  clampPopoverPos(anchor, wide = false) {
    const maxW = Math.max(240, this.wrapEl.clientWidth - 20);
    const popW = Math.min(wide ? 356 : 296, maxW);
    const left = Math.max(4, Math.min(anchor.left - popW / 2, this.wrapEl.clientWidth - popW - 4));
    const top = Math.max(4, anchor.top + 10);
    return `left:${Math.round(left)}px;top:${Math.round(top)}px;width:${Math.round(popW)}px`;
  }

  restoreBaseDom() {
    if (!this.previewMounted) return;
    this.rootEl.innerHTML = this.baseHtml;
    this.previewMounted = false;
  }

  applyInlineDiffPreview(candidateText) {
    this.restoreBaseDom();
    this.clearBlockHighlights();
    if (!this.draft?.quote?.exact) return false;
    let range = vaResolveQuote(this.rootEl, this.draft.quote);
    if (!range && Number.isFinite(this.draft.quote.start) && Number.isFinite(this.draft.quote.end)) {
      const exactEl = this.rootEl.querySelector(`[data-raw-start="${this.draft.quote.start}"][data-raw-end="${this.draft.quote.end}"]`);
      if (exactEl) {
        range = document.createRange();
        range.selectNodeContents(exactEl);
      }
    }
    if (!range) return false;
    const wrap = document.createElement("span");
    wrap.className = "rf-inline-wrap";
    wrap.setAttribute("data-rf-preview", "1");
    const del = document.createElement("del");
    del.className = "rf-del";
    del.textContent = this.draft.quote.exact;
    const ins = document.createElement("ins");
    ins.className = "rf-ins";
    ins.textContent = String(candidateText || "");
    wrap.appendChild(del);
    wrap.appendChild(ins);
    try {
      range.deleteContents();
      range.insertNode(wrap);
      this.previewMounted = true;
      const base = this.wrapEl.getBoundingClientRect();
      const rects = [...wrap.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      const last = rects[rects.length - 1];
      if (last) {
        this.draft.anchor = { left: last.left - base.left + last.width * 0.5, top: last.top - base.top + last.height };
      }
      return true;
    } catch {
      this.restoreBaseDom();
      return false;
    }
  }

  stopRecCleanup() {
    clearInterval(this.recTimer);
    this.recTimer = null;
    if (this.recObj?.stream) this.recObj.stream.getTracks().forEach((t) => t.stop());
    this.recObj = null;
    ui.recording = false;
  }

  closeDraftAndRestore() {
    const hadCreatedNote = this.vaLive.created;
    const flushed = this.flushVaTextNote({ forceApply: true });
    this.resetVaLive();
    this.stopRecCleanup();
    this.restoreBaseDom();
    this.clearBlockHighlights();
    this.draft = null;
    this.reframe = null;
    this.recState = "idle";
    ui.reframing = false;
    ui.vaNoteEditing = false;
    this.renderOverlay();
    if (!flushed) {
      if (ui.pendingState) flushPendingStateAfterVoice();
      else if (hadCreatedNote) renderAll();
    }
  }

  captureSelection() {
    if (this.isBlockMode()) return;
    if (this.recState === "recording" || this.recState === "uploading" || this.recState === "reframe") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!this.rootEl.contains(range.commonAncestorContainer)) return;
    const res = vaQuoteFromRange(this.rootEl, range);
    if (!res) return;
    const rects = this.relRects(res.range);
    if (!rects.length) return;
    const last = rects[rects.length - 1];
    this.hoverTarget = null;
    this.activeAnn = null;
    this.recState = "idle";
    this.draft = { quote: res.quote, anchor: { left: last.left + last.width * 0.5, top: last.top + last.height } };
    this.renderOverlay();
  }

  onMouseUp() {
    return setTimeout(this.captureSelection, 30);
  }

  onSelChange() {
    clearTimeout(this.selTimer);
    this.selTimer = setTimeout(this.captureSelection, 220);
  }

  onPointerMove(ev) {
    if (this.isBlockMode()) return;
    if (ev.pointerType !== "mouse" || this.draft || this.activeAnn || this.recState !== "idle") return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    clearTimeout(this.hoverMoveTimer);
    this.hoverMoveTimer = setTimeout(() => {
      const hit = vaWordFromPoint(this.rootEl, ev.clientX, ev.clientY);
      if (!hit) {
        if (this.hoverTarget) { this.hoverTarget = null; this.renderOverlay(); }
        return;
      }
      if (this.hoverTarget && this.hoverTarget.quote.start === hit.quote.start && this.hoverTarget.quote.end === hit.quote.end) return;
      const rects = this.relRects(hit.range);
      if (!rects.length) return;
      const last = rects[rects.length - 1];
      this.hoverTarget = { quote: hit.quote, anchor: { left: last.left + last.width, top: last.top + last.height * 0.5 } };
      this.renderOverlay();
    }, 60);
  }

  rectDist(r, x, y) {
    const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
    const dy = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
    return Math.hypot(dx, dy);
  }

  findNearestBlock(x, y, maxDist = 26) {
    let best = null;
    let bestD = maxDist;
    this.rootEl.querySelectorAll(".doc-block").forEach((b) => {
      const d = this.rectDist(b.getBoundingClientRect(), x, y);
      if (d <= bestD) { bestD = d; best = b; }
    });
    return best;
  }

  findNearestSentInBlock(blockEl, x, y) {
    const sents = [...blockEl.querySelectorAll(".doc-sent")];
    if (!sents.length) return null;
    let best = sents[0];
    let bestScore = Infinity;
    for (const s of sents) {
      const rects = [...s.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      for (const r of rects) {
        // Favor same visual line strongly so tapping empty space to the right of a line selects that line's sentence
        const dy = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
        const dx = x < r.left ? r.left - x : (x > r.right ? x - r.right : 0);
        const score = dy * 6 + dx;
        if (score < bestScore) { bestScore = score; best = s; }
      }
    }
    return best;
  }

  onTapClick(ev) {
    // Handle Notion-style paragraph handle click (works in both block and free mode)
    const handleBtn = ev.target.closest?.("[data-select-block]");
    if (handleBtn && this.rootEl.contains(handleBtn)) {
      ev.stopPropagation();
      if (this.recState === "recording" || this.recState === "uploading") return;
      this.selectBlockOrSentences(Number(handleBtn.dataset.selectBlock), { scope: "paragraph" });
      return;
    }
    if (ev.target.closest?.("[data-va-ui]")) return;
    if (this.isBlockMode()) {
      if (this.recState === "recording" || this.recState === "uploading") return;
      let sentEl = ev.target.closest?.(".doc-sent");
      let blockEl = sentEl ? sentEl.closest(".doc-block") : ev.target.closest?.(".doc-block");
      if (!blockEl && typeof ev.clientX === "number" && typeof ev.clientY === "number") {
        blockEl = this.findNearestBlock(ev.clientX, ev.clientY, 26);
      }
      if (blockEl && this.rootEl.contains(blockEl)) {
        const bIdx = Number(blockEl.dataset.blockIdx);
        const bRect = blockEl.getBoundingClientRect();
        // Generous left-edge gutter tap selects the entire paragraph cleanly
        if (!sentEl && typeof ev.clientX === "number" && ev.clientX <= bRect.left + 42) {
          this.selectBlockOrSentences(bIdx, { scope: "paragraph" });
          return;
        }
        if (!sentEl && typeof ev.clientX === "number" && typeof ev.clientY === "number") {
          sentEl = this.findNearestSentInBlock(blockEl, ev.clientX, ev.clientY);
        }
        if (sentEl && this.rootEl.contains(sentEl)) {
          const sIdx = Number(sentEl.dataset.sentIdx);
          if (ev.detail >= 2) {
            this.selectBlockOrSentences(bIdx, { scope: "paragraph", sentStartIdx: sIdx, sentEndIdx: sIdx });
            return;
          }
          if (ev.shiftKey && this.draft?.blockMeta && this.draft.blockMeta.blockIdx === bIdx) {
            this.selectBlockOrSentences(bIdx, { scope: "sentence", sentStartIdx: this.draft.blockMeta.sentStartIdx, sentEndIdx: sIdx });
            return;
          }
          // Progressive tap cycle: 1st tap = sentence -> 2nd tap on same sentence = whole paragraph -> 3rd tap = deselect
          if (this.recState === "idle" && this.draft?.blockMeta && this.draft.blockMeta.blockIdx === bIdx) {
            if (
              this.draft.blockMeta.scope === "sentence" &&
              this.draft.blockMeta.sentStartIdx === sIdx &&
              this.draft.blockMeta.sentEndIdx === sIdx
            ) {
              if (this.draft.blockMeta.sentCount > 1) {
                this.selectBlockOrSentences(bIdx, { scope: "paragraph", sentStartIdx: sIdx, sentEndIdx: sIdx });
              } else {
                this.closeDraftAndRestore();
              }
              return;
            }
            if (this.draft.blockMeta.scope === "paragraph") {
              this.closeDraftAndRestore();
              return;
            }
          }
          this.selectBlockOrSentences(bIdx, { scope: "sentence", sentStartIdx: sIdx, sentEndIdx: sIdx });
          return;
        }
        if (this.recState === "idle" && this.draft?.blockMeta && this.draft.blockMeta.blockIdx === bIdx && this.draft.blockMeta.scope === "paragraph" && ev.detail < 2) {
          this.closeDraftAndRestore();
          return;
        }
        this.selectBlockOrSentences(bIdx, { scope: "paragraph" });
        return;
      }
      if (this.draft && this.recState === "idle") { this.closeDraftAndRestore(); return; }
      if (this.activeAnn) { this.activeAnn = null; this.renderOverlay(); }
      return;
    }
    if (this.activeAnn) { this.activeAnn = null; this.renderOverlay(); }
  }

  onVaKeyDown(ev) {
    if (!this.draft || ui.cmdOpen || ui.cheatOpen) return;
    const ae = document.activeElement;
    const isTypingField = ["INPUT", "TEXTAREA", "SELECT"].includes(ae?.tagName) || Boolean(ae?.isContentEditable);
    if (ev.key === "Escape") {
      if (this.recState === "recording" || this.recState === "uploading") return;
      ev.preventDefault();
      ev.stopPropagation();
      this.closeDraftAndRestore();
      return;
    }
    if (isTypingField || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (this.recState === "idle" && !ev.shiftKey && ev.key.toLowerCase() === "r" && ui.state?.reframeConfigured) {
      ev.preventDefault();
      ev.stopPropagation();
      requestReframe(this);
      return;
    }
    if (this.recState === "idle" && ev.key.toLowerCase() === "p" && this.draft?.blockMeta && this.draft.blockMeta.sentCount > 1) {
      ev.preventDefault();
      ev.stopPropagation();
      const bm = this.draft.blockMeta;
      this.selectBlockOrSentences(bm.blockIdx, {
        scope: bm.scope === "paragraph" ? "sentence" : "paragraph",
        sentStartIdx: bm.sentStartIdx,
        sentEndIdx: bm.sentEndIdx,
      });
      return;
    }
    if (this.recState === "reframe" && this.reframe?.status === "clarify") {
      const n = Number(ev.key);
      if (n >= 1 && n <= 4) {
        const nextQ = (this.reframe.questions || []).find((q) => !this.reframe.answers?.[q.id]) || this.reframe.questions?.[0];
        const opt = nextQ?.options?.[n - 1];
        if (nextQ && opt) {
          ev.preventDefault();
          chooseClarifyOption(this, nextQ.id, opt);
        }
      }
      return;
    }
    if (this.recState === "reframe" && this.reframe?.status === "variants") {
      const n = Number(ev.key);
      if (n >= 1 && n <= 3 && this.reframe.variants?.[n - 1]) {
        ev.preventDefault();
        selectReframeVariant(this, n - 1);
        return;
      }
      if (ev.key === "Enter" && !ae?.closest?.("button:not(#vaRfApply)")) {
        ev.preventDefault();
        applyActiveReframe(this);
      }
    }
  }

  renderOverlay() {
    return renderOverlay(this);
  }

  onResize() {
    return this.renderOverlay();
  }

  /** Mounts the session: listeners, the action bridge used by shortcuts, and the first overlay render. */
  attach() {
    runtime.activeVaTextNoteFlusher = this.flushVaTextNote;
    this.rootEl.addEventListener("mouseup", this.onMouseUp);
    this.rootEl.addEventListener("touchend", this.onMouseUp);
    this.rootEl.addEventListener("pointermove", this.onPointerMove);
    this.rootEl.addEventListener("click", this.onTapClick);
    document.addEventListener("selectionchange", this.onSelChange);
    document.addEventListener("keydown", this.onVaKeyDown, true);
    window.addEventListener("resize", this.onResize);
    // Clicar no quote-chip na barra lateral destaca e abre o card ancorado no texto
    document.getElementById("main")?.querySelectorAll("[data-focus-ann]").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.focusAnn;
        const ann = this.annotations.find((x) => x.id === id);
        if (!ann) return;
        if (window.innerWidth <= 900 && ui.mode === "texts" && ui.textPanelOpen) {
          ui.textPanelOpen = false;
          document.getElementById("textStageRoot")?.classList.remove("drawer-open");
        }
        this.hiAnnId = id;
        const range = vaResolveQuote(this.rootEl, ann.quote);
        if (range) {
          const rects = this.relRects(range);
          const last = rects[rects.length - 1];
          if (last) {
            this.activeAnn = { ann, anchor: { left: last.left + last.width * 0.5, top: last.top + last.height } };
            this.draft = null;
            this.renderOverlay();
            this.layerEl.querySelector(`[data-va-open="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }
      };
    });
    runtime.activeVaActionBridge = {
      hasDraft: () => Boolean(this.draft),
      reframe: () => {
        if (!ui.state?.reframeConfigured) { toast(tr("reframeIsNotConfiguredHere")); return false; }
        if (!this.draft) { toast(tr("tapASentenceFirstToOpenReframe")); return false; }
        requestReframe(this);
        return true;
      },
      openNote: () => {
        if (!this.draft) { toast(tr("clickASentenceFirstToComment")); return false; }
        this.resetVaLive();
        this.recState = "text";
        ui.vaNoteEditing = true;
        this.renderOverlay();
        document.getElementById("vaTextNote")?.focus();
        return true;
      },
      startVoice: () => {
        if (this.recState === "recording") {
          this.recObj?.stopAndSave();
          return true;
        }
        if (!this.draft) { toast(tr("selectSentenceForVoice")); return false; }
        if (this.recState === "text") {
          this.flushVaTextNote({ forceApply: true });
          this.resetVaLive();
          this.recState = "idle";
          ui.vaNoteEditing = false;
          this.renderOverlay();
        }
        document.getElementById("vaStartRec")?.click();
        return true;
      },
      jumpNote: (delta = 1) => {
        const openOrAll = this.annotations.filter((a) => a.status === "open" && a.quote?.exact);
        const list = openOrAll.length ? openOrAll : this.annotations.filter((a) => a.quote?.exact);
        if (!list.length) { toast(tr("noAnchoredNotesInThisText")); return false; }
        const idx = vaBuildTextIndex(this.rootEl);
        const resolved = list.map((ann) => {
          const range = vaResolveQuote(this.rootEl, ann.quote, idx);
          const rects = range ? this.relRects(range) : [];
          return rects.length ? { ann, top: rects[0].top, last: rects[rects.length - 1] } : null;
        }).filter(Boolean).sort((a, b) => a.top - b.top);
        if (!resolved.length) { toast(tr("noVisibleAnchoredNotes")); return false; }
        ui.textNoteCursor = (ui.textNoteCursor + delta + resolved.length) % resolved.length;
        const target = resolved[ui.textNoteCursor];
        this.hiAnnId = target.ann.id;
        this.activeAnn = { ann: target.ann, anchor: { left: target.last.left + target.last.width * 0.5, top: target.last.top + target.last.height } };
        this.draft = null;
        this.renderOverlay();
        this.layerEl.querySelector(`[data-va-open="${CSS.escape(target.ann.id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
        return true;
      },
    };
    this.renderOverlay();
    runtime.activeVaCleanup = () => {
      this.flushVaTextNote({ keepalive: true });
      if (runtime.activeVaTextNoteFlusher === this.flushVaTextNote) runtime.activeVaTextNoteFlusher = null;
      runtime.activeVaActionBridge = null;
      clearTimeout(this.selTimer);
      clearTimeout(this.hoverMoveTimer);
      this.stopRecCleanup();
      this.restoreBaseDom();
      ui.reframing = false;
      ui.vaNoteEditing = false;
      this.rootEl.removeEventListener("mouseup", this.onMouseUp);
      this.rootEl.removeEventListener("touchend", this.onMouseUp);
      this.rootEl.removeEventListener("pointermove", this.onPointerMove);
      this.rootEl.removeEventListener("click", this.onTapClick);
      document.removeEventListener("selectionchange", this.onSelChange);
      document.removeEventListener("keydown", this.onVaKeyDown, true);
      window.removeEventListener("resize", this.onResize);
    };
  }
}

/** Mount annotations on a rendered text, disposing the previous session first. */
export function attachTextVoiceAnnotations(options) {
  if (runtime.activeVaCleanup) { runtime.activeVaCleanup(); runtime.activeVaCleanup = null; }
  new TextAnnotationSession(options).attach();
}
