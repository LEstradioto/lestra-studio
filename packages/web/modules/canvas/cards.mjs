// Artifact cards for the Spatial Canvas: curtain compare, image, HTML preview, playable video and copy.
// Each card is laid out at a fixed base width and scaled to its node, so resizing never reflows it.
import { ICONS, ic } from "../../ui/icons.mjs";
import { containRect, strokeSvg } from "../../ui/strokes.mjs";
import { CARD_W } from "./model.mjs";

const HEAD_H = 52;
const MAX_BLOCKS = 9;
const ratios = new Map(); // media url -> height / width, so a re-created card opens at its final size
const clampRatio = ratio => Math.min(1.3, Math.max(0.45, ratio));

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") el.className = value;
    else if (key === "data") Object.assign(el.dataset, value);
    else if (key === "html") el.innerHTML = value;
    else if (value !== false && value != null) el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.filter(child => child != null));
  return el;
}

const setText = (el, value) => { if (el.textContent !== value) el.textContent = value; };
const setAttr = (el, name, value) => { if (el.getAttribute(name) !== value) el.setAttribute(name, value); };

export function timecode(sec, fps = 30) {
  const base = Math.max(1, Math.round(fps));
  const frames = Math.max(0, Math.round((Number(sec) || 0) * fps));
  const whole = Math.floor(frames / base);
  const pad = n => String(n).padStart(2, "0");
  return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}:${pad(frames % base)}`;
}

function frame(card, ctx) {
  const key = card.key;
  const baseW = CARD_W[card.cluster];
  const unread = h("span", { class: "cv-unread", hidden: true });
  const title = h("span", { class: "cv-card-title" });
  const eyebrow = h("span", { class: "cv-card-eyebrow" });
  const notes = h("span", { class: "cv-chip cv-notes-chip", hidden: true });
  const approve = h("button", { type: "button", data: { decide: "approved" } });
  const adjust = h("button", { type: "button", data: { decide: "adjust" } });
  const decide = h("div", { class: "cv-decide", role: "group", "data-interactive": true }, approve, adjust);
  const open = h("button", { class: "cv-open", type: "button", "data-interactive": true, data: { openStage: "" }, html: ic("external") });
  decide.addEventListener("click", event => {
    const status = event.target.closest("[data-decide]")?.dataset.decide;
    if (status) ctx.onDecide(key, decide.dataset.status === status ? "" : status);
  });
  open.addEventListener("click", () => ctx.onOpenStage(key));
  const inner = h("div", { class: "cv-card-inner" },
    h("header", { class: "cv-card-head" }, unread, h("div", { class: "cv-card-titles" }, title, eyebrow), notes, decide, open));
  inner.style.width = `${baseW}px`;
  const el = h("div", { class: `cv-node cv-card cv-card-${card.kind}`, data: { key, cluster: card.cluster } }, inner);
  return {
    el, inner, baseW,
    head(next) {
      setText(title, next.title);
      setText(eyebrow, next.displayedVariant ? `${next.displayedVariant} · ${next.eyebrow}` : next.eyebrow);
      eyebrow.hidden = !next.eyebrow;
      unread.hidden = !next.unread;
      setAttr(unread, "title", ctx.t("canvasUpdated"));
      approve.innerHTML = `${ic("check")}<span>${ctx.t("approve")}</span>`;
      adjust.innerHTML = `${ic("pencil")}<span>${ctx.t("adjust")}</span>`;
      if (next.status) decide.dataset.status = next.status;
      else delete decide.dataset.status;
      el.dataset.status = next.status || "";
      approve.setAttribute("aria-pressed", String(next.status === "approved"));
      adjust.setAttribute("aria-pressed", String(next.status === "adjust"));
      notes.hidden = !next.notes;
      notes.innerHTML = next.notes ? `${ic("message")}<span>${next.notes}</span>` : "";
      setAttr(notes, "title", ctx.t("canvasOpenNotes", { count: next.notes }));
      setAttr(open, "aria-label", ctx.t("canvasOpenInStage"));
      setAttr(open, "title", ctx.t("canvasOpenInStage"));
    },
    scale(k) { inner.style.transform = k === 1 ? "" : `scale(${k})`; },
  };
}

function stage(kind, ratio, baseW) {
  const el = h("div", { class: `cv-stage ${kind}` });
  el.style.height = `${Math.round(baseW * ratio)}px`;
  return el;
}

// The stage follows the image's own shape (clamped), measured once per media file.
function trackRatio(media, view, baseW, ctx, event, read) {
  media.addEventListener(event, () => {
    const [w, hgt] = read();
    if (!w || !hgt) return;
    const ratio = clampRatio(hgt / w);
    const src = media.dataset.src || "";
    if (ratios.get(src) === ratio) return;
    ratios.set(src, ratio);
    view.style.height = `${Math.round(baseW * ratio)}px`;
    ctx.onLayout();
  });
}

function setMedia(media, url, view, baseW) {
  if ((media.dataset.src || "") === url) return;
  media.dataset.src = url;
  if (url) media.setAttribute("src", url);
  else media.removeAttribute("src");
  if (ratios.has(url)) view.style.height = `${Math.round(baseW * ratios.get(url))}px`;
}

function image() {
  return h("img", { alt: "", draggable: "false", decoding: "async", loading: "lazy" });
}

function compareCard(card, ctx) {
  const base = frame(card, ctx);
  const before = image(), after = image();
  before.className = "before";
  after.className = "after";
  const tagL = h("span", { class: "cv-tag l" }), tagR = h("span", { class: "cv-tag r" });
  const curtain = h("div", { class: "cv-curtain", "data-interactive": true, role: "slider", tabindex: "0", "aria-valuemin": "0", "aria-valuemax": "100" },
    h("span", { class: "cv-knob", html: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/></svg>` }));
  const view = stage("compare", 0.625, base.baseW);
  view.append(before, after, tagL, tagR, curtain);
  base.inner.append(view);
  trackRatio(after, view, base.baseW, ctx, "load", () => [after.naturalWidth, after.naturalHeight]);
  let dragging = false, split = 0.5;
  const show = value => {
    split = Math.min(0.98, Math.max(0.02, value));
    view.style.setProperty("--split", `${split * 100}%`);
    curtain.setAttribute("aria-valuenow", String(Math.round(split * 100)));
  };
  const fromPointer = event => {
    const box = view.getBoundingClientRect();
    show((event.clientX - box.left) / box.width);
  };
  curtain.addEventListener("pointerdown", event => {
    dragging = true;
    try { curtain.setPointerCapture(event.pointerId); } catch { /* synthetic pointers cannot be captured */ }
    fromPointer(event);
  });
  curtain.addEventListener("pointermove", event => dragging && fromPointer(event));
  for (const type of ["pointerup", "pointercancel"]) curtain.addEventListener(type, () => { dragging = false; });
  curtain.addEventListener("keydown", event => {
    const step = { ArrowLeft: -0.04, ArrowRight: 0.04 }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    show(split + step);
  });
  show(0.5);
  return {
    ...base,
    update(next) {
      base.head(next);
      setMedia(before, next.before, view, base.baseW);
      setMedia(after, next.after, view, base.baseW);
      setText(tagL, next.round > 1 ? `${ctx.t("before")} · r${next.round - 1}` : ctx.t("before"));
      setText(tagR, next.round > 1 ? `${ctx.t("after")} · r${next.round}` : ctx.t("after"));
      setAttr(curtain, "aria-label", ctx.t("canvasCompareSlider"));
    },
  };
}

