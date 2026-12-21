// Sticky notes and text labels on the Spatial Canvas. Every one is a real Studio annotation.
import { fmtSec } from "../../core/context.mjs";
import { ic } from "../../ui/icons.mjs";
import { pendingNoteText } from "./actions.mjs";
import { h } from "./cards.mjs";
import { annotationFrameUrl, noteWords } from "./model.mjs";

export const NOTE_INPUT_ID = "cvNoteInput";
const PAD = 28; // vertical padding of a sticky, added to its measured content

export function createNoteView(note, ctx) {
  const meta = h("div", { class: "cv-note-meta", hidden: true });
  const frame = h("img", { class: "cv-note-frame", alt: "", draggable: "false", decoding: "async", loading: "lazy", hidden: true });
  const text = h("div", { class: "cv-note-text" });
  const body = h("div", { class: "cv-note-body" }, meta, frame, text);
  const act = (name, icon) => h("button", { type: "button", data: { noteAct: name }, html: ic(icon) });
  const resolve = act("resolve", "check"), stage = act("stage", "external"), remove = act("delete", "trash");
  const acts = h("div", { class: "cv-note-acts", "data-interactive": true }, resolve, stage, remove);
  const el = h("div", { class: "cv-node cv-note", data: { key: note.key } }, body, acts);
  let current = note, editing = null;

  acts.addEventListener("click", event => {
    const name = event.target.closest("[data-note-act]")?.dataset.noteAct;
    if (name) ctx.onNoteAct(current.key, name);
  });

  function save({ keepalive = false } = {}) {
    if (!editing) return false;
    const value = editing.input.value.replace(/\u00a0/g, " ").trim();
    if (!value) return false;
    if (!keepalive && value === (editing.inFlight ?? editing.committed)) return false;
    if (keepalive && value === editing.committed && !editing.inFlight) return false;
    const session = editing;
    const seq = ++session.seq;
    session.inFlight = value;
    Promise.resolve(session.done(value, { keepalive })).then(ok => {
      if (ok) {
        session.committed = value;
        if (session.seq === seq) session.inFlight = null;
      } else if (session.seq === seq) {
        session.inFlight = null;
      }
    });
    return true;
  }

  function finish(commit, { keepalive = false } = {}) {
    if (!editing) return;
    clearTimeout(editing.timer);
    const session = editing;
    const typed = session.input.value.replace(/\u00a0/g, " ").trim();
    if (commit) save({ keepalive });
    editing = null;
    session.input.remove();
    const shown = commit ? (typed || session.committed) : session.committed;
    text.textContent = shown;
    text.hidden = false;
    el.removeAttribute("data-editing");
    if (!shown && current.pending) session.done(null, { keepalive });
    ctx.onLayout();
  }

  return {
    el,
    get note() { return current; },
    get editing() { return Boolean(editing); },
    update(next) {
      current = next;
      const ann = next.ann;
      el.dataset.tone = next.tone;
      el.toggleAttribute("data-label", next.label);
      el.toggleAttribute("data-pending", Boolean(next.pending));
      const shown = pendingNoteText(ctx.projectId(), ann.id) ?? noteWords(ann);
      if (!editing && text.textContent !== shown) text.textContent = shown;
      text.dataset.placeholder = ctx.t(next.label ? "canvasTextPlaceholder" : "canvasNotePlaceholder");
      const quote = !next.label && ann.quote?.exact ? `“${ann.quote.exact.length > 46 ? `${ann.quote.exact.slice(0, 45)}…` : ann.quote.exact}”` : "";
      const stamp = Number.isFinite(ann.timeSec) ? `@${fmtSec(ann.timeSec)}` : "";
      const label = [stamp, quote].filter(Boolean).join(" · ");
      meta.hidden = !label;
      if (meta.textContent !== label) meta.textContent = label;
      const src = annotationFrameUrl(ctx.projectId(), ann.frameFile);
      frame.hidden = !src;
      if (src && frame.getAttribute("src") !== `${src}?v=${encodeURIComponent(ann.updatedAt || "")}`) {
        frame.setAttribute("src", `${src}?v=${encodeURIComponent(ann.updatedAt || "")}`);
      }
      for (const [button, key] of [[resolve, "resolve"], [stage, "canvasOpenInStage"], [remove, "delete"]]) {
        button.setAttribute("aria-label", ctx.t(key));
        button.setAttribute("title", ctx.t(key));
      }
      stage.hidden = !next.target;
      acts.hidden = Boolean(next.pending);
    },
    width(w) { el.style.width = `${w}px`; },
    minHeight(value) { el.style.minHeight = value ? `${value}px` : ""; },
    /** Natural height of the content, whatever min-height the note currently has. */
    measure() { return current.label ? body.offsetHeight : body.offsetHeight + PAD; },
    // Escape drops the unsaved draft. Earlier autosaves remain available through Undo.
    startEdit(done, { onInput } = {}) {
      if (editing) return;
      const input = h("textarea", { id: NOTE_INPUT_ID, class: "cv-note-input", rows: "1", spellcheck: "false", "aria-label": ctx.t(current.label ? "canvasTextPlaceholder" : "canvasNotePlaceholder") });
      input.value = noteWords(current.ann);
      input.placeholder = text.dataset.placeholder || "";
      editing = { input, done, committed: input.value, inFlight: null, seq: 0, timer: 0 };
      text.hidden = true;
      body.append(input);
      el.toggleAttribute("data-editing", true);
      const grow = () => {
        input.style.height = "auto";
        input.style.height = `${input.scrollHeight}px`;
        onInput?.();
      };
      input.addEventListener("input", () => {
        grow();
        clearTimeout(editing.timer);
        editing.timer = setTimeout(save, 350);
      });
      input.addEventListener("keydown", event => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          finish(true);
        }
      });
      input.addEventListener("blur", () => finish(true));
      for (const type of ["pointerdown", "wheel"]) input.addEventListener(type, event => event.stopPropagation());
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
      grow();
    },
    stopEdit(commit = true, opts = {}) { finish(commit, opts); },
  };
}
