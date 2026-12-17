import { openCommandPalette } from "./command-palette.mjs";
import { refreshState } from "../core/runtime.mjs";
import { getLang, syncLangFromState, t as tr, tCount as trCount } from "../core/i18n.mjs";
// Rendering and live sync: chrome, view dispatch, applyState/refreshState and the SSE connection.
import {
  MODES, RELOAD_FOCUS_KEY, apiUrl, currentProject, esc, flushAllVisibleDrafts, hasActiveScreenDraft,
  isRecBusy, projPath, req, runtime, safeSet, send, syncDraftBadges, toast, ui,
} from "../core/context.mjs";
import { applyDeepLinkToState, restoreProjectSession, saveSessionState } from "../core/deep-link.mjs";
import { syncAutoMarkSeen } from "../core/seen.mjs";
import {
  exitUpdatesQueue, getUpdatesQueueSnapshot, reconcileUpdatesQueue, stepUpdatesQueue, totalUnreadCount,
} from "../core/updates-queue.mjs";
import { bindDesign } from "../modules/design/bind.mjs";
import { flushActiveDesignAutoSave, syncPendingDesignDraftsToServer } from "../modules/design/decisions.mjs";
import { renderDesign } from "../modules/design/view.mjs";
import { bindGuide, renderGuide } from "../modules/guide/view.mjs";
import { bindHq, buildHqModel, renderHq } from "../modules/hq/view.mjs";
import { bindReels } from "../modules/reels/bind.mjs";
import {
  flushActiveReelNoteAutoSave, flushActiveVaTextNoteAutoSave, forgetReelAnnotationCache, reelLiveNote,
  rememberReelAnnotationCache, resetReelLiveNoteState,
} from "../modules/reels/live-note.mjs";
import { renderReels } from "../modules/reels/view.mjs";
import { bindTexts, renderTexts } from "../modules/texts/view.mjs";
import { pushAnnotationUndo } from "../ui/annotations.mjs";
import { activeWorkCountsForProject, hideFsHoverCard } from "../ui/filmstrip.mjs";
import { ICONS, ic } from "../ui/icons.mjs";
import { bindRecTriggers, setRecDefaultScopeLocal } from "../ui/recorder.mjs";
import { hydrateRecordingCards } from "../ui/recorder/cards.mjs";
import { reattachRecorderUi } from "../ui/recorder/hud.mjs";
import { notifyRecContextChange } from "../ui/recorder/telemetry.mjs";
import { restoreRecPlayers, snapshotRecPlayers } from "../ui/review-cards.mjs";
import { syncActiveVoiceUi } from "../ui/voice.mjs";
import { switchMode, switchProject } from "./navigation.mjs";
import { renderSysPop, syncSysButtonIndicator } from "./system-popover.mjs";

function unreadCountsForProject(p) {
  if (!p) return { design: 0, reels: 0, texts: 0, guide: 0, total: 0 };
  const c = p.counts || {};
  const design = Number.isFinite(Number(c.unreadDesign))
    ? Number(c.unreadDesign)
    : (p.bundles || []).reduce((sum, b) => sum + (b.items || []).filter((i) => i.unread).length, 0);
  const reels = Number.isFinite(Number(c.unreadReels))
    ? Number(c.unreadReels)
    : (p.reels || []).filter((r) => r.unread).length;
  const texts = Number.isFinite(Number(c.unreadTexts))
    ? Number(c.unreadTexts)
    : (p.texts || []).filter((t) => t.unread).length;
  const total = Number.isFinite(Number(c.unreadTotal))
    ? Number(c.unreadTotal)
    : design + reels + texts;
  return { design, reels, texts, guide: 0, total };
}