// Single images and HTML previews. A preview never mounts its iframe here: it opens in Stage.
function imageCard(card, ctx) {
  const base = frame(card, ctx);
  const img = image();
  const chip = h("span", { class: "cv-tag l", hidden: true });
  const view = stage(card.kind, 0.625, base.baseW);
  view.append(img, chip);
  let launch = null;
  if (card.kind === "html") {
    launch = h("button", { class: "cv-launch", type: "button", "data-interactive": true, data: { openStage: "interactive" } });
    launch.addEventListener("click", () => ctx.onOpenStage(card.key, { interactive: true }));
    view.append(launch);
  }
  base.inner.append(view);
  trackRatio(img, view, base.baseW, ctx, "load", () => [img.naturalWidth, img.naturalHeight]);
  return {
    ...base,
    update(next) {
      base.head(next);
      setMedia(img, next.after || next.before, view, base.baseW);
      view.toggleAttribute("data-empty", !(next.after || next.before));
      const label = next.kind === "html" ? ctx.t("interactive") : next.variants > 1 ? ctx.t("canvasVariants", { count: next.variants }) : "";
      chip.hidden = !label;
      setText(chip, label);
      if (launch) launch.innerHTML = `${ic("code")}<span>${ctx.t("canvasOpenInteractive")}</span>`;
    },
  };
}

