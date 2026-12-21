import { formatDate, t as tr, tCount as trCount } from "../../core/i18n.mjs";
// Markup for the video review surfaces: revision pills, the bar under the player, threaded notes, composer,
// transcript and the final delivery view. Each one renders only when its data exists.
import { apiUrl, esc, formatBytes, mediaUrl } from "../../core/context.mjs";
import { ic } from "../../ui/icons.mjs";
import { isReelDrawing, shapesPillHtml } from "./inline-draw.mjs";
import { isReelNoteGeneral, reelLiveNote } from "./live-note.mjs";
import {
  activeVersion, canShowDelivery, fmtTimecode, matchesVersionFilter, reelFps, reelReview, reelVersions,
} from "./review-state.mjs";

const DEFAULT_FRAME_TEXT = /^Frame anotado(?: @[\d:]+)?$/;

export function versionBarHtml(reel) {
  const versions = reelVersions(reel);
  if (versions.length < 2 || reelReview.deliveryOpen) return "";
  const current = activeVersion(reel);
  return `<div class="reel-ver-bar" id="reelVersionBar" role="radiogroup" aria-label="${tr("revisions")}">${versions.map((v) => {
    const on = current?.version === v.version;
    const tip = [v.label, v.note].filter(Boolean).join(" · ") || `v${v.version}`;
    return `<button type="button" class="rcb-btn rv-btn mono ${on ? "on" : ""}" role="radio" aria-checked="${on}" data-reel-version="${v.version}" title="${esc(tip)}" aria-label="${esc(`v${v.version} · ${tip}`)}">v${v.version}</button>`;
  }).join("")}</div>`;
}

/** One quiet pill on the review stage; inside the delivery view it becomes the way back. */
export function deliveryToggleHtml(reel) {
  if (!canShowDelivery(reel)) return "";
  if (!reelReview.deliveryOpen) {
    return `<div class="reel-ver-bar reel-delivery-toggle" id="reelDeliveryToggle"><button type="button" class="rcb-btn" aria-pressed="false" data-reel-delivery="1">${ic("download")}<span>${tr("finalDelivery")}</span></button></div>`;
  }
  return `<div class="reel-ver-bar reel-delivery-toggle" id="reelDeliveryToggle" role="radiogroup" aria-label="${tr("finalDelivery")}">
    <button type="button" class="rcb-btn" role="radio" aria-checked="false" data-reel-delivery="0">${tr("reviewView")}</button>
    <button type="button" class="rcb-btn on" role="radio" aria-checked="true" data-reel-delivery="1">${ic("download")}<span>${tr("finalDelivery")}</span></button>
  </div>`;
}

/**
 * The one bar under the player: timecode, a strip with a dot per open note (and per diff peak while
 * comparing), then Draw, Note and the time link.
 */
