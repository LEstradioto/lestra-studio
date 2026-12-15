import { applyState, refreshState } from "../core/runtime.mjs";
import { getLang, t as tr } from "../core/i18n.mjs";
// Shared review cards: notify-agent button, recordings, unread pill and round context
import {
  STATUS_LABEL, apiUrl, currentProject, esc, fmtSec, formatBytes, projPath, send, toast, ui,
} from "../core/context.mjs";
import { ic } from "./icons.mjs";

export function notifyAgentBtnHtml({ mode, reviewId = "", targetId = "", sourceThreadId = "", callbackUrl = "", lastNotifiedAt = null, compact = false } = {}) {
  const callbackConfigured = Boolean(ui.state?.agentCallbackConfigured || ui.state?.t3CallbackConfigured);
  if (!sourceThreadId && !callbackUrl && !callbackConfigured) return "";
  const hhmm = lastNotifiedAt ? new Date(lastNotifiedAt).toLocaleTimeString(getLang(), { hour: "2-digit", minute: "2-digit" }) : "";
  const label = hhmm ? tr("notifyAgain", { hhmm }) : tr("notifyAgentInT3");
  return `<button type="button" class="${compact ? "chip" : "btn"}" data-notify-agent="1" data-na-mode="${esc(mode)}" data-na-review="${esc(reviewId)}" data-na-target="${esc(targetId)}" data-na-thread="${esc(sourceThreadId)}" data-na-cb="${esc(callbackUrl)}" title="${tr("optionalSendASummaryAndReviewLink")}">${ic("zap")} ${esc(label)}</button>`;
}

export async function triggerNotifyAgent(btn) {
  const proj = currentProject();
  if (!proj || !btn) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = tr("notifying");
  try {
    const res = await send(projPath(proj, "/notify-agent"), "POST", {
      mode: btn.dataset.naMode || ui.mode,
      reviewId: btn.dataset.naReview || "",
      targetId: btn.dataset.naTarget || "",
      sourceThreadId: btn.dataset.naThread || "",
      callbackUrl: btn.dataset.naCb || "",
    });
    await reportAgentNotification(res, {
      delivered: tr("agentNotifiedInT3"),
      copied: tr("manualAgentNotification"),
    });
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  } catch (err) {
    toast(err.message || tr("couldNotNotifyAgent"));
  } finally {
    if (document.contains(btn)) {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }
}

/**
 * Tell the reviewer what really happened to a notify-agent request: delivered by the server, or
 * copied for a manual paste. Copy success is announced only after the clipboard write resolved.
 */
export async function reportAgentNotification(res, messages) {
  if (res?.delivered) {
    toast(messages.delivered);
    return "delivered";
  }
  const summary = res?.messageText || res?.summary || "";
  let copied = false;
  if (summary && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(summary);
      copied = true;
    } catch {}
  }
  const failure = res?.deliveryError ? tr("webhookFailed", { value: res.deliveryError }) : "";
  if (copied) toast(failure ? tr("summaryCopiedForT3", { failure }) : messages.copied);
  else toast(failure ? tr("andCouldNotCopyTheSummary", { failure }) : tr("agentNotNotified"));
  return copied ? "copied" : "failed";
}

export function snapshotRecPlayers(root) {
  const map = new Map();
  if (!root) return map;
  root.querySelectorAll("video[data-rec-id], audio[data-rec-id]").forEach((el) => {
    const id = el.dataset.recId;
    if (!id) return;
    map.set(id, {
      el,
      tag: el.tagName,
      src: el.dataset.recSrc || "",
      currentTime: Number(el.currentTime || 0),
      paused: Boolean(el.paused),
    });
    el.remove();
  });
  return map;
}

export function restoreRecPlayers(root, snap) {
  if (!root || !snap || !snap.size) return;
  const restored = new Set();
  root.querySelectorAll("video[data-rec-id], audio[data-rec-id]").forEach((fresh) => {
    const id = fresh.dataset.recId;
    const saved = snap.get(id);
    if (!saved) return;
    if (saved.tag === fresh.tagName && saved.src && saved.src === (fresh.dataset.recSrc || "")) {
      fresh.replaceWith(saved.el);
      restored.add(id);
      return;
    }
    if (saved.currentTime > 0) {
      fresh.dataset.restoreTime = String(saved.currentTime);
      if (!saved.paused) fresh.dataset.restorePlay = "1";
      const seek = () => {
        try {
          if (fresh.duration === Infinity) return;
          fresh.currentTime = Math.min(saved.currentTime, Number.isFinite(fresh.duration) ? fresh.duration : saved.currentTime);
          const shouldPlay = fresh.dataset.restorePlay === "1";
          delete fresh.dataset.restoreTime;
          delete fresh.dataset.restorePlay;
          if (shouldPlay) fresh.play().catch(() => {});
        } catch {}
      };
      if (fresh.readyState >= 1) seek();
      else fresh.addEventListener("loadedmetadata", seek, { once: true });
    }
  });
  for (const [id, saved] of snap.entries()) {
    if (!restored.has(id)) {
      try { saved.el.pause?.(); } catch {}
    }
  }
}