function renderUpdatesQueueBar() {
  const appEl = document.querySelector(".app");
  const bar = document.getElementById("updatesQueueBar");
  if (!bar) return;
  const snap = ui.mode !== "hq" ? getUpdatesQueueSnapshot() : null;
  const show = Boolean(snap?.active && snap.current);
  appEl?.classList.toggle("in-updates-queue", show);
  bar.hidden = !show;
  if (!show) {
    bar.innerHTML = "";
    return;
  }
  const cur = snap.current;
  const modeLabel = cur.mode === "design" ? tr("modeDesign") : cur.mode === "reels" ? tr("modeVideo") : tr("modeCopy");
  const roundLabel = cur.round > 1 ? `r${cur.round}` : tr("newRoundBadge");
  const remLabel = snap.unreadRemaining > 0
    ? trCount("updatesRemaining", { count: snap.unreadRemaining })
    : tr("allReadInQueue");
  bar.innerHTML = `
    <span class="uq-lead">
      <span class="dot unread" aria-hidden="true"></span>
      <span class="uq-label">${tr("updatesInbox")}</span>
      <span class="uq-pos mono">${snap.index + 1}/${snap.total}</span>
      <span class="uq-rem ${snap.unreadRemaining === 0 ? "done" : ""}">${esc(remLabel)}</span>
    </span>
    <span class="uq-sep" aria-hidden="true"></span>
    <span class="uq-ctx">
      <span class="uq-proj"><span class="sw" style="background:${esc(cur.accent)}"></span><span class="uq-proj-name">${esc(cur.projectName)}</span></span>
      <span class="uq-mode">${esc(modeLabel)}</span>
      <span class="uq-round mono">${esc(roundLabel)}</span>
      ${cur.agentNote ? `<span class="uq-note" title="${esc(cur.agentNote)}">${esc(cur.agentNote)}</span>` : ""}
    </span>
    <span class="uq-acts">
      <button type="button" class="uq-btn icon" id="btnUqPrev" data-tip="${tr("previousUpdate")}" data-kbd="←" aria-label="${tr("previousUpdate")}" ${snap.index <= 0 ? "disabled" : ""}>${ic("left")}</button>
      <button type="button" class="uq-btn icon" id="btnUqNext" data-tip="${tr("nextUpdate")}" data-kbd="→" aria-label="${tr("nextUpdate")}" ${snap.index >= snap.total - 1 && snap.unreadRemaining === 0 ? "disabled" : ""}>${ic("right")}</button>
      <button type="button" class="uq-btn" id="btnUqInbox">${tr("viewUpdatesList")}</button>
      <button type="button" class="uq-btn icon" id="btnUqExit" title="${tr("exitUpdatesQueue")}" aria-label="${tr("exitUpdatesQueue")}">${ic("x")}</button>
    </span>
  `;
  bar.querySelector("#btnUqPrev")?.addEventListener("click", () => stepUpdatesQueue(-1));
  bar.querySelector("#btnUqNext")?.addEventListener("click", () => stepUpdatesQueue(1));
  bar.querySelector("#btnUqInbox")?.addEventListener("click", () => switchMode("hq"));
  bar.querySelector("#btnUqExit")?.addEventListener("click", () => {
    exitUpdatesQueue();
    renderAll();
  });
}