export function quickBarHtml(reel, { notes = [], peaks = [], duration = 0 } = {}) {
  const fps = reelFps(reel);
  const at = (t) => (duration > 0 ? ` style="left:${(Math.max(0, Math.min(1, t / duration)) * 100).toFixed(3)}%"` : "");
  const dots = notes.map((note) => {
    const timecode = fmtTimecode(note.timeSec, note.timecodeFps || fps);
    const snippet = noteBody(note).slice(0, 80);
    const tip = snippet ? `@${timecode} · ${snippet}` : `@${timecode}`;
    return `<button type="button" class="rq-dot" data-jump="${note.timeSec}" data-note="${esc(note.id)}"${at(note.timeSec)} data-tip="${esc(tip)}" aria-label="${esc(tip)}"></button>`;
  }).join("");
  const peakDots = peaks.map((peak) => `<button type="button" class="rq-dot is-peak reel-peak-chip" data-jump="${esc(peak.t)}"${at(peak.t)} data-tip="${esc(peak.tip)}" aria-label="${esc(peak.tip)}"></button>`).join("");
  return `<div class="reel-qbar" id="reelQuickBar" role="toolbar" aria-label="${tr("playerQuickActions")}" ${isReelDrawing() ? "hidden" : ""}>
    <span class="rq-tc mono" id="reelQuickTc" title="${tr("frameTimecodeHint", { fps })}">${fmtTimecode(0, fps)}</span>
    <div class="rq-strip" id="reelTimesRow" data-duration="${esc(duration || "")}" aria-label="${tr("noteMarkers")}"><span class="rq-track" aria-hidden="true"></span><span class="rq-head" id="reelStripHead" aria-hidden="true"></span>${peakDots}${dots}</div>
    <button type="button" class="rq-btn" id="btnReelQuickDraw" title="${tr("drawHint")}">${ic("pencil")}<span class="rq-wide">${tr("draw")}</span></button>
    <button type="button" class="rq-btn" id="btnReelCommentAt" title="${tr("commentAtHint")}">${ic("plus")}<span class="rq-wide">${tr("noteAction")}</span></button>
    <button type="button" class="rq-btn rq-icon" id="btnReelCopyTimeLink" title="${tr("copyTimeLinkHint")}" aria-label="${tr("copyTimeLink")}">${ic("link")}</button>
  </div>`;
}

/** Note text without the placeholder the server stores for a drawing posted with no words. */
function noteBody(note) {
  const text = String(note.text || "").trim();
  return (note.frameFile || note.frameImagePath) && DEFAULT_FRAME_TEXT.test(text) ? "" : text;
}

function replyHtml(reply) {
  const who = reply.author || tr("you");
  return `<div class="rn-reply" data-ann-card="${esc(reply.id)}" data-reply-of="${esc(reply.parentId)}" title="${esc(formatDate(reply.createdAt))}">
    <div class="rn-reply-body"><b>${esc(who)}</b>${esc(reply.text)}</div>
    <button class="link rn-act" type="button" data-del-ann="${esc(reply.id)}" title="${tr("deleteNote")}" aria-label="${tr("deleteNote")}">${ic("trash")}</button>
  </div>`;
}