function recScopeLabel(scope) {
  if (scope === "screen") return tr("screenLabel");
  if (scope === "telemetry_only") return tr("telemetry");
  return tr("stage");
}

export function recordingsHtml(recs, projId = ui.projectId, { targetType = "", targetId = "", bundleId = "" } = {}) {
  const list = Array.isArray(recs) ? recs : [];
  const uploads = (ui.rec?.uploading || []).filter((u) => {
    if (u.projectId !== projId) return false;
    if (targetType && u.targetType !== targetType) return false;
    if (targetId && u.targetId !== targetId) return false;
    if (bundleId && u.bundleId && u.bundleId !== bundleId) return false;
    return true;
  });
  const uploadByRecId = new Map();
  const pendingOnly = [];
  for (const u of uploads) {
    if (u.recId && list.some((r) => r.id === u.recId)) uploadByRecId.set(u.recId, u);
    else pendingOnly.push(u);
  }
  const agentVariant = ui.state?.recordingSettings?.recordingAgentVariant || "optimized";
  const enc = encodeURIComponent;

  const pendingCards = pendingOnly.map((u) => {
    const dur = fmtSec((u.durationMs || 0) / 1000) || "00:00";
    const isErr = u.status === "error";
    return `<div class="note rec-note ${isErr ? "rec-err" : "rec-pending"}" data-rec-temp="${esc(u.tempId)}">
      <div class="note-head">
        <span class="rec-dot-sm ${isErr ? "err" : ""}" aria-hidden="true"></span>
        <span>${tr("recordingSummary", { dur: esc(dur), second: esc(recScopeLabel(u.scope)) })}</span>
        <span class="sp"></span>
        <button class="link" type="button" data-rec-drop-temp="${esc(u.tempId)}" title="${tr("discard")}" aria-label="${tr("discard")}">${ic("trash")}</button>
      </div>
      <div class="rec-transcript muted">${isErr ? esc(u.error || tr("recordingUploadFailed")) : tr("uploadingRecording", { value: u.progress ? `${u.progress}%` : "" })}</div>
      <div class="rec-foot">
        <span class="rec-pill ${isErr ? "err" : "warn"}">${isErr ? tr("uploadFailed") : tr("uploadingLabel")}</span>
        ${isErr ? `<button type="button" class="link" data-rec-retry-temp="${esc(u.tempId)}">${tr("retryUpload")}</button>` : ""}
      </div>
    </div>`;
  });

  const savedCards = list.map((r) => {
    const up = uploadByRecId.get(r.id) || null;
    const dur = fmtSec((r.durationMs || 0) / 1000) || "00:00";
    const baseMedia = apiUrl(`/media/${enc(projId)}/recordings/${enc(r.id)}`);
    const rawIsUnindexedWebm = Boolean(r.rawFile && /\.webm$/i.test(r.rawFile) && !r.rawSeekable);
    const videoFile = r.hasVideo
      ? (rawIsUnindexedWebm && r.optimizedFile ? r.optimizedFile : (r.rawFile || r.optimizedFile || ""))
      : "";
    const audioFile = !r.hasVideo && r.hasAudio ? (r.rawFile || "") : "";
    const posterUrl = r.keyframeCount > 0 ? `${baseMedia}/frames/kf-01.jpg` : "";
    const videoUrl = videoFile ? `${baseMedia}/${videoFile}?v=${enc(r.updatedAt || "")}` : "";
    const audioUrl = audioFile ? `${baseMedia}/${audioFile}?v=${enc(r.updatedAt || "")}` : "";
    const isHighlighted = ui.rec?.highlightRecId === r.id;
    const isExpanded = Boolean(ui.rec?.expandedTranscripts?.[r.id]);
    const previewText = String(r.transcriptPreview || "").trim();
    const isUploading = Boolean(up && up.status === "uploading");
    const isUploadErr = Boolean(up && up.status === "error");

    let statusPill = `<span class="rec-pill">${tr("packetReady")}</span>`;
    if (isUploading) {
      statusPill = `<span class="rec-pill warn">${tr("uploadProgress", { value: up.progress ? `${up.progress}%` : "" })}</span>`;
    } else if (isUploadErr) {
      statusPill = `<span class="rec-pill err">${tr("videoFailed")}</span>`;
    } else if (agentVariant === "raw" && r.rawFile) {
      statusPill = `<span class="rec-pill">${tr("rawForAgent")}</span>`;
    } else if (r.optimizationStatus === "ready") {
      statusPill = `<span class="rec-pill ok">${tr("optimizedForAgent")}</span>`;
    } else if (r.optimizationStatus === "pending") {
      statusPill = `<span class="rec-pill warn">${tr("optimizing")}</span>`;
    } else if (r.optimizationStatus === "failed") {
      statusPill = `<span class="rec-pill warn">${tr("framesReady")}</span>`;
    }

    const sizeBytes = r.rawBytes || r.optimizedBytes || 0;
    const kfCount = Number(r.keyframeCount || 0);
    const metaLabel = `${kfCount} keyframe${kfCount === 1 ? "" : "s"}${sizeBytes > 0 ? ` · ${formatBytes(sizeBytes)}` : ""}`;

    const mediaHtml = videoUrl
      ? `<video class="rec-player" data-rec-id="${esc(r.id)}" data-rec-src="${esc(videoUrl)}" controls playsinline preload="metadata" src="${esc(videoUrl)}"${posterUrl ? ` poster="${esc(posterUrl)}"` : ""}></video>`
      : audioUrl
        ? `<audio class="rec-audio" data-rec-id="${esc(r.id)}" data-rec-src="${esc(audioUrl)}" controls preload="metadata" src="${esc(audioUrl)}"></audio><div class="rec-kf-strip" data-rec-kfs="${esc(r.id)}" hidden></div>`
        : `<div class="rec-kf-strip" data-rec-kfs="${esc(r.id)}" hidden></div>`;

    const transcriptHtml = previewText
      ? `<div class="rec-transcript ${isExpanded ? "" : "clamped"}" data-rec-transcript="${esc(r.id)}">${esc(previewText)}</div>${previewText.length > 130 ? `<button type="button" class="link rec-tx-toggle" data-rec-tx-toggle="${esc(r.id)}">${isExpanded ? tr("showLess") : tr("viewAllAction")}</button>` : ""}`
      : (isUploading || r.transcriptStatus === "pending" || (r.hasAudio && !r.rawFile && !isUploadErr))
        ? `<div class="rec-transcript muted" data-rec-transcript="${esc(r.id)}">${tr("transcribing")}</div>`
        : `<div class="rec-transcript muted" data-rec-transcript="${esc(r.id)}" hidden></div>`;

    return `<div class="note rec-note ${r.status === "resolved" ? "done" : ""} ${isHighlighted ? "rec-highlight" : ""}" data-rec-card="${esc(r.id)}" data-rec-updated="${esc(r.updatedAt || "")}">
      <div class="note-head">
        <span class="rec-dot-sm" aria-hidden="true"></span>
        <span>${tr("recordingSummary", { dur: esc(dur), second: esc(recScopeLabel(r.scope)) })}</span>
        <span class="sp"></span>
        ${r.status === "open" ? `<button class="link" type="button" data-rec-resolve="${esc(r.id)}" title="${tr("resolveRecording")}" aria-label="${tr("resolveRecording")}">${ic("check")}</button>` : ""}
        <button class="link" type="button" data-rec-del="${esc(r.id)}" title="${tr("deleteRecording")}" aria-label="${tr("deleteRecording")}">${ic("trash")}</button>
      </div>
      ${mediaHtml}
      <div class="chips rec-moments" data-rec-moments="${esc(r.id)}" hidden></div>
      <div class="rec-tx-box" data-rec-tx-box="${esc(r.id)}">${transcriptHtml}</div>
      <div class="rec-foot">
        ${statusPill}
        ${isUploadErr ? `<button type="button" class="link" data-rec-retry-id="${esc(r.id)}">${tr("retryUpload")}</button>` : ""}
        <span class="sp"></span>
        <span class="mono muted" style="font-size:10.5px">${esc(metaLabel)}</span>
      </div>
    </div>`;
  });

  return [...pendingCards, ...savedCards].join("");
}

