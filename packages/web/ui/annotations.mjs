import { applyResultState } from "../core/runtime.mjs";
import { t as tr } from "../core/i18n.mjs";
import { esc, fmtSec, mediaUrl, req, send, toast, ui } from "../core/context.mjs";
import { pushUndo } from "../core/undo.mjs";
import { ic } from "./icons.mjs";


export function annotationFrameUrl(projId, frameFile) {
  if (!projId || !frameFile) return "";
  return mediaUrl(projId, `annotations-frames/${encodeURIComponent(frameFile)}`);
}

let lightboxReturnFocus = null;
let lightboxInitialized = false;

function ensureLightboxEl() {
  let modal = document.getElementById("frameLightbox");
  if (modal) return modal;
  modal = document.createElement("div");
  modal.id = "frameLightbox";
  modal.className = "modal frame-lightbox";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.dataset.i18nAriaLabel = "fullSizeAnnotatedFrame";
  modal.setAttribute("aria-label", tr("fullSizeAnnotatedFrame"));
  modal.innerHTML = `
    <div class="flb-card">
      <div class="flb-head">
        <span id="flbTime" class="chip mono flb-time" hidden></span>
        <span class="flb-title" data-i18n="frameLabel">${tr("frameLabel")}</span>
        <span style="flex:1"></span>
        <button type="button" id="flbClose" class="icon-btn" data-i18n-title="closeEsc" title="${tr("closeEsc")}" data-i18n-aria-label="closeAnnotatedFrame" aria-label="${tr("closeAnnotatedFrame")}">${ic("x")}</button>
      </div>
      <div class="flb-stage">
        <img id="flbImg" class="flb-img" alt="${tr("frameLabel")}">
      </div>
      <div id="flbCaption" class="flb-caption" hidden></div>
    </div>
  `;
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeFrameLightbox();
  });
  modal.querySelector("#flbClose")?.addEventListener("click", () => closeFrameLightbox());
  document.body.appendChild(modal);
  return modal;
}

export function openFrameLightbox({ src = "", timeLabel = "", text = "" } = {}) {
  if (!src) return;
  const modal = ensureLightboxEl();
  lightboxReturnFocus = document.activeElement;
  const img = modal.querySelector("#flbImg");
  const timeEl = modal.querySelector("#flbTime");
  const capEl = modal.querySelector("#flbCaption");
  if (img) {
    img.src = src;
    img.alt = timeLabel ? tr("frameTime", { timeLabel }) : tr("frameLabel");
  }
  if (timeEl) {
    if (timeLabel) {
      timeEl.textContent = `@${timeLabel}`;
      timeEl.hidden = false;
    } else {
      timeEl.textContent = "";
      timeEl.hidden = true;
    }
  }
  const cleanText = String(text || "").trim();
  if (capEl) {
    if (cleanText) {
      capEl.innerHTML = esc(cleanText).replace(/\n/g, "<br>");
      capEl.hidden = false;
    } else {
      capEl.textContent = "";
      capEl.hidden = true;
    }
  }
  ui.lightboxOpen = true;
  modal.classList.add("open");
  requestAnimationFrame(() => modal.querySelector("#flbClose")?.focus?.({ preventScroll: true }));
}

export function closeFrameLightbox() {
  const modal = document.getElementById("frameLightbox");
  ui.lightboxOpen = false;
  if (modal) modal.classList.remove("open");
  const target = lightboxReturnFocus;
  lightboxReturnFocus = null;
  if (target && document.contains(target)) {
    target.focus?.({ preventScroll: true });
  }
}

export function initFrameLightbox() {
  if (lightboxInitialized) return;
  lightboxInitialized = true;
  document.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-open-frame-lightbox]");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    openFrameLightbox({
      src: btn.dataset.frameSrc || btn.querySelector("img")?.getAttribute("src") || "",
      timeLabel: btn.dataset.frameTime || "",
      text: btn.dataset.frameText || "",
    });
  });
}