function videoCard(card, ctx) {
  const base = frame(card, ctx);
  const video = h("video", { playsinline: true, preload: "metadata", "webkit-playsinline": true });
  const ink = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  ink.setAttribute("class", "cv-frame-ink");
  ink.setAttribute("aria-hidden", "true");
  const bigplay = h("button", { class: "cv-bigplay", type: "button", "data-interactive": true, html: `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS.play}</svg>` });
  const empty = h("p", { class: "cv-empty", hidden: true });
  const view = stage("video", 0.5625, base.baseW);
  view.append(video, ink, bigplay, empty);
  const toggle = h("button", { class: "cv-vplay", type: "button", html: `<svg class="i i-play" viewBox="0 0 24 24" aria-hidden="true">${ICONS.play}</svg><svg class="i i-pause" viewBox="0 0 24 24" aria-hidden="true">${ICONS.pause}</svg>` });
  const fill = h("div", { class: "fill" }), thumb = h("div", { class: "thumb" }), ticks = h("div", { class: "ticks" });
  const scrub = h("div", { class: "cv-scrub", role: "slider", tabindex: "0", "aria-valuemin": "0" }, fill, ticks, thumb);
  const tc = h("span", { class: "cv-tc" }, "00:00:00");
  base.inner.append(view, h("div", { class: "cv-vbar", "data-interactive": true }, toggle, scrub, tc));
  trackRatio(video, view, base.baseW, ctx, "loadedmetadata", () => [video.videoWidth, video.videoHeight]);
  let fps = 30, duration = 0, scrubbing = false, frames = [], frameKey = "", shown = "";

  const length = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration || 1);
  const mediaBox = () => containRect(view.offsetWidth, view.offsetHeight, video.videoWidth, video.videoHeight);
  function paintInk(now) {
    const box = mediaBox();
    const live = box ? frames.filter(note => Math.abs(note.t - now) < 0.3) : [];
    const key = `${live.map(note => note.id + ":" + note.strokes.length).join(",")}|${box?.w}x${box?.h}`;
    if (key === shown) return;
    shown = key;
    if (!live.length) return ink.replaceChildren();
    ink.setAttribute("viewBox", `0 0 ${view.offsetWidth} ${view.offsetHeight}`);
    ink.innerHTML = `<g transform="translate(${box.x} ${box.y})">${live.flatMap(note => note.strokes.map(stroke => strokeSvg(stroke, box.w, box.h))).join("")}</g>`;
  }
  function paint() {
    const now = video.currentTime || 0, ratio = Math.min(1, now / length());
    fill.style.width = `${ratio * 100}%`;
    thumb.style.left = `${ratio * 100}%`;
    setText(tc, timecode(now, fps));
    scrub.setAttribute("aria-valuenow", now.toFixed(2));
    paintInk(now);
  }
  function loop() {
    paint();
    if (video.paused || video.ended || !video.isConnected) return;
    if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(loop);
    else requestAnimationFrame(loop);
  }
  const flip = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  bigplay.addEventListener("click", flip);
  toggle.addEventListener("click", flip);
  // The large play button is an invitation. Once the clip was played or scrubbed it stays out of the frame.
  const touched = () => base.el.toggleAttribute("data-touched", true);
  video.addEventListener("play", () => {
    touched();
    base.el.toggleAttribute("data-playing", true);
    setAttr(toggle, "aria-label", ctx.t("pause"));
    loop();
  });
  video.addEventListener("pause", () => {
    base.el.toggleAttribute("data-playing", false);
    setAttr(toggle, "aria-label", ctx.t("play"));
    paint();
  });
  for (const type of ["seeked", "timeupdate", "loadedmetadata"]) video.addEventListener(type, paint);

  const seekTo = event => {
    const box = scrub.getBoundingClientRect();
    video.currentTime = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * length();
    paint();
  };
  scrub.addEventListener("pointerdown", event => {
    const tick = event.target.closest(".tick");
    touched();
    if (tick) {
      video.pause();
      video.currentTime = Number(tick.dataset.t);
      return;
    }
    scrubbing = true;
    try { scrub.setPointerCapture(event.pointerId); } catch { /* synthetic pointers cannot be captured */ }
    seekTo(event);
  });
  scrub.addEventListener("pointermove", event => scrubbing && seekTo(event));
  for (const type of ["pointerup", "pointercancel"]) scrub.addEventListener(type, () => { scrubbing = false; });
  scrub.addEventListener("keydown", event => {
    const step = { ArrowLeft: -1 / fps, ArrowRight: 1 / fps }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    video.pause();
    video.currentTime = Math.min(length(), Math.max(0, video.currentTime + step));
  });

  return {
    ...base,
    video,
    update(next) {
      base.head(next);
      fps = next.fps;
      duration = next.duration;
      scrub.setAttribute("aria-valuemax", String(length()));
      setAttr(scrub, "aria-label", ctx.t("canvasScrub"));
      setMedia(video, next.src, view, base.baseW);
      if (next.poster && video.getAttribute("poster") !== next.poster) video.setAttribute("poster", next.poster);
      base.el.toggleAttribute("data-empty", !next.src);
      empty.hidden = Boolean(next.src);
      setText(empty, ctx.t("canvasNoDraft"));
      setAttr(toggle, "aria-label", ctx.t(video.paused ? "play" : "pause"));
      setAttr(bigplay, "aria-label", ctx.t("play"));
    },
    // Timeline dots and replayed shapes for every note pinned to a frame.
    setFrames(list) {
      const key = JSON.stringify(list.map(note => [note.id, note.t, note.strokes.length, note.tone]));
      if (key === frameKey) return;
      frameKey = key;
      frames = list;
      shown = "";
      ticks.replaceChildren(...list.map(note => {
        const tick = h("span", { class: "tick", data: { t: String(note.t), tone: note.tone }, title: timecode(note.t, fps) });
        tick.style.left = `${Math.min(1, note.t / length()) * 100}%`;
        return tick;
      }));
      paint();
    },
    // Where the picture sits inside the card, in base (unscaled) card pixels.
    mediaBox() {
      const box = video.videoWidth ? mediaBox() : null;
      return box ? { x: box.x, y: box.y + HEAD_H, w: box.w, h: box.h } : null;
    },
  };
}