function noteCardHtml({ note, replies }, { projId, fps, showVersion }) {
  const hasTime = note.timeSec !== null && note.timeSec !== undefined;
  const timecode = hasTime ? fmtTimecode(note.timeSec, note.timecodeFps || fps) : "";
  const who = note.author || "";
  const body = noteBody(note);
  const frameUrl = note.frameFile ? mediaUrl(projId, `annotations-frames/${encodeURIComponent(note.frameFile)}`) : "";
  const audioUrl = note.audioFile ? mediaUrl(projId, `annotations-audio/${encodeURIComponent(note.audioFile)}`) : "";
  const resolved = note.status === "resolved";
  const editing = reelLiveNote.annId === note.id;
  const replying = reelReview.replyTo === note.id;
  // Secondary facts ride in the tooltip, so the list reads as timecode and words.
  const meta = [who || tr("you"), formatDate(note.createdAt), note.source === "voice" ? tr("voice") : "", showVersion && note.reelVersion ? `v${note.reelVersion}` : ""].filter(Boolean).join(" · ");
  return `<div class="note rnote ${editing ? "editing " : ""}${resolved ? "is-resolved" : ""}" data-reel-edit="${esc(note.id)}" data-ann-card="${esc(note.id)}">
    <div class="note-head rn-head" title="${esc(meta)}">
      ${hasTime ? `<button class="link mono rn-tc" type="button" data-jump="${note.timeSec}" title="${tr("goToTime", { value: timecode })}">@${timecode}</button>` : `<span class="rn-general">${tr("generalNote")}</span>`}
      ${shapesPillHtml(note)}
      ${who ? `<span class="rn-who">${esc(who)}</span>` : ""}
      <span class="sp"></span>
      <span class="rn-acts">
        ${replying ? "" : `<button class="link rn-act rn-reply-btn" type="button" data-reply="${esc(note.id)}" title="${tr("reply")}" aria-label="${tr("reply")}">${ic("reply")}</button>`}
        ${note.promotedToTaste ? `<span class="rn-rule">${tr("rule")}</span>` : `<button class="link rn-act" type="button" data-promote="${esc(note.id)}" title="${tr("makeItAPermanentRule")}" aria-label="${tr("makeItAPermanentRule")}">${ic("bookmark")}</button>`}
        ${resolved
          ? `<button class="link rn-act rn-reopen" type="button" data-reopen="${esc(note.id)}" title="${tr("reopen")}" aria-label="${tr("reopen")}">${ic("undo")}</button>`
          : `<button class="link rn-act" type="button" data-resolve="${esc(note.id)}" title="${tr("resolve")}" aria-label="${tr("resolveNote")}">${ic("check")}</button>`}
        <button class="link rn-act" type="button" data-del-ann="${esc(note.id)}" title="${tr("deleteNote")}" aria-label="${tr("deleteNote")}">${ic("trash")}</button>
      </span>
    </div>
    ${note.quote?.exact ? `<button type="button" class="quote-chip" data-focus-ann="${esc(note.id)}">“${esc(note.quote.exact.slice(0, 110))}${note.quote.exact.length > 110 ? "…" : ""}”</button>` : ""}
    ${body ? `<div class="note-body">${esc(body)}</div>` : ""}
    ${frameUrl ? `<button type="button" class="ann-frame-thumb" data-open-frame-lightbox="1" data-frame-src="${esc(frameUrl)}" data-frame-time="${esc(timecode)}" data-frame-text="${esc(body)}" aria-label="${esc(tr("enlargeAnnotatedFrame", { value: timecode ? " " + tr("at", { timeLabel: timecode }) : "" }))}"><img loading="lazy" decoding="async" src="${esc(frameUrl)}" alt="${tr("annotatedFrame", { value: timecode ? ` @${esc(timecode)}` : "" })}"></button>` : ""}
    ${audioUrl ? `<audio controls preload="metadata" src="${audioUrl}"></audio>` : ""}
    ${replies.length ? `<div class="rn-replies">${replies.map((reply) => replyHtml(reply)).join("")}</div>` : ""}
    ${replying ? `<div class="rn-reply-form">
      <textarea id="reelReplyInput" class="field" rows="2" data-item-key="${esc(`reply::${note.id}`)}" placeholder="${tr("replyPlaceholder")}" aria-label="${tr("replyPlaceholder")}"></textarea>
      <div class="rn-reply-actions"><button type="button" class="btn" data-reply-cancel="1">${tr("cancel")}</button><button type="button" class="btn primary" data-reply-send="${esc(note.id)}">${tr("reply")}</button></div>
    </div>` : ""}
  </div>`;
}

/** Counts for the Open | Resolved filter, already narrowed by the version filter. */
export function noteCounts(threads) {
  const scoped = threads.filter(({ note }) => matchesVersionFilter(note));
  return {
    open: scoped.filter(({ note }) => note.status !== "resolved").length,
    resolved: scoped.filter(({ note }) => note.status === "resolved").length,
  };
}

