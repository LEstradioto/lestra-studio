import { applyState, flushPendingStateAfterVoice, refreshState, renderAll } from "../../core/runtime.mjs";
import { t as tr } from "../../core/i18n.mjs";
// Recording cards in drawers: lazy detail fetch, moment chips, transcript toggle and delete.
import { apiUrl, esc, fmtSec, projPath, req, send, toast, ui } from "../../core/context.mjs";

export const detailCache = new Map(); // `${recId}:${updatedAt}` -> { meta, agentPacket }

const detailInFlight = new Map();

export async function deleteRecordingById(projectId, recId, { quiet = false } = {}) {
  if (!projectId || !recId) return false;
  try {
    const res = await req(`/api/projects/${encodeURIComponent(projectId)}/recordings/${encodeURIComponent(recId)}`, { method: "DELETE" });
    invalidateRecordingDetail(recId);
    ui.rec.uploading = ui.rec.uploading.filter((u) => u.recId !== recId);
    if (!quiet) toast(tr("recordingDeleted"));
    if (res?.state) applyState(res.state, { force: true });
    else await refreshState();
  } catch (err) {
    toast(err.message || tr("couldNotDeleteRecording"));
    return false;
  }
}

/* ───────── Detail Cache & Drawer Recording Card Hydration ───────── */
export function invalidateRecordingDetail(recId) {
  for (const key of [...detailCache.keys()]) {
    if (key.startsWith(`${recId}:`)) detailCache.delete(key);
  }
}

export async function fetchRecordingDetail(projectId, recId, updatedAt = "") {
  const cacheKey = `${recId}:${updatedAt}`;
  if (detailCache.has(cacheKey)) return detailCache.get(cacheKey);
  if (detailInFlight.has(cacheKey)) return detailInFlight.get(cacheKey);
  const p = req(`/api/projects/${encodeURIComponent(projectId)}/recordings/${encodeURIComponent(recId)}`)
    .then((data) => {
      const val = { meta: data.meta || data.recording, agentPacket: data.agentPacket || null };
      detailCache.set(cacheKey, val);
      return val;
    })
    .finally(() => {
      detailInFlight.delete(cacheKey);
    });
  detailInFlight.set(cacheKey, p);
  return p;
}

function momentChipHtml(m) {
  const hasVideoSec = Number.isFinite(Number(m.videoTimeSec));
  const sec = hasVideoSec ? Math.max(0, Number(m.videoTimeSec)) : Math.max(0, (Number(m.tMs) || 0) / 1000);
  const timeTxt = (hasVideoSec ? `@${fmtSec(sec) || "00:00"}` : (fmtSec(sec) || "00:00"));
  let badge = "";
  let lbl = "";
  if (m.type === "click") {
    badge = `<span class="rec-m-num">${esc(m.seq || "•")}</span>`;
    lbl = m.label || m.dom?.ariaLabel || m.dom?.text || (Number.isFinite(m.x) ? `${Math.round(m.x * 100)}%,${Math.round(m.y * 100)}%` : tr("click"));
  } else if (m.type === "draw") {
    const glyph = m.tool === "rect" ? "▭" : m.tool === "arrow" ? "↗" : "✎";
    badge = `<span class="rec-m-ic">${glyph}</span>`;
    lbl = m.tool === "rect" ? tr("boxLower") : m.tool === "arrow" ? tr("arrowLower") : tr("stroke");
  } else if (m.type === "mark") {
    badge = `<span class="rec-m-ic">⚑</span>`;
    lbl = tr("marker");
  } else if (m.type === "speech_start") {
    badge = `<span class="rec-m-ic">●</span>`;
    lbl = m.spoken ? m.spoken : tr("speech");
  } else if (m.type === "video_pause") {
    badge = `<span class="rec-m-ic">⏸</span>`;
    lbl = tr("pauseLower");
  } else {
    return "";
  }
  const shortLbl = String(lbl || "").replace(/\s+/g, " ").trim().slice(0, 26);
  const tip = [hasVideoSec ? tr("videoTime", { timeTxt }) : "", m.spoken ? `“${m.spoken}”` : "", m.label || ""].filter(Boolean).join(" · ") || `${timeTxt} ${shortLbl}`;
  const videoAttr = hasVideoSec ? ` data-rec-video-sec="${Number(m.videoTimeSec)}"` : "";
  return `<button type="button" class="chip mono rec-moment-chip" data-rec-seek-ms="${Math.round(Number(m.tMs) || 0)}"${videoAttr} title="${esc(tip)}">${badge}<span>${esc(timeTxt)}</span>${shortLbl ? `<span class="rec-m-lbl">${esc(shortLbl)}</span>` : ""}</button>`;
}