export function annotationsHtml(anns, numberPins, projId = ui.projectId) {
  let pinNo = 0;
  return anns.map((a) => {
    const hasTime = a.timeSec !== null && a.timeSec !== undefined;
    const timeLabel = hasTime ? fmtSec(a.timeSec) : "";
    const where = a.pin && numberPins
      ? `<button class="link mono pin-focus-btn" type="button" data-ann-focus-pin="${esc(a.id)}" title="${tr("focusThePinOnTheStage")}">${tr("pinNumber", { icon: ic("pin"), second: ++pinNo })}</button>`
      : hasTime
        ? `<button class="link mono" type="button" data-jump="${a.timeSec}">@${timeLabel}</button>`
        : a.quote?.exact
          ? tr("passage")
          : "";
    const audioUrl = a.audioFile ? mediaUrl(projId, `annotations-audio/${encodeURIComponent(a.audioFile)}`) : "";
    const frameUrl = a.frameFile ? mediaUrl(projId, `annotations-frames/${encodeURIComponent(a.frameFile)}`) : "";
    const sourceLabel = a.frameFile ? "frame" : (a.source === "voice" ? tr("voice") : tr("text"));
    const bodyText = String(a.text || "").trim();
    return `<div class="note ${a.status === "resolved" ? "done" : ""}" data-ann-card="${esc(a.id)}">
      <div class="note-head">
        ${where ? `<span>${where}</span>` : ""}<span>${sourceLabel}</span>
        <span class="sp"></span>
        ${a.promotedToTaste ? `<span style="color:var(--green)">${tr("rule")}</span>` : `<button class="link" type="button" data-promote="${esc(a.id)}" title="${tr("makeItAPermanentRule")}" aria-label="${tr("makeItAPermanentRule")}">${ic("bookmark")}</button>`}
        ${a.status === "open" ? `<button class="link" type="button" data-resolve="${esc(a.id)}" title="${tr("resolve")}" aria-label="${tr("resolveNote")}">${ic("check")}</button>` : ""}
        <button class="link" type="button" data-del-ann="${esc(a.id)}" title="${tr("deleteNote")}" aria-label="${tr("deleteNote")}">${ic("trash")}</button>
      </div>
      ${a.quote?.exact ? `<button type="button" class="quote-chip" data-focus-ann="${esc(a.id)}">“${esc(a.quote.exact.slice(0, 110))}${a.quote.exact.length > 110 ? "…" : ""}”</button>` : ""}
      ${frameUrl ? `<button type="button" class="ann-frame-thumb" data-open-frame-lightbox="1" data-frame-src="${esc(frameUrl)}" data-frame-time="${esc(timeLabel)}" data-frame-text="${esc(bodyText)}" aria-label="${esc(tr("enlargeAnnotatedFrame", { value: timeLabel ? " " + tr("at", { timeLabel }) : "" }))}"><img loading="lazy" decoding="async" src="${esc(frameUrl)}" alt="${tr("annotatedFrame", { value: timeLabel ? ` @${esc(timeLabel)}` : "" })}"><span class="ann-frame-badge" aria-hidden="true">${ic("zoom")}<span>${tr("enlarge")}</span></span></button>` : ""}
      ${bodyText ? `<div>${esc(bodyText)}</div>` : ""}
      ${audioUrl ? `<audio controls preload="metadata" src="${audioUrl}"></audio>` : ""}
    </div>`;
  }).join("");
}

/**
 * Record an annotation change so ⌘Z reverts it, wherever the note was written.
 * @param {"design"|"reels"|"texts"} mode
 * @param {{ kind: "create", annId: string } | { kind: "edit", annId: string, prevText: string } | { kind: "delete", ann: object }} change
 * @param {{ onUndone?: () => void }} [opts] - lets a live editor resync its own state after the revert
 */
export function pushAnnotationUndo(mode, projectId, change, { onUndone } = {}) {
  const base = `/api/projects/${encodeURIComponent(projectId)}/annotations`;
  const revert = {
    create: async () => {
      const res = await req(`${base}/${encodeURIComponent(change.annId)}`, { method: "DELETE" });
      return [res, tr("undoneNoteRemoved")];
    },
    edit: async () => {
      const res = await send(`${base}/${encodeURIComponent(change.annId)}`, "PATCH", { text: change.prevText });
      return [res, tr("undoneNoteTextRestored")];
    },
    delete: async () => {
      const { ann } = change;
      const res = await send(base, "POST", {
        id: ann.id, targetType: ann.targetType, targetId: ann.targetId, bundleId: ann.bundleId, text: ann.text,
        source: ann.source, timeSec: ann.timeSec, pin: ann.pin, quote: ann.quote,
      });
      return [res, tr("undoneNoteRestored")];
    },
  }[change.kind];
  return pushUndo({
    mode,
    undo: async () => {
      const [res, message] = await revert();
      onUndone?.();
      toast(message);
      await applyResultState(res);
    },
  });
}