function staleDecisionNotice(item) {
  const sd = typeof item?.staleDecision === "string" ? { status: item.staleDecision } : item?.staleDecision;
  if (!sd || typeof sd !== "object") return "";
  const curRound = Number(item.round || 0);
  const prevRound = Math.max(1, Number(sd.round || (curRound > 1 ? curRound - 1 : 1)));
  const stLbl = STATUS_LABEL[sd.status] || sd.status || tr("decision");
  const suffix = curRound > prevRound ? " " + tr("inR", { curRound }) : "";
  return tr("previousDecisionRExpiredBecauseTheContent", { prevRound, stLbl, suffix });
}

export function unreadHudPillHtml(item, { id = "", extraClass = "" } = {}) {
  const staleText = item && !item.isTechnicalPolish ? staleDecisionNotice(item) : "";
  const cls = ["unread-hud-pill", staleText ? "is-stale" : "", extraClass].filter(Boolean).join(" ");
  if (!item || item.isTechnicalPolish || (!item.unread && !staleText)) {
    return id ? `<span id="${esc(id)}" class="${esc(cls)}" hidden></span>` : "";
  }
  const round = Math.max(1, Number(item.round || 1));
  if (staleText) {
    const label = item.unread && round > 1 ? tr("rReviewAgain", { round }) : tr("reviewAgain");
    const shortLabel = item.unread && round > 1 ? `r${round}!` : "!";
    const tip = item.agentNote ? `${staleText} · ${item.agentNote}` : staleText;
    return `<span ${id ? `id="${esc(id)}" ` : ""}class="${esc(cls)}" title="${esc(tip)}" aria-label="${esc(tip)}"><span class="dot warn" aria-hidden="true"></span><span class="uhp-full">${esc(label)}</span><span class="uhp-short">${esc(shortLabel)}</span></span>`;
  }
  const label = round > 1 ? tr("newR", { round }) : tr("updatedLabel");
  const shortLabel = round > 1 ? `r${round}` : tr("newLabel");
  const tip = item.agentNote ? `${label} · ${item.agentNote}` : tr("byAgent", { label });
  return `<span ${id ? `id="${esc(id)}" ` : ""}class="${esc(cls)}" title="${esc(tip)}" aria-label="${esc(tip)}"><span class="dot unread" aria-hidden="true"></span><span class="uhp-full">${esc(label)}</span><span class="uhp-short">${esc(shortLabel)}</span></span>`;
}