export function renderChrome() {
  reconcileUpdatesQueue(ui.state);
  const proj = currentProject();
  const isHq = ui.mode === "hq";
  document.querySelector(".app")?.classList.toggle("is-hq", isHq);

  const allUnread = totalUnreadCount(ui.state);
  const btnHq = document.getElementById("btnHq");
  if (btnHq) {
    btnHq.innerHTML = `${ic("grid")}${allUnread > 0 ? `<span class="hq-btn-dot" aria-hidden="true"></span>` : ""}`;
    btnHq.classList.toggle("on", isHq);
    btnHq.classList.toggle("has-unread", allUnread > 0);
    btnHq.setAttribute("aria-pressed", String(isHq));
    const hqTip = allUnread > 0 ? trCount("portfolioHqWithUpdates", { count: allUnread }) : tr("portfolioHq");
    btnHq.dataset.tip = hqTip;
    btnHq.setAttribute("aria-label", hqTip);
  }
  renderUpdatesQueueBar();
  syncSysButtonIndicator();

  if (proj) {
    ui.projectId = proj.id;
    safeSet("ls_project", proj.id);
  }
  const color = proj?.brand?.palette?.primary || "#c66b3d";
  document.documentElement.style.setProperty("--accent", color);

  const projects = ui.state?.projects || [];
  const tabs = document.getElementById("projTabs");
  if (tabs) {
    tabs.innerHTML = projects.map((p) => {
      const activeCount = activeWorkCountsForProject(p).total;
      const u = unreadCountsForProject(p);
      const uTitle = u.total > 0 ? trCount("updatedByAgent", { count: u.total }) : "";
      const isOn = !isHq && proj && p.id === proj.id;
      return `<button class="tab ${isOn ? "on" : ""}" data-proj="${esc(p.id)}" type="button"${uTitle ? ` title="${esc(`${p.name} · ${uTitle}`)}"` : ""}>
        <span class="sw" style="background:${esc(p.brand?.palette?.primary || "#888")}"></span>${esc(p.name)}${activeCount ? `<span class="n" title="${tr("itemsToDoOrAdjust")}">${activeCount}</span>` : ""}${u.total > 0 ? `<span class="unread-dot" title="${esc(uTitle)}" aria-label="${esc(uTitle)}"></span>` : ""}
      </button>`;
    }).join("");
    tabs.querySelectorAll("[data-proj]").forEach((b) => {
      b.onclick = () => switchProject(b.dataset.proj);
    });
  }

  const hqModel = isHq ? buildHqModel() : null;
  const projActiveCount = proj ? activeWorkCountsForProject(proj).total : 0;
  const projUnread = proj ? unreadCountsForProject(proj) : { design: 0, reels: 0, texts: 0, guide: 0, total: 0 };
  const mobBtn = document.getElementById("btnMobileProj");
  if (mobBtn) {
    mobBtn.classList.toggle("on", ui.mobileProjOpen);
    mobBtn.setAttribute("aria-expanded", String(ui.mobileProjOpen));
    if (isHq) {
      const tot = hqModel?.totalPending || 0;
      const totU = hqModel?.totalUnread || 0;
      mobBtn.setAttribute("aria-label", tr("portfolioHqPendingTapToSwitchProjects", { tot }));
      mobBtn.innerHTML = `<span class="mp-name">${tr("portfolio")}</span>${tot ? `<span class="mp-n">${tot}</span>` : ""}${totU > 0 ? `<span class="unread-dot" title="${esc(trCount("updatedByAgent", { count: totU }))}" aria-hidden="true"></span>` : ""}<svg class="i mp-chev" viewBox="0 0 24 24" aria-hidden="true">${ICONS.chevronDown}</svg>`;
    } else if (proj) {
      const uTitle = projUnread.total > 0 ? trCount("updatedByAgent", { count: projUnread.total }) : "";
      mobBtn.setAttribute("aria-label", tr("currentProjectTapToSwitch", { first: proj.name, second: uTitle ? ` (${uTitle})` : "" }));
      mobBtn.innerHTML = `<span class="sw" style="background:${esc(color)}"></span><span class="mp-name">${esc(proj.name)}</span>${projActiveCount ? `<span class="mp-n">${projActiveCount}</span>` : ""}${projUnread.total > 0 ? `<span class="unread-dot" title="${esc(uTitle)}" aria-hidden="true"></span>` : ""}<svg class="i mp-chev" viewBox="0 0 24 24" aria-hidden="true">${ICONS.chevronDown}</svg>`;
    }
  }
  const mobPop = document.getElementById("mobileProjPop");
  if (mobPop) {
    mobPop.classList.toggle("open", ui.mobileProjOpen);
    mobPop.innerHTML = projects.map((p) => {
      const activeCount = activeWorkCountsForProject(p).total;
      const u = unreadCountsForProject(p);
      const uTitle = u.total > 0 ? trCount("updatedByAgent", { count: u.total }) : "";
      const on = !isHq && proj && p.id === proj.id;
      return `<button type="button" role="option" aria-selected="${on}" class="mob-proj-opt ${on ? "on" : ""}" data-mob-proj="${esc(p.id)}">
        <span class="sw" style="background:${esc(p.brand?.palette?.primary || "#888")}"></span>
        <span class="mp-label">${esc(p.name)}</span>
        ${u.total > 0 ? `<span class="unread-dot" title="${esc(uTitle)}" aria-hidden="true"></span>` : ""}
        ${activeCount ? `<span class="mp-badge">${activeCount}</span>` : ""}
        ${on ? `<span class="mp-check" aria-hidden="true">${ic("check")}</span>` : ""}
      </button>`;
    }).join("");
    mobPop.querySelectorAll("[data-mob-proj]").forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        switchProject(b.dataset.mobProj);
      };
    });
  }

  const counts = proj ? activeWorkCountsForProject(proj) : { design: 0, reels: 0, texts: 0, guide: 0 };
  const modeTabsEl = document.getElementById("modeTabs");
  if (modeTabsEl) {
    modeTabsEl.innerHTML = MODES.map((m, idx) => {
      const uN = projUnread[m.id] || 0;
      const uTitle = uN > 0 ? trCount("updatedByAgent", { count: uN }) : "";
      return `
      <button class="tab ${ui.mode === m.id ? "on" : ""}" data-mode="${m.id}" type="button" title="${m.label} (⌥${idx + 1})${counts[m.id] ? " " + tr("toDoOrAdjust", { value: counts[m.id] }) : ""}${uTitle ? ` · ${uTitle}` : ""}">
        ${ic(m.icon)}<span class="t">${m.label}</span>${counts[m.id] ? `<span class="n">${counts[m.id]}</span>` : ""}${uN > 0 ? `<span class="unread-dot" title="${esc(uTitle)}" aria-label="${esc(uTitle)}"></span>` : ""}
      </button>`;
    }).join("");
    modeTabsEl.querySelectorAll("[data-mode]").forEach((t) => {
      t.onclick = () => switchMode(t.dataset.mode);
    });
  }
}

