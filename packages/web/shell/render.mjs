import { closeSSE, configureLiveSync, connectSSE, ensureLiveSync } from "../core/live-sync.mjs";
import { renderFeedbackReady } from "../ui/feedback-ready.mjs";
import { openCommandPalette } from "./command-palette.mjs";
import { refreshState } from "../core/runtime.mjs";
import { getLang, syncLangFromState, t as tr, tCount as trCount } from "../core/i18n.mjs";
// Rendering and live sync: chrome, view dispatch, applyState/refreshState and shared SSE wiring.
import {
  MODES, RELOAD_FOCUS_KEY, currentProject, esc, flushAllVisibleDrafts, hasActiveScreenDraft,
  isRecBusy, projPath, req, runtime, safeSet, send, syncDraftBadges, toast, ui,
} from "../core/context.mjs";
import { applyDeepLinkToState, restoreProjectSession, saveSessionState } from "../core/deep-link.mjs";
import { cancelAutoMarkSeen, syncAutoMarkSeen } from "../core/seen.mjs";
import {
  exitUpdatesQueue, getUpdatesQueueSnapshot, reconcileUpdatesQueue, stepUpdatesQueue, totalUnreadCount,
} from "../core/updates-queue.mjs";
import { bindDesign } from "../modules/design/bind.mjs";
import { flushActiveDesignAutoSave, syncPendingDesignDraftsToServer } from "../modules/design/decisions.mjs";
import { renderDesign, syncDesignStripTiles } from "../modules/design/view.mjs";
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
import { canvasShowing, lensAvailable } from "../modules/canvas/lens.mjs";
import { releaseCanvasLens, renderCanvasLens } from "../modules/canvas/view.mjs";
import { switchLens, switchMode, switchProject } from "./navigation.mjs";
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

// Stage | Canvas appears only for reviewers who opted into the Spatial Canvas experiment.
function renderLensToggle() {
  const el = document.getElementById("viewLensToggle");
  if (!el) return;
  const show = lensAvailable() && ["design", "reels", "texts"].includes(ui.mode) && Boolean(currentProject());
  el.hidden = !show;
  document.querySelector(".hdr")?.classList.toggle("has-lens", show);
  if (!show) {
    el.innerHTML = "";
    return;
  }
  const active = ui.view === "canvas" ? "canvas" : "stage";
  el.setAttribute("aria-label", tr("viewLens"));
  el.innerHTML = [["stage", "carousel", tr("stage")], ["canvas", "board", tr("canvasLensCanvas")]].map(([id, icon, label]) =>
    `<button type="button" data-lens-view="${id}" aria-pressed="${active === id}" class="${active === id ? "on" : ""}" title="${tr(id === "canvas" ? "switchToCanvas" : "switchToStage")}">${ic(icon)}<span>${label}</span></button>`).join("");
  el.querySelectorAll("[data-lens-view]").forEach((b) => {
    b.onclick = () => switchLens(b.dataset.lensView);
  });
}