function applyDetailToCard(card, projId, recId, detail) {
  if (!card || !document.contains(card) || !detail) return;
  const meta = detail.meta || {};
  const packet = detail.agentPacket || {};
  const enc = encodeURIComponent;
  const baseMedia = apiUrl(`/media/${enc(projId)}/recordings/${enc(recId)}`);

  // 0. Sync exact poster path (handles PNG or JPEG first keyframe)
  const videoEl = card.querySelector(`video[data-rec-id="${CSS.escape(recId)}"]`);
  if (videoEl && meta.keyframes?.[0]?.path) {
    const exactPoster = `${baseMedia}/${meta.keyframes[0].path}`;
    if (videoEl.getAttribute("poster") !== exactPoster) videoEl.setAttribute("poster", exactPoster);
  }

  // 1. Moment chips (clicks, draws, marks, speech bursts & video pauses)
  const momentsBox = card.querySelector(`[data-rec-moments="${CSS.escape(recId)}"]`);
  if (momentsBox) {
    const rawMoments = Array.isArray(packet.moments)
      ? packet.moments.filter((m) => m && ["click", "draw", "mark", "speech_start", "video_pause"].includes(m.type))
      : [];
    if (rawMoments.length) {
      momentsBox.innerHTML = rawMoments.slice(0, 24).map(momentChipHtml).join("");
      momentsBox.hidden = false;
      const mediaEl = card.querySelector(`[data-rec-id="${CSS.escape(recId)}"]`);
      momentsBox.querySelectorAll("[data-rec-seek-ms]").forEach((chip) => {
        chip.onclick = (e) => {
          e.stopPropagation();
          const tMs = Number(chip.dataset.recSeekMs || 0);
          if (mediaEl) {
            mediaEl.currentTime = Math.max(0, tMs / 1000 - 0.4);
            mediaEl.play().catch(() => {});
          }
          if (chip.dataset.recVideoSec !== undefined) {
            const rp = document.getElementById("reelPlayer");
            const vSec = Number(chip.dataset.recVideoSec);
            if (rp && Number.isFinite(vSec)) {
              try { rp.currentTime = Math.max(0, vSec); } catch {}
            }
          }
          momentsBox.querySelectorAll(".rec-moment-chip").forEach((c) => c.classList.toggle("on", c === chip));
        };
      });
      if (mediaEl && !mediaEl._recTimeBound) {
        mediaEl._recTimeBound = true;
        mediaEl.addEventListener("timeupdate", () => {
          const liveBox = mediaEl.closest("[data-rec-card]")?.querySelector(".rec-moments");
          if (!liveBox) return;
          const curMs = (mediaEl.currentTime || 0) * 1000;
          const chips = [...liveBox.querySelectorAll("[data-rec-seek-ms]")];
          let activeChip = null;
          let bestDiff = 2200;
          for (const c of chips) {
            const d = Math.abs(Number(c.dataset.recSeekMs || 0) - curMs);
            if (d < bestDiff) {
              bestDiff = d;
              activeChip = c;
            }
          }
          chips.forEach((c) => c.classList.toggle("on", c === activeChip));
        });
      }
    } else {
      momentsBox.hidden = true;
    }
  }

  // 2. Audio/telemetry keyframe strip (56px horizontal strip)
  const kfStrip = card.querySelector(`[data-rec-kfs="${CSS.escape(recId)}"]`);
  if (kfStrip) {
    const kfs = Array.isArray(meta.keyframes) ? meta.keyframes : [];
    if (kfs.length) {
      const mediaEl = card.querySelector(`[data-rec-id="${CSS.escape(recId)}"]`);
      kfStrip.innerHTML = kfs.map((kf) => {
        const src = `${baseMedia}/${kf.path}`;
        const hasVSec = Number.isFinite(Number(kf.videoTimeSec));
        const tLabel = hasVSec ? `@${fmtSec(Number(kf.videoTimeSec)) || "00:00"}` : (fmtSec((kf.tMs || 0) / 1000) || "00:00");
        const videoAttr = hasVSec ? ` data-rec-video-sec="${Number(kf.videoTimeSec)}"` : "";
        return `<button type="button" class="rec-kf-thumb" data-rec-kf-ms="${Math.round(Number(kf.tMs) || 0)}"${videoAttr} title="${esc(tLabel)}${kf.reason ? ` · ${esc(kf.reason)}` : ""}">
          <img src="${esc(src)}" alt="" loading="lazy" decoding="async">
          <span class="mono">${esc(tLabel)}</span>
        </button>`;
      }).join("");
      kfStrip.hidden = false;
      kfStrip.querySelectorAll("[data-rec-kf-ms]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          if (mediaEl) {
            mediaEl.currentTime = Math.max(0, Number(btn.dataset.recKfMs || 0) / 1000 - 0.4);
            mediaEl.play().catch(() => {});
          }
          if (btn.dataset.recVideoSec !== undefined) {
            const rp = document.getElementById("reelPlayer");
            const vSec = Number(btn.dataset.recVideoSec);
            if (rp && Number.isFinite(vSec)) {
              try { rp.currentTime = Math.max(0, vSec); } catch {}
            }
          }
        };
      });
    } else {
      kfStrip.hidden = true;
    }
  }

  // 3. Full transcript with 3-line clamp + "Ver tudo" toggle
  const fullText = String(meta.transcript?.text || "").trim();
  const txBox = card.querySelector(`[data-rec-tx-box="${CSS.escape(recId)}"]`);
  if (txBox && fullText) {
    const expanded = Boolean(ui.rec.expandedTranscripts[recId]);
    const needsToggle = fullText.length > 130;
    txBox.innerHTML = `<div class="rec-transcript ${expanded ? "" : "clamped"}" data-rec-transcript="${esc(recId)}">${esc(fullText)}</div>${needsToggle ? `<button type="button" class="link rec-tx-toggle" data-rec-tx-toggle="${esc(recId)}">${expanded ? tr("showLess") : tr("viewAllAction")}</button>` : ""}`;
    bindTranscriptToggle(txBox, recId);
  }
}