/* ───────── Render e estado ───────── */
export function bindSharedAnnotations(proj) {
  const main = document.getElementById("main");
  main.querySelectorAll("[data-resolve]").forEach((b) => {
    b.onclick = async () => {
      const res = await send(projPath(proj, `/annotations/${encodeURIComponent(b.dataset.resolve)}`), "PATCH", { status: "resolved" });
      if (res?.state) applyState(res.state, { force: true });
      else await refreshState();
    };
  });
  main.querySelectorAll("[data-promote]").forEach((b) => {
    b.onclick = async () => {
      const res = await send(projPath(proj, `/annotations/${encodeURIComponent(b.dataset.promote)}`), "PATCH", { promoteToTaste: true });
      toast(tr("nowAProjectRule"));
      if (res?.state) applyState(res.state, { force: true });
      else await refreshState();
    };
  });
  main.querySelectorAll("[data-del-ann]").forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      const annId = b.dataset.delAnn;
      const existing = (proj.annotations || []).find((a) => a.id === annId);
      const res = await req(projPath(proj, `/annotations/${encodeURIComponent(annId)}`), { method: "DELETE" });
      forgetReelAnnotationCache(annId);
      if (reelLiveNote.annId === annId) resetReelLiveNoteState();
      if (existing) {
        pushAnnotationUndo(ui.mode, proj.id, { kind: "delete", ann: existing }, {
          onUndone: () => rememberReelAnnotationCache(annId, existing.text || ""),
        });
      }
      toast(tr("noteRemovedZToUndo"));
      if (res?.state) applyState(res.state, { force: true });
      else await refreshState();
    };
  });
}

const VIEWS = {
  hq: [renderHq, bindHq],
  design: [renderDesign, bindDesign],
  reels: [renderReels, bindReels],
  texts: [renderTexts, proj => bindTexts(proj, openCommandPalette)],
  guide: [renderGuide, bindGuide],
};