export function notesPanelHtml(proj, reel, threads) {
  const versions = reelVersions(reel);
  const counts = noteCounts(threads);
  const filter = reelReview.noteFilter;
  const visible = threads.filter(({ note }) => matchesVersionFilter(note) && (filter === "resolved") === (note.status === "resolved"));
  const options = [["all", tr("allShort")], ...versions.slice().reverse().map((v) => [String(v.version), `v${v.version}`])];
  const context = { projId: proj.id, fps: reelFps(reel), showVersion: versions.length > 1 };
  return `<div class="rn-filter" id="reelNotesFilter">
      <div class="rn-seg" role="radiogroup" aria-label="${tr("noteFilter")}">
        <button type="button" role="radio" aria-checked="${filter === "open"}" class="${filter === "open" ? "on" : ""}" data-note-filter="open">${tr("openNotes")} <span class="mono">${counts.open}</span></button>
        <button type="button" role="radio" aria-checked="${filter === "resolved"}" class="${filter === "resolved" ? "on" : ""}" data-note-filter="resolved">${tr("resolvedNotes")} <span class="mono">${counts.resolved}</span></button>
      </div>
      ${versions.length > 1 ? `<label class="rn-version"><span class="sr-only">${tr("versionFilter")}</span><select id="reelVersionFilter" aria-label="${tr("versionFilter")}">${options.map(([value, label]) => `<option value="${value}" ${String(reelReview.versionFilter) === value ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>${ic("chevronDown")}</label>` : ""}
    </div>
    ${visible.length
      ? `<div class="rn-list" id="reelNotesList">${visible.map((thread) => noteCardHtml(thread, context)).join("")}</div>`
      : `<div class="rn-empty" id="reelNotesEmpty"><b>${tr(filter === "open" ? "noOpenNotes" : "noResolvedNotes")}</b><span>${tr(filter === "open" ? "noOpenNotesHint" : "noResolvedNotesHint")}</span></div>`}`;
}

/** Note composer pinned to the bottom of the panel: time mode, two lines of text, then draw, voice and Post. */
export function composerHtml({ proj, reel, liveVal, hasVideo }) {
  const key = `${proj.id}::${reel.id}`;
  const general = isReelNoteGeneral();
  const drawing = isReelDrawing();
  const pinned = reelLiveNote.timeSec !== null && reelLiveNote.timeSec !== undefined ? reelLiveNote.timeSec : 0;
  return `<div class="reel-composer ${drawing ? "is-drawing" : ""}" id="reelComposer">
    <div class="rc-head">
      <div class="rc-mode" role="group" aria-label="${tr("noteTimeMode")}">
        <button type="button" id="btnReelNoteGeneral" class="${general ? "on" : ""}" aria-pressed="${general}" title="${tr("generalNoteHint")}">${tr("generalShort")}</button>
        <button type="button" id="btnReelNoteTime" class="rc-time ${general ? "" : "on"}" aria-pressed="${!general}" ${hasVideo ? "" : "disabled"} title="${tr(general ? "addTimeHint" : "retimeHint")}"><span class="mono" id="reelLiveTime">${general ? tr("addTime") : `@${fmtTimecode(pinned, reelFps(reel))}`}</span></button>
      </div>
      <span class="sp"></span>
      <span id="reelSaveState" class="save-state ${reelLiveNote.created ? "saved" : ""}" aria-live="polite">${reelLiveNote.created ? tr("saved") : ""}</span>
    </div>
    <textarea id="reelNoteInput" rows="2" data-item-key="${esc(key)}" data-draft-key="${esc(`reel:${key}`)}" class="field" placeholder="${tr("addANote")}" aria-label="${tr("addANote")}" title="${tr("writeOrDictateGSavesAsYou")}">${esc(liveVal)}</textarea>
    <div class="rc-actions">
      ${hasVideo ? `<button type="button" id="btnReelDrawToggle" class="rc-btn ${drawing ? "on" : ""}" aria-pressed="${drawing}" title="${tr("drawHint")}" aria-label="${tr("drawHint")}">${ic("pencil")}</button>` : ""}
      <button id="btnDictateReelNote" class="rc-btn voice-inline" type="button" title="${tr("recordOrStopAVoiceNoteG")}" aria-label="${tr("recordOrStopAVoiceNoteG")}">${ic("mic")}</button>
      ${hasVideo ? `<button id="btnReelAnnotateFrame" class="rc-btn rc-btn-quiet" type="button" title="${tr("annotateFrameHint")}" aria-label="${tr("annotateFrame")}">${ic("maximize")}</button>` : ""}
      <span class="sp"></span>
      <button type="button" id="btnReelPost" class="btn primary rc-post" title="${tr("postHint")}">${tr("post")}</button>
    </div>
  </div>`;
}

export function transcriptHtml(reel) {
  const fps = reelFps(reel);
  const lines = reel.transcript || [];
  return `<div class="rt-list" id="reelTranscript" role="list" aria-label="${tr("transcript")}">${lines.map((line, index) => `<div class="rt-line" role="listitem" data-tline="${index}" data-start="${line.start}" data-end="${line.end}">
      <button type="button" class="rt-seek" data-tseek="${line.start}" title="${tr("goToTime", { value: fmtTimecode(line.start, fps) })}"><span class="rt-tc mono">${fmtTimecode(line.start, fps)}</span><span class="rt-text">${line.speaker ? `<b>${esc(line.speaker)}</b> ` : ""}${esc(line.text)}</span></button>
      <button type="button" class="rt-note" data-tnote="${line.start}" title="${tr("addNoteAtLine", { timecode: fmtTimecode(line.start, fps) })}" aria-label="${tr("addNoteAtLine", { timecode: fmtTimecode(line.start, fps) })}">${ic("plus")}<span>${tr("noteAction")}</span></button>
    </div>`).join("")}</div>`;
}

/** The panel's single top row: Notes, Transcript (or Script), Undo and Close. */
export function drawerTabsHtml(reel, { tab, openCount, canUndo }) {
  const hasTranscript = (reel.transcript || []).length > 0;
  const item = (id, label, count = 0) => `<button type="button" data-rtab="${id}" class="${tab === id ? "on" : ""}" aria-pressed="${tab === id}"><span>${label}</span>${count ? `<span class="rtab-count mono">${count}</span>` : ""}</button>`;
  // The script stays one command away (⌘K) when a transcript already covers the words on screen.
  const second = hasTranscript
    ? item("transcript", tr("transcript"))
    : (reel.script || tab === "script" ? item("script", tr("script")) : "");
  return `<div class="rdrawer-tabs" id="reelDrawerTabs">
    <div class="rtabs">
      ${item("notes", tr("notes", { value: "" }), openCount)}
      ${second}
      ${hasTranscript && tab === "script" ? item("script", tr("script")) : ""}
    </div>
    <span class="sp"></span>
    <button class="icon-btn rdrawer-undo" type="button" id="btnUndoReel" ${canUndo ? "" : "disabled"} title="${tr("undoLastActionNoteZ")}" aria-label="${tr("undo")}">${ic("undo")}</button>
    <button class="icon-btn" type="button" id="btnCloseReelDrawer" title="${tr("closePanelIOrEsc")}" aria-label="${tr("closePanel")}">${ic("x")}</button>
  </div>`;
}

/** Final delivery (approved reels with delivery files): downloads on the right, preview on the left. */
export function deliveryViewHtml(proj, reel, media) {
  const delivery = reel.delivery;
  const sizes = reel.deliverySizes || {};
  const bytes = (ref) => sizes[ref] || 0;
  const thumbs = delivery.thumbnails.filter((thumb) => bytes(thumb.file));
  const poster = thumbs[0] ? media(thumbs[0].file) : (reel.thumbReady ? media(reel.thumbnail) : "");
  const videos = [["master4k", tr("master4k")], ["social1080p", tr("social1080p")]].filter(([kind]) => bytes(delivery[kind]));
  const preview = videos.some(([kind]) => kind === reelReview.deliveryPreview) ? reelReview.deliveryPreview : videos[0]?.[0];
  const ext = (ref) => String(ref).split(".").pop().toUpperCase();
  const zipUrl = (bundle) => apiUrl(`/api/projects/${encodeURIComponent(proj.id)}/reels/${encodeURIComponent(reel.id)}/delivery?bundle=${bundle}`);
  const social = [delivery.social1080p, delivery.captionsSrt, ...thumbs.map((thumb) => thumb.file)].filter(Boolean);
  const total = (refs) => formatBytes(refs.reduce((sum, ref) => sum + bytes(ref), 0));
  const dl = (ref) => `<a class="rd-dl" href="${esc(media(ref))}" download="${esc(ref)}" data-delivery-download="${esc(ref)}">${tr("download")}</a>`;
  const version = activeVersion(reel)?.version ?? reel.version ?? 1;
  return `<div class="reel-delivery" id="reelDelivery">
    <div class="rd-main">
      <div class="rd-title"><h2>${esc(reel.title)}</h2><span>${tr("finalDelivery")} · v${version}</span></div>
      <div class="rd-preview">${preview
        ? `<video id="reelDeliveryPlayer" controls playsinline preload="metadata" data-delivery-kind="${preview}" src="${esc(media(delivery[preview]))}"${poster ? ` poster="${esc(poster)}"` : ""}></video>`
        : `<div class="ph">${tr("deliveryNotExported")}</div>`}</div>
    </div>
    <div class="rd-side">
      <div class="rd-cta">
        <a class="rd-card primary" id="btnDeliveryAll" href="${esc(zipUrl("all"))}" download>${ic("download")}<b>${tr("downloadAll")}</b><span>${tr("downloadAllIncludes")}</span><span class="mono">ZIP · ${total([delivery.master4k, ...social].filter(Boolean))}</span></a>
        <a class="rd-card" id="btnDeliverySocial" href="${esc(zipUrl("social"))}" download>${ic("download")}<b>${tr("downloadSocial")}</b><span>${tr("downloadSocialIncludes")}</span><span class="mono">ZIP · ${total(social)}</span></a>
      </div>
      <h3>${tr("videoAndCaptions")}</h3>
      <div class="rd-rows">
        ${videos.map(([kind, label]) => `<div class="rd-row ${kind === preview ? "on" : ""}" data-delivery-row="${kind}">
          <button type="button" class="rd-thumb" data-delivery-preview="${kind}" title="${tr("previewFile", { label })}" aria-label="${tr("previewFile", { label })}">${poster ? `<img src="${esc(poster)}" alt="" loading="lazy" decoding="async">` : ""}<span class="rd-play">${ic("play")}</span></button>
          <div class="rd-meta"><b>${label}</b><span class="mono">${ext(delivery[kind])} · <span data-delivery-dim="${esc(delivery[kind])}"></span>${formatBytes(bytes(delivery[kind]))}</span></div>
          ${dl(delivery[kind])}
        </div>`).join("")}
        ${bytes(delivery.captionsSrt) ? `<div class="rd-row" data-delivery-row="captionsSrt"><span class="rd-thumb rd-thumb-icon" aria-hidden="true">${ic("captions")}</span><div class="rd-meta"><b>${tr("captionsFile")}</b><span class="mono">${ext(delivery.captionsSrt)} · ${formatBytes(bytes(delivery.captionsSrt))}</span></div>${dl(delivery.captionsSrt)}</div>` : ""}
      </div>
      ${thumbs.length ? `<h3>${tr("thumbnails")}</h3><div class="rd-rows">${thumbs.map((thumb) => `<div class="rd-row" data-delivery-row="thumbnail">
          <a class="rd-thumb rd-thumb-lg" href="${esc(media(thumb.file))}" target="_blank" rel="noopener" title="${esc(thumb.label)}"><img src="${esc(media(thumb.file))}" alt="${esc(thumb.label)}" loading="lazy" decoding="async" data-delivery-img="${esc(thumb.file)}"></a>
          <div class="rd-meta"><b>${esc(thumb.label)}</b><span class="mono">${ext(thumb.file)} · <span data-delivery-dim="${esc(thumb.file)}"></span>${formatBytes(bytes(thumb.file))}</span></div>
          ${dl(thumb.file)}
        </div>`).join("")}</div>` : ""}
    </div>
  </div>`;
}