function bindTranscriptToggle(scopeEl, recId) {
  const btn = scopeEl.querySelector(`[data-rec-tx-toggle="${CSS.escape(recId)}"]`);
  const tx = scopeEl.querySelector(`[data-rec-transcript="${CSS.escape(recId)}"]`);
  if (!btn || !tx) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    const next = !ui.rec.expandedTranscripts[recId];
    ui.rec.expandedTranscripts[recId] = next;
    tx.classList.toggle("clamped", !next);
    btn.textContent = next ? tr("showLess") : tr("viewAllAction");
  };
}

function ensureSeekableMedia(mediaEl) {
  if (!mediaEl || mediaEl._seekFixBound) return;
  mediaEl._seekFixBound = true;
  let probing = false;
  let done = false;
  const fixInfinityDuration = () => {
    if (done || probing || !mediaEl.isConnected || !mediaEl.paused) return;
    if (mediaEl.duration !== Infinity) {
      if (Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) done = true;
      return;
    }
    probing = true;
    const wasMuted = mediaEl.muted;
    const rawRestore = Number(mediaEl.dataset.restoreTime);
    const savedTime = Number.isFinite(rawRestore) && rawRestore > 0
      ? rawRestore
      : (Number.isFinite(mediaEl.currentTime) && mediaEl.currentTime > 0 ? mediaEl.currentTime : 0);
    let fallbackTimer = null;
    const cleanup = () => {
      clearTimeout(fallbackTimer);
      mediaEl.removeEventListener("durationchange", onResolved);
      mediaEl.removeEventListener("timeupdate", onResolved);
      mediaEl.removeEventListener("seeked", onResolved);
      mediaEl.removeEventListener("play", onUserPlay);
      mediaEl.muted = wasMuted;
      probing = false;
    };
    const snapBack = () => {
      done = true;
      cleanup();
      const shouldPlay = mediaEl.dataset.restorePlay === "1";
      delete mediaEl.dataset.restoreTime;
      delete mediaEl.dataset.restorePlay;
      const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0 ? mediaEl.duration : 0;
      const target = savedTime > 0 ? (dur > 0 ? Math.min(savedTime, dur) : savedTime) : 0;
      try { mediaEl.currentTime = target; } catch {}
      if (shouldPlay) mediaEl.play().catch(() => {});
    };
    const onResolved = () => {
      if (Number.isFinite(mediaEl.duration) && mediaEl.duration > 0) snapBack();
    };
    const onUserPlay = () => { cleanup(); };
    mediaEl.addEventListener("durationchange", onResolved);
    mediaEl.addEventListener("timeupdate", onResolved);
    mediaEl.addEventListener("seeked", onResolved);
    mediaEl.addEventListener("play", onUserPlay, { once: true });
    mediaEl.muted = true;
    try {
      mediaEl.currentTime = 1e7;
    } catch {
      cleanup();
      return;
    }
    fallbackTimer = setTimeout(() => { if (probing) snapBack(); }, 3500);
  };
  if (mediaEl.readyState >= 1) fixInfinityDuration();
  mediaEl.addEventListener("loadedmetadata", fixInfinityDuration);
}