export function renderAll() {
  if (!ui.state) return;
  if (runtime.activeVaCleanup) { runtime.activeVaCleanup(); runtime.activeVaCleanup = null; }
  const projBeforeChrome = currentProject();
  const isFirstRender = !runtime.initialSessionApplied && Boolean(projBeforeChrome);
  if (isFirstRender) {
    runtime.initialSessionApplied = true;
    if (runtime.pendingDeepLink?.hasAny) {
      const dl = runtime.pendingDeepLink;
      runtime.pendingDeepLink = null;
      applyDeepLinkToState(dl);
    } else {
      restoreProjectSession(projBeforeChrome, { includeGlobal: true });
    }
  }
  renderChrome();
  const proj = currentProject();
  const main = document.getElementById("main");
  if (!proj && ui.mode !== "hq") { main.innerHTML = `<div class="empty"><h3>${tr("noProjects")}</h3></div>`; return; }

  // Preserva campo em edição, o <video> ativo, o <eyeball-inspector> e os carrosséis (<img>) quando o SSE/real-time ou ←/→ re-renderizam a tela.
  const ae = document.activeElement;
  const keep = ae && ae.id && main.contains(ae) && "value" in ae
    ? {
        el: ae,
        isTextarea: ae.tagName === "TEXTAREA",
        id: ae.id,
        value: ae.value,
        start: ae.selectionStart,
        end: ae.selectionEnd,
        scrollTop: ae.scrollTop,
        scrollLeft: ae.scrollLeft,
        itemKey: ae.dataset?.itemKey || null,
      }
    : null;
  const scrollers = [...main.querySelectorAll(".scroll, .rpanel, .drawer-body, .rlist, .tstage, .tpanel, .tlist, .filmstrip-track, .ov-stage")].map((el) => ({ el, top: el.scrollTop, left: el.scrollLeft }));
  hideFsHoverCard();
  const existingTextarea = keep?.isTextarea ? keep.el : null;
  if (existingTextarea) {
    existingTextarea.dataset.preservingDom = "1";
    existingTextarea.remove();
  }
  const existingVideo = ui.mode === "reels" ? document.getElementById("reelPlayer") : null;
  const existingVideoState = existingVideo
    ? {
        time: Number(existingVideo.currentTime || 0),
        paused: Boolean(existingVideo.paused),
        rate: Number(existingVideo.playbackRate || 1),
      }
    : null;
  if (existingVideo) existingVideo.remove();
  const existingPrevVideo = ui.mode === "reels" ? document.getElementById("reelPrevPlayer") : null;
  const existingPrevState = existingPrevVideo
    ? {
        time: Number(existingPrevVideo.currentTime || 0),
        paused: Boolean(existingPrevVideo.paused),
        rate: Number(existingPrevVideo.playbackRate || 1),
      }
    : null;
  if (existingPrevVideo) existingPrevVideo.remove();
  const existingDiffCanvas = ui.mode === "reels" ? document.getElementById("reelDiffCanvas") : null;
  if (existingDiffCanvas) existingDiffCanvas.remove();
  const existingInspector = ui.mode === "design" ? document.getElementById("designInspector") : null;
  if (existingInspector) existingInspector.remove();
  const existingDesignTrack = ui.mode === "design" ? document.getElementById("designStripTrack") : null;
  if (existingDesignTrack) existingDesignTrack.remove();
  const existingReelTrack = ui.mode === "reels" ? document.getElementById("reelStripTrack") : null;
  if (existingReelTrack) existingReelTrack.remove();
  const existingTextTrack = ui.mode === "texts" ? document.getElementById("textStripTrack") : null;
  if (existingTextTrack) existingTextTrack.remove();
  const recPlayersSnap = snapshotRecPlayers(main);

  const [render, bind] = VIEWS[ui.mode] || VIEWS.design;
  const languageChanged = main.lang !== getLang();
  main.lang = getLang();
  // Note autosaves can update ui.state while the reviewer is still looking at the old content.
  runtime.displayedReview = null;
  main.innerHTML = render(proj);
  restoreRecPlayers(main, recPlayersSnap);

  let preservedTextarea = null;
  if (existingTextarea) {
    const freshTa = document.getElementById(keep.id);
    if (freshTa && (!keep.itemKey || freshTa.dataset?.itemKey === keep.itemKey)) {
      for (const attr of [...freshTa.attributes]) {
        if (
          attr.name.startsWith("data-") &&
          attr.name !== "data-preserving-dom" &&
          attr.name !== "data-focus-baseline" &&
          attr.name !== "data-edited-since-focus"
        ) {
          existingTextarea.setAttribute(attr.name, attr.value);
        }
      }
      if (languageChanged) existingTextarea.placeholder = freshTa.placeholder;
      freshTa.replaceWith(existingTextarea);
      preservedTextarea = existingTextarea;
    } else {
      delete existingTextarea.dataset.preservingDom;
    }
  }

  if (existingVideo && ui.mode === "reels") {
    const freshVideo = document.getElementById("reelPlayer");
    const prevMedia = existingVideo.dataset.mediaSrc || existingVideo.dataset.src || "";
    const nextMedia = freshVideo?.dataset?.mediaSrc || freshVideo?.dataset?.src || "";
    if (
      freshVideo &&
      freshVideo.dataset.reelId === existingVideo.dataset.reelId &&
      prevMedia === nextMedia
    ) {
      freshVideo.replaceWith(existingVideo);
      if (existingVideoState) {
        if (Number.isFinite(existingVideoState.time) && Math.abs((existingVideo.currentTime || 0) - existingVideoState.time) > 0.05) {
          try { existingVideo.currentTime = existingVideoState.time; } catch {}
        }
        existingVideo.playbackRate = existingVideoState.rate || ui.reelSpeed || 1;
        if (!existingVideoState.paused && existingVideo.paused) {
          existingVideo.play().catch(() => {});
        }
      }
    }
  }
  if (existingPrevVideo && ui.mode === "reels") {
    const freshPrev = document.getElementById("reelPrevPlayer");
    if (
      freshPrev &&
      freshPrev.dataset.reelId === existingPrevVideo.dataset.reelId &&
      (existingPrevVideo.dataset.prevSrc || "") === (freshPrev.dataset.prevSrc || "")
    ) {
      existingPrevVideo.hidden = freshPrev.hidden;
      if (freshPrev.preload === "auto" && existingPrevVideo.preload !== "auto") {
        existingPrevVideo.preload = "auto";
      }
      freshPrev.replaceWith(existingPrevVideo);
      if (existingPrevState) {
        if (Number.isFinite(existingPrevState.time) && Math.abs((existingPrevVideo.currentTime || 0) - existingPrevState.time) > 0.05) {
          try { existingPrevVideo.currentTime = existingPrevState.time; } catch {}
        }
        existingPrevVideo.playbackRate = existingPrevState.rate || ui.reelSpeed || 1;
        if (!existingPrevVideo.hidden && !existingPrevState.paused && existingPrevVideo.paused) {
          existingPrevVideo.play().catch(() => {});
        }
      }
    }
  }
  if (existingDiffCanvas && ui.mode === "reels") {
    const freshCanvas = document.getElementById("reelDiffCanvas");
    if (
      freshCanvas &&
      freshCanvas.dataset.reelId === existingDiffCanvas.dataset.reelId &&
      (existingDiffCanvas.dataset.mediaSrc || "") === (freshCanvas.dataset.mediaSrc || "") &&
      (existingDiffCanvas.dataset.prevSrc || "") === (freshCanvas.dataset.prevSrc || "")
    ) {
      existingDiffCanvas.hidden = freshCanvas.hidden;
      freshCanvas.replaceWith(existingDiffCanvas);
    }
  }
  if (existingInspector && ui.mode === "design") {
    const freshInspector = document.getElementById("designInspector");
    if (freshInspector) {
      freshInspector.replaceWith(existingInspector);
    }
  }
  if (existingDesignTrack && ui.mode === "design") {
    const freshTrack = document.getElementById("designStripTrack");
    if (!languageChanged && freshTrack && freshTrack.dataset.stripSig === existingDesignTrack.dataset.stripSig) {
      const freshByIdx = new Map();
      freshTrack.querySelectorAll("[data-design-idx]").forEach((btn) => {
        freshByIdx.set(btn.dataset.designIdx, btn);
      });
      existingDesignTrack.querySelectorAll("[data-design-idx]").forEach((btn) => {
        const freshBtn = freshByIdx.get(btn.dataset.designIdx);
        btn.classList.toggle("on", Number(btn.dataset.designIdx) === ui.designIdx);
        if (!freshBtn) return;
        const bkt = freshBtn.dataset.bkt || "";
        const unread = freshBtn.dataset.unread === "1";
        const hasAlert = freshBtn.dataset.alert === "1";
        if (btn.dataset.bkt !== bkt) {
          btn.dataset.bkt = bkt;
          btn.classList.toggle("out", bkt === "out");
          btn.classList.toggle("unchanged", bkt === "unchanged");
          const dot = btn.querySelector(".fs-dot");
          if (dot) dot.className = `fs-dot dot ${bkt}`;
        }
        if (btn.dataset.unread !== (unread ? "1" : "0")) {
          btn.dataset.unread = unread ? "1" : "0";
          btn.classList.toggle("is-unread", unread);
          const uDot = btn.querySelector(".fs-unread-dot");
          if (unread && !uDot) {
            const el = document.createElement("span");
            el.className = "fs-unread-dot";
            el.setAttribute("aria-hidden", "true");
            btn.appendChild(el);
          } else if (!unread && uDot) {
            uDot.remove();
          }
        }
        if (btn.dataset.alert !== (hasAlert ? "1" : "0")) {
          btn.dataset.alert = hasAlert ? "1" : "0";
          const aDot = btn.querySelector(".fs-alert-dot");
          if (hasAlert && !aDot) {
            const el = document.createElement("span");
            el.className = "fs-alert-dot";
            el.setAttribute("aria-hidden", "true");
            btn.appendChild(el);
          } else if (!hasAlert && aDot) {
            aDot.remove();
          }
        }
        const nextLabel = freshBtn.getAttribute("aria-label");
        if (nextLabel && btn.getAttribute("aria-label") !== nextLabel) {
          btn.setAttribute("aria-label", nextLabel);
        }
      });
      freshTrack.replaceWith(existingDesignTrack);
    }
  }
  if (existingReelTrack && ui.mode === "reels") {
    const freshTrack = document.getElementById("reelStripTrack");
    if (!languageChanged && freshTrack && freshTrack.dataset.stripSig === existingReelTrack.dataset.stripSig) {
      freshTrack.replaceWith(existingReelTrack);
      existingReelTrack.querySelectorAll("[data-reel]").forEach((btn) => {
        btn.classList.toggle("on", btn.dataset.reel === ui.reelId);
      });
    }
  }
  if (existingTextTrack && ui.mode === "texts") {
    const freshTrack = document.getElementById("textStripTrack");
    if (!languageChanged && freshTrack && freshTrack.dataset.stripSig === existingTextTrack.dataset.stripSig) {
      freshTrack.replaceWith(existingTextTrack);
      existingTextTrack.querySelectorAll("[data-tkey]").forEach((btn) => {
        btn.classList.toggle("on", btn.dataset.tkey === ui.textKey);
      });
    }
  }

  bind(proj);
  syncActiveVoiceUi();
  if (proj) bindSharedAnnotations(proj);
  bindRecTriggers(main);
  if (proj) hydrateRecordingCards(proj, main);
  reattachRecorderUi();
  if (ui.rec.active) notifyRecContextChange();
  syncDraftBadges();
  saveSessionState();
  syncAutoMarkSeen();

  main.querySelectorAll(".scroll, .rpanel, .drawer-body, .rlist, .tstage, .tpanel, .tlist, .filmstrip-track, .ov-stage").forEach((el, i) => {
    if (scrollers[i]?.top) el.scrollTop = scrollers[i].top;
    if (scrollers[i]?.left) el.scrollLeft = scrollers[i].left;
  });
  if (keep) {
    const el = preservedTextarea || document.getElementById(keep.id);
    if (el && (!keep.itemKey || el.dataset?.itemKey === keep.itemKey)) {
      if (!preservedTextarea) {
        el.value = keep.value;
      }
      el.focus({ preventScroll: true });
      try { el.setSelectionRange(keep.start, keep.end); } catch {}
      el.scrollTop = keep.scrollTop;
      el.scrollLeft = keep.scrollLeft;
      if (preservedTextarea) {
        delete preservedTextarea.dataset.preservingDom;
      }
      requestAnimationFrame(() => {
        if (document.activeElement === el) {
          el.scrollTop = keep.scrollTop;
          el.scrollLeft = keep.scrollLeft;
        }
      });
    } else if (preservedTextarea) {
      delete preservedTextarea.dataset.preservingDom;
    }
  } else if (isFirstRender) {
    let restoredFromReload = false;
    try {
      const rawFocus = sessionStorage.getItem(RELOAD_FOCUS_KEY);
      if (rawFocus) {
        sessionStorage.removeItem(RELOAD_FOCUS_KEY);
        const rf = JSON.parse(rawFocus);
        const el = rf?.id ? document.getElementById(rf.id) : null;
        if (el && (!rf.itemKey || el.dataset?.itemKey === rf.itemKey)) {
          el.focus({ preventScroll: true });
          if (typeof rf.start === "number" && typeof rf.end === "number") {
            try { el.setSelectionRange(rf.start, rf.end); } catch {}
          }
          restoredFromReload = true;
        }
      }
    } catch {}
    if (!restoredFromReload && hasActiveScreenDraft()) {
      toast(tr("draftRecovered"));
    }
    if (!runtime.pendingDraftsSyncedOnce) {
      runtime.pendingDraftsSyncedOnce = true;
      syncPendingDesignDraftsToServer();
    }
  }
}