// Inline Markdown as text nodes only: **bold**, *italic*, `code`. Returns the plain pieces too.
function inline(el, source) {
  const pieces = [];
  for (const piece of source.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/)) {
    if (!piece) continue;
    const bold = /^\*\*[^*]+\*\*$/.test(piece), code = /^`[^`]+`$/.test(piece), italic = !bold && /^\*[^*]+\*$/.test(piece);
    const text = bold ? piece.slice(2, -2) : code || italic ? piece.slice(1, -1) : piece;
    el.append(bold ? h("strong", {}, text) : code ? h("code", {}, text) : italic ? h("em", {}, text) : text);
    pieces.push({ text, plain: !bold && !code && !italic });
  }
  return pieces;
}

function parseBlocks(body) {
  const blocks = [];
  for (const chunk of body.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const text = chunk.trim();
    if (!text) continue;
    const heading = /^(#{1,3})\s+(.*)$/s.exec(text);
    if (heading) blocks.push({ tag: "h3", text: heading[2] });
    else if (/^\s*(?:[-*]|\d+[.)])\s+/.test(text)) {
      for (const line of text.split("\n")) blocks.push({ tag: "p", list: true, text: line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "") });
    } else blocks.push({ tag: "p", text: text.replace(/^>\s?/gm, "") });
  }
  return blocks;
}

// The passage a paragraph sticky anchors to: one line of running text Stage can find again.
function quoteFor(pieces) {
  const whole = pieces.map(piece => piece.text).join("");
  const marked = pieces.some(piece => !piece.plain);
  const longest = pieces.filter(piece => piece.plain).sort((a, b) => b.text.length - a.text.length)[0]?.text || "";
  let exact = (marked && longest.trim().length >= 12 ? longest : whole).split("\n")[0].trim();
  if (exact.length > 220) {
    const cut = exact.slice(0, 220);
    exact = cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, cut.lastIndexOf(" "))).trim() || cut;
  }
  return exact;
}

function copyCard(card, ctx) {
  const base = frame(card, ctx);
  const body = h("div", { class: "cv-copy" });
  base.inner.append(body);
  let rendered = null, paragraphs = [];
  function render(markdown) {
    const blocks = parseBlocks(markdown);
    paragraphs = [];
    let before = "";
    body.replaceChildren(...blocks.slice(0, MAX_BLOCKS).map(block => {
      const el = h(block.tag, block.list ? { class: "li" } : {});
      const pieces = inline(el, block.text);
      const text = pieces.map(piece => piece.text).join("");
      if (block.tag === "p") {
        const index = paragraphs.length;
        const add = h("button", { class: "cv-add-note", type: "button", "data-interactive": true, "data-va-ui": "true" }, ctx.t("canvasAddSticky"));
        add.addEventListener("click", () => ctx.onAddNote(card.key, index));
        el.dataset.part = String(index);
        el.append(add);
        paragraphs.push({ el, text, exact: quoteFor(pieces), prefix: before.slice(-32) });
      }
      before += `${text}\n`;
      return el;
    }));
    paragraphs.forEach((p, index) => {
      const next = paragraphs[index + 1]?.text || "";
      const rest = p.text.slice(p.text.indexOf(p.exact) + p.exact.length);
      p.suffix = (rest || `\n${next}`).slice(0, 32);
    });
    if (blocks.length > MAX_BLOCKS) {
      const more = h("button", { class: "cv-more", type: "button", "data-interactive": true }, ctx.t("canvasReadAll"));
      more.addEventListener("click", () => ctx.onOpenStage(card.key));
      body.append(more);
    }
  }
  return {
    ...base,
    update(next) {
      base.head(next);
      const key = `${ctx.lang()}\n${next.body}`;
      if (key === rendered) return;
      rendered = key;
      render(next.body);
    },
    quote(index) {
      const p = paragraphs[index];
      return p ? { exact: p.exact, prefix: p.prefix, suffix: p.suffix } : null;
    },
    // The paragraph a quote anchor points at, or -1 when the passage is not on this card.
    paragraphFor(quote) {
      const exact = String(quote?.exact || "").trim();
      if (!exact) return -1;
      const hits = paragraphs.map((p, index) => (p.text.includes(exact) ? index : -1)).filter(index => index >= 0);
      if (hits.length < 2) return hits[0] ?? -1;
      const prefix = String(quote.prefix || "").trim().slice(-12);
      return hits.find(index => prefix && (paragraphs[index].text.includes(prefix) || paragraphs[index].prefix.includes(prefix))) ?? hits[0];
    },
    // Tints the paragraphs that a sticky points at.
    setLinks(links) {
      paragraphs.forEach((p, index) => {
        const tone = links.get(index);
        if (tone) p.el.dataset.link = tone;
        else delete p.el.dataset.link;
      });
    },
    partPoint(index, left) {
      const p = paragraphs[index]?.el;
      return p ? { x: left ? p.offsetLeft - 6 : p.offsetLeft + p.offsetWidth + 6, y: p.offsetTop + p.offsetHeight / 2 } : null;
    },
  };
}

const FACTORY = { compare: compareCard, image: imageCard, html: imageCard, video: videoCard, copy: copyCard };
export const createCard = (card, ctx) => FACTORY[card.kind](card, ctx);