export function hydrateRecordingCards(proj, rootEl = document.getElementById("main")) {
  if (!proj || !rootEl) return;

  rootEl.querySelectorAll("video.rec-player, audio.rec-audio").forEach(ensureSeekableMedia);

  // Bind Resolve / Delete / Transcript toggle / Retry actions
  rootEl.querySelectorAll("[data-rec-resolve]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const recId = btn.dataset.recResolve;
      try {
        const res = await send(projPath(proj, `/recordings/${encodeURIComponent(recId)}`), "PATCH", { status: "resolved" });
        invalidateRecordingDetail(recId);
        toast(tr("recordingResolved"));
        if (res?.state) applyState(res.state, { force: true });
        else await refreshState();
      } catch (err) {
        toast(err.message || tr("couldNotResolveRecording"));
      }
    };
  });

  rootEl.querySelectorAll("[data-rec-del]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      deleteRecordingById(proj.id, btn.dataset.recDel);
    };
  });

  rootEl.querySelectorAll("[data-rec-tx-toggle]").forEach((btn) => {
    const recId = btn.dataset.recTxToggle;
    const box = btn.closest("[data-rec-tx-box]");
    if (box && recId) bindTranscriptToggle(box, recId);
  });

  rootEl.querySelectorAll("[data-rec-retry-temp]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const u = ui.rec.uploading.find((x) => x.tempId === btn.dataset.recRetryTemp);
      u?.retryFn?.();
    };
  });
  rootEl.querySelectorAll("[data-rec-retry-id]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const u = ui.rec.uploading.find((x) => x.recId === btn.dataset.recRetryId);
      u?.retryFn?.();
    };
  });
  rootEl.querySelectorAll("[data-rec-drop-temp]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      const tempId = btn.dataset.recDropTemp;
      const target = ui.rec.uploading.find((x) => x.tempId === tempId);
      if (!target || btn.disabled) return;
      if (target.discardFn) {
        btn.disabled = true;
        try {
          await target.discardFn();
        } catch (err) {
          btn.disabled = false;
          toast(err?.message || tr("couldNotDeleteRecording"));
          return;
        }
      }
      ui.rec.uploading = ui.rec.uploading.filter((x) => x.tempId !== tempId);
      renderAll();
      flushPendingStateAfterVoice();
    };
  });

  // Fetch cached detail packets for visible recording cards
  rootEl.querySelectorAll("[data-rec-card]").forEach((card) => {
    const recId = card.dataset.recCard;
    const updatedAt = card.dataset.recUpdated || "";
    if (!recId) return;
    fetchRecordingDetail(proj.id, recId, updatedAt)
      .then((detail) => applyDetailToCard(card, proj.id, recId, detail))
      .catch(() => {});
  });
}