export function isMainTextareaFocused() {
  const ae = document.activeElement;
  const main = document.getElementById("main");
  return Boolean(ae && ae.tagName === "TEXTAREA" && ae.id && main && main.contains(ae));
}

export function isTextSelectionPopoverOpen() {
  return Boolean(document.querySelector(".va-pop"));
}

export function applyState(nextState, { force = false, beforeRender = null } = {}) {
  if (!nextState || typeof nextState !== "object") return false;
  if (
    nextState.uiVersion &&
    window.__STUDIO_UI_VERSION__ &&
    nextState.uiVersion !== window.__STUDIO_UI_VERSION__
  ) {
    if (isRecBusy() || ((ui.recording || ui.frameAnnotating) && !force)) {
      ui.pendingState = nextState;
      return false;
    }
    flushActiveDesignAutoSave({ keepalive: true });
    flushActiveReelNoteAutoSave({ keepalive: true });
    flushActiveVaTextNoteAutoSave({ keepalive: true });
    flushAllVisibleDrafts();
    saveSessionState();
    const ae = document.activeElement;
    if (ae && ae.id && "value" in ae) {
      try {
        sessionStorage.setItem(RELOAD_FOCUS_KEY, JSON.stringify({
          id: ae.id,
          start: ae.selectionStart,
          end: ae.selectionEnd,
          itemKey: ae.dataset?.itemKey || null,
        }));
      } catch {}
    }
    runtime.isIntentionalReload = true;
    const u = new URL(location.href);
    u.searchParams.set("v", nextState.uiVersion);
    location.replace(u.toString());
    return false;
  }
  if ((ui.recording || isRecBusy() || ui.reframing || ui.vaNoteEditing || ui.frameAnnotating || isMainTextareaFocused() || isTextSelectionPopoverOpen()) && !force) {
    ui.pendingState = nextState;
    return false;
  }
  if (!force && ui.state && nextState.revision && nextState.revision === runtime.lastAppliedRevision) {
    return false;
  }
  if (!runtime.savingLanguage) syncLangFromState(nextState);
  ui.state = nextState;
  if (nextState.recordingSettings?.recordingDefaultScope) {
    setRecDefaultScopeLocal(nextState.recordingSettings.recordingDefaultScope);
  }
  if (nextState.hq) runtime.hqData = null;
  ui.pendingState = null;
  runtime.lastAppliedRevision = nextState.revision || "";
  beforeRender?.();
  renderAll();
  if (ui.sysOpen) renderSysPop();
  return true;
}