export function roundContextCardHtml({ targetType, targetId, bundleId = "", item, comparePrev = null, returnPins = null } = {}) {
  if (!item || item.isTechnicalPolish) return "";
  const round = Math.max(1, Number(item.round || 1));
  const unread = Boolean(item.unread);
  const agentNote = String(item.agentNote || "").trim();
  const hasPrev = Boolean(comparePrev && comparePrev.label);
  const staleText = staleDecisionNotice(item);
  const pinList = Array.isArray(returnPins)
    ? returnPins.filter((a) => a && a.id && a.pin)
    : (returnPins && typeof returnPins === "object" && returnPins.id && returnPins.pin ? [returnPins] : []);
  const firstReturnPin = pinList[0] || null;
  const hasReturnPin = Boolean((round > 1 || item.previousRoundImage) && firstReturnPin);
  if (round <= 1 && !agentNote && !unread && !hasPrev && !staleText && !hasReturnPin) return "";
  const heading = tr("roundR", { round, second: unread ? " " + tr("agentUpdateSuffix") : "" });
  const toggleLbl = unread ? tr("markAsRead") : tr("markAsUnread");
  const showUnreadToggle = unread || round > 1 || Boolean(agentNote) || hasPrev;
  const hasActions = hasPrev || hasReturnPin || showUnreadToggle;
  const pinTitle = firstReturnPin?.text
    ? tr("focusNoteLocation", { first: String(firstReturnPin.text).slice(0, 80), second: pinList.length > 1 ? ` (+${pinList.length - 1})` : "" })
    : tr("focusNoteLocationOnStage");
  return `<div class="round-callout ${unread ? "" : "is-read"}${staleText ? " has-stale" : ""}" data-round-callout="1">
    <div class="round-callout-head">
      <span class="round-callout-title">${unread ? `<span class="dot unread" aria-hidden="true"></span>` : staleText ? `<span class="dot warn" aria-hidden="true"></span>` : ""}${esc(heading)}</span>
      <span style="flex:1"></span>
    </div>
    ${staleText ? `<div class="round-callout-stale" role="status">${esc(staleText)}</div>` : ""}
    ${agentNote ? `<div class="round-callout-note">${esc(agentNote)}</div>` : ""}
    ${hasActions ? `<div class="round-callout-actions">
      ${hasPrev ? `<button type="button" class="round-callout-btn ${comparePrev.active ? "on" : ""}" data-compare-prev-round="1" aria-pressed="${Boolean(comparePrev.active)}" title="${tr("compareWithPreviousRound", { first: esc(comparePrev.label), round })}">${tr("compareR", { icon: ic("layers"), second: esc(comparePrev.label), round })}</button>` : ""}
      ${hasReturnPin ? `<button type="button" class="round-callout-btn is-return-pin" data-focus-return-pin="${esc(firstReturnPin.id)}" title="${esc(pinTitle)}">${tr("showNoteLocation", { icon: ic("pin") })}</button>` : ""}
      ${showUnreadToggle ? `<button type="button" class="round-callout-btn" data-toggle-unread="1" data-seen-type="${esc(targetType)}" data-seen-id="${esc(targetId)}" data-seen-bundle="${esc(bundleId)}" data-seen-next-unread="${unread ? "false" : "true"}">${esc(toggleLbl)}</button>` : ""}
    </div>` : ""}
  </div>`;
}