export function renderChrome() {
  renderFeedbackReady(ui.state?.feedbackReady);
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
  renderLensToggle();

  if (proj) {
    ui.projectId = proj.id;
    safeSet("ls_project", proj.id);
  }
  const color = proj?.brand?.palette?.primary || "#c66b3d";
  document.documentElement.style.setProperty("--accent", color);

  const projects = ui.state?.projects || [];
  const workCountsByProj = new Map();
  const unreadByProj = new Map();
  for (const p of projects) {
    workCountsByProj.set(p.id, activeWorkCountsForProject(p));
    unreadByProj.set(p.id, unreadCountsForProject(p));
  }
  const tabs = document.getElementById("projTabs");
  if (tabs) {
    tabs.innerHTML = projects.map((p) => {
      const activeCount = workCountsByProj.get(p.id)?.total || 0;
      const u = unreadByProj.get(p.id);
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
  const projWork = proj ? (workCountsByProj.get(proj.id) || activeWorkCountsForProject(proj)) : { design: 0, reels: 0, texts: 0, guide: 0, total: 0 };
  const projActiveCount = projWork.total;
  const projUnread = proj ? (unreadByProj.get(proj.id) || unreadCountsForProject(proj)) : { design: 0, reels: 0, texts: 0, guide: 0, total: 0 };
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
      const activeCount = workCountsByProj.get(p.id)?.total || 0;
      const u = unreadByProj.get(p.id);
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

  const counts = projWork;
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

function replaceSiblingsAround(parent, anchor, nextParent, nextAnchor) {
  const before = [];
  const after = [];
  let passed = false;
  for (const child of [...nextParent.childNodes]) {
    if (child === nextAnchor) { passed = true; continue; }
    if (passed) after.push(child);
    else before.push(child);
  }
  for (const child of [...parent.childNodes]) {
    if (child !== anchor) child.remove();
  }
  for (const node of before) parent.insertBefore(node, anchor);
  for (const node of after) parent.appendChild(node);
}

// Keep a mounted HTML preview <iframe> attached to the live document across full-screen
// toggles, SSE snapshots, and decision updates so internal lightboxes/scroll/state never reload.
function patchDesignKeepingInteractiveFrame(main, nextHtml) {
  const liveDz = main.firstElementChild?.id === "dz" ? main.firstElementChild : null;
  const liveStage = liveDz?.querySelector(":scope > #interactiveStage") || null;
  const liveWrap = liveStage?.querySelector(":scope > #interactiveWrap") || null;
  const liveFrame = liveWrap?.querySelector(":scope > #interactiveFrame") || null;
  const liveKey = liveFrame?.dataset?.previewKey || "";
  if (!liveFrame || !liveKey) return false;

  const tpl = document.createElement("template");
  tpl.innerHTML = nextHtml;
  const nextDz = tpl.content.firstElementChild?.id === "dz" ? tpl.content.firstElementChild : null;
  const nextStage = nextDz?.querySelector(":scope > #interactiveStage") || null;
  const nextWrap = nextStage?.querySelector(":scope > #interactiveWrap") || null;
  const nextFrame = nextWrap?.querySelector(":scope > #interactiveFrame") || null;
  if (!nextFrame || nextFrame.dataset.previewKey !== liveKey) return false;

  liveDz.className = nextDz.className;
  replaceSiblingsAround(liveDz, liveStage, nextDz, nextStage);

  liveStage.className = nextStage.className;
  replaceSiblingsAround(liveStage, liveWrap, nextStage, nextWrap);

  liveWrap.className = nextWrap.className;
  for (const attr of ["data-vp", "data-decision-state"]) {
    const val = nextWrap.getAttribute(attr);
    if (val !== null) liveWrap.setAttribute(attr, val);
    else liveWrap.removeAttribute(attr);
  }
  replaceSiblingsAround(liveWrap, liveFrame, nextWrap, nextFrame);

  const nextTitle = nextFrame.getAttribute("title");
  if (nextTitle !== null && liveFrame.getAttribute("title") !== nextTitle) {
    liveFrame.setAttribute("title", nextTitle);
  }
  return true;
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

  // Canvas lens: the board owns #main and patches itself, so none of the Stage re-render work applies.
  document.querySelector(".app")?.classList.toggle("is-canvas", canvasShowing());
  if (canvasShowing()) {
    cancelAutoMarkSeen();
    hideFsHoverCard();
    renderCanvasLens(proj, main);
    saveSessionState();
    return;
  }
  releaseCanvasLens();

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
  runtime.reusableDesignStripSig = (!languageChanged && ui.mode === "design" && existingDesignTrack?.dataset?.stripSig)
    ? existingDesignTrack.dataset.stripSig
    : "";
  let nextHtml;
  try {
    nextHtml = render(proj);
  } finally {
    runtime.reusableDesignStripSig = "";
  }
  const keptInteractiveFrame = ui.mode === "design" && patchDesignKeepingInteractiveFrame(main, nextHtml);
  if (!keptInteractiveFrame) {
    main.innerHTML = nextHtml;
  }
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
      syncDesignStripTiles(existingDesignTrack, proj);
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

function isOlderState(candidate, reference) {
  if (!candidate || !reference || typeof candidate !== "object" || typeof reference !== "object") return false;
  if (!reference.serverInstanceId || candidate.serverInstanceId !== reference.serverInstanceId) return false;
  return Number.isFinite(reference.stateSeq) && Number.isFinite(candidate.stateSeq) && candidate.stateSeq < reference.stateSeq;
}

export function isStaleStateSnapshot(nextState) {
  return isOlderState(nextState, ui.state);
}

export function applyState(nextState, { force = false, beforeRender = null } = {}) {
  if (!nextState || typeof nextState !== "object") return false;
  if (isOlderState(nextState, ui.state)) {
    if (beforeRender) {
      beforeRender();
      renderAll();
      if (ui.sysOpen) renderSysPop();
    }
    return false;
  }
  if (ui.pendingState && isOlderState(nextState, ui.pendingState)) {
    if (!force) return false;
    nextState = ui.pendingState;
  }
  if (
    nextState.uiVersion &&
    window.__STUDIO_UI_VERSION__ &&
    nextState.uiVersion !== window.__STUDIO_UI_VERSION__
  ) {
    if (isRecBusy() || ((ui.recording || ui.frameAnnotating) && !force)) {
      if (!ui.pendingState || !isOlderState(nextState, ui.pendingState)) ui.pendingState = nextState;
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
  if ((ui.recording || isRecBusy() || ui.reframing || ui.vaNoteEditing || ui.frameAnnotating || runtime.pointerDownInMain || isMainTextareaFocused() || isTextSelectionPopoverOpen()) && !force) {
    if (!ui.pendingState || !isOlderState(nextState, ui.pendingState)) ui.pendingState = nextState;
    return false;
  }
  if (!force && ui.state && nextState.revision && nextState.revision === runtime.lastAppliedRevision) {
    if (!ui.pendingState || !isOlderState(nextState, ui.pendingState)) ui.pendingState = null;
    if (Number.isFinite(nextState.stateSeq) && (!Number.isFinite(ui.state.stateSeq) || nextState.stateSeq > ui.state.stateSeq)) {
      ui.state.stateSeq = nextState.stateSeq;
    }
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

configureLiveSync({
  onStatusChange: () => {
    if (ui.sysOpen) renderSysPop();
  },
});

export { closeSSE, connectSSE, ensureLiveSync };