let eventSource = null;

let sseReconnectTimer = null;

let sseFallbackTimer = null;

export function closeSSE() {
  if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
  if (eventSource) {
    try { eventSource.close(); } catch {}
    eventSource = null;
  }
  runtime.sseConnected = false;
}

export function connectSSE() {
  closeSSE();
  const dot = document.getElementById("sseDot");
  if (typeof EventSource === "undefined") {
    if (!sseFallbackTimer) sseFallbackTimer = setInterval(() => refreshState().catch(() => {}), 3000);
    return;
  }
  const es = new EventSource(apiUrl("/api/events"));
  eventSource = es;
  es.onopen = () => {
    const wasOffline = !runtime.sseConnected;
    runtime.sseConnected = true;
    dot?.classList.remove("off");
    if (ui.sysOpen) renderSysPop();
    if (sseFallbackTimer) { clearInterval(sseFallbackTimer); sseFallbackTimer = null; }
    if (wasOffline) refreshState().catch(() => {});
  };
  es.addEventListener("snapshot", (ev) => {
    runtime.sseConnected = true;
    dot?.classList.remove("off");
    if (sseFallbackTimer) { clearInterval(sseFallbackTimer); sseFallbackTimer = null; }
    try {
      applyState(JSON.parse(ev.data));
    } catch {}
  });
  es.addEventListener("state", (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (ui.state && msg.revision === runtime.lastAppliedRevision) return;
      refreshState().catch(() => {});
    } catch {}
  });
  es.onerror = () => {
    runtime.sseConnected = false;
    dot?.classList.add("off");
    if (ui.sysOpen) renderSysPop();
    if (!sseFallbackTimer) sseFallbackTimer = setInterval(() => refreshState().catch(() => {}), 4000);
    if (es.readyState === EventSource.CLOSED && !sseReconnectTimer) {
      sseReconnectTimer = setTimeout(connectSSE, 2000);
    }
  };
}

export function ensureLiveSync(forceFetch = false) {
  if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
    connectSSE();
  }
  if (forceFetch) refreshState().catch(() => {});
}
