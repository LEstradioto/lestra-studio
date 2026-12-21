import { applyDecisionFrame } from "./appearance.mjs";
import { applyState, renderAll } from "../core/runtime.mjs";
import { getLang, queryLanguage, setLang, t as tr } from "../core/i18n.mjs";
// System popover: HQ data, server status, update channel and recording settings.
/* ───────── Portfolio HQ & System Status / Auto-Update Popover ───────── */
import {
  currentProject, esc, flushAllVisibleDrafts, formatBytes, isRecBusy, req, runtime, send, toast, ui,
} from "../core/context.mjs";
import { saveSessionState } from "../core/deep-link.mjs";
import { flushActiveDesignAutoSave } from "../modules/design/decisions.mjs";
import { flushActiveReelNoteAutoSave, flushActiveVaTextNoteAutoSave } from "../modules/reels/live-note.mjs";
import { canvasExperimentOn, setCanvasExperiment } from "../modules/canvas/lens.mjs";
import { ic } from "../ui/icons.mjs";
import { copyTextWithFeedback } from "../ui/markdown.mjs";
import { setRecDefaultScopeLocal } from "../ui/recorder.mjs";
import { canUseDisplayMedia, resolveRecDefaultScope, setToolsOpen } from "../ui/tool-rail.mjs";

export async function fetchHqData() {
  try {
    const data = await req("/api/hq");
    if (data?.ok) {
      runtime.hqData = data;
      if (ui.mode === "hq") renderAll();
    }
  } catch {
    // Keep live SSE counts when /api/hq is temporarily unavailable
  }
}

export function syncSysButtonIndicator() {
  const btn = document.getElementById("btnSys");
  if (!btn) return;
  const upd = runtime.sysStatus?.update || null;
  const hasUpdate = Boolean(upd?.updateAvailable);
  const isStale = Boolean(runtime.sysStatus?.backendStale);
  const ver = upd?.currentVersion ? `v${upd.currentVersion}` : tr("system");
  btn.classList.toggle("has-update", hasUpdate);
  btn.classList.toggle("is-stale", isStale && !hasUpdate);
  btn.classList.toggle("on", ui.sysOpen);
  btn.setAttribute("aria-expanded", String(ui.sysOpen));
  const lbl = document.getElementById("sysVerLabel");
  if (lbl) lbl.textContent = hasUpdate ? tr("update") : ver;
  const tip = hasUpdate
    ? tr("updateAvailable", { value: upd.latestVersion ? `v${upd.latestVersion}` : upd.latestSha || tr("newVersion") })
    : isStale
      ? tr("outdatedBackendRestartTheServerToSync", { ver })
      : tr("systemVersion", { ver });
  btn.dataset.tip = tip;
  btn.setAttribute("aria-label", tip);
}

export async function fetchSystemStatus({ check = false } = {}) {
  if (runtime.sysLoading && !check) return runtime.sysStatus;
  runtime.sysLoading = true;
  if (ui.sysOpen) renderSysPop();
  try {
    const data = await req(check ? "/api/system/status?check=1" : "/api/system/status");
    if (data?.ok) {
      const prevBanner = runtime.sysStatus?.restartBanner || "";
      runtime.sysStatus = prevBanner && !data.restartBanner ? { ...data, restartBanner: prevBanner } : data;
    }
  } catch (err) {
    if (check) toast(err.message || tr("couldNotCheckForUpdates"));
  } finally {
    runtime.sysLoading = false;
    syncSysButtonIndicator();
    if (ui.sysOpen) renderSysPop();
  }
  return runtime.sysStatus;
}

export function setSysPop(open) {
  ui.sysOpen = Boolean(open);
  if (ui.sysOpen) {
    setMobileProjPop(false);
    setToolsOpen(false);
  } else {
    clearTimeout(runtime.sysConfirmTimer);
    runtime.sysConfirmTimer = null;
    runtime.sysConfirmUntil = 0;
  }
  const pop = document.getElementById("sysPop");
  if (pop) pop.classList.toggle("open", ui.sysOpen);
  syncSysButtonIndicator();
  if (ui.sysOpen) {
    renderSysPop();
    fetchSystemStatus({ check: false });
  }
}

export async function switchLanguage(next) {
  if (next === getLang() || runtime.savingLanguage) return;
  const previous = getLang();
  const preview = queryLanguage();
  if (preview) {
    const url = new URL(location.href);
    url.searchParams.set("lang", next);
    history.replaceState(history.state, "", url);
  }
  runtime.savingLanguage = !preview;
  setLang(next);
  renderAll();
  if (ui.sysOpen) renderSysPop();
  if (preview) return;
  try {
    const result = await send("/api/system/settings", "POST", { language: next });
    runtime.savingLanguage = false;
    if (result.state) applyState(result.state);
  } catch {
    runtime.savingLanguage = false;
    setLang(previous);
    renderAll();
    toast(tr("languageSaveError"));
  } finally {
    if (ui.sysOpen) renderSysPop();
  }
}

async function handleChannelSwitch(nextChannel) {
  const cur = runtime.sysStatus?.update?.channel || ui.state?.updateChannel || "stable";
  if (nextChannel === cur) return;
  const prevStatus = runtime.sysStatus ? { ...runtime.sysStatus, update: { ...runtime.sysStatus.update } } : null;
  clearTimeout(runtime.sysConfirmTimer);
  runtime.sysConfirmUntil = 0;
  if (runtime.sysStatus?.update) {
    runtime.sysStatus.update.channel = nextChannel;
    renderSysPop();
  }
  try {
    const res = await send("/api/system/update/channel", "POST", { channel: nextChannel });
    if (res?.state) applyState(res.state, { force: true });
    toast(tr("channelChangedTo", { value: nextChannel === "nightly" ? "Nightly" : tr("stable") }));
    await fetchSystemStatus({ check: false });
  } catch (err) {
    if (prevStatus) runtime.sysStatus = prevStatus;
    toast(err.message || tr("couldNotChangeChannel"));
    if (ui.sysOpen) renderSysPop();
  }
}

async function handleApplyUpdate() {
  const upd = runtime.sysStatus?.update;
  if (!upd?.updateAvailable || !upd?.canAutoUpdate || runtime.sysUpdating) return;
  if (ui.recording || isRecBusy()) {
    toast(tr("stopTheActiveRecordingBeforeUpdating"));
    return;
  }
  if (upd.channel === "nightly" && Date.now() > runtime.sysConfirmUntil) {
    runtime.sysConfirmUntil = Date.now() + 4000;
    clearTimeout(runtime.sysConfirmTimer);
    runtime.sysConfirmTimer = setTimeout(() => {
      runtime.sysConfirmUntil = 0;
      if (ui.sysOpen) renderSysPop();
    }, 4050);
    renderSysPop();
    return;
  }
  clearTimeout(runtime.sysConfirmTimer);
  runtime.sysConfirmUntil = 0;
  flushActiveDesignAutoSave({ keepalive: true });
  flushActiveReelNoteAutoSave({ keepalive: true });
  flushActiveVaTextNoteAutoSave({ keepalive: true });
  flushAllVisibleDrafts();
  saveSessionState();

  runtime.sysUpdating = true;
  renderSysPop();
  try {
    const res = await send("/api/system/update/apply", "POST", { dryRun: false });
    if (res?.restartRequired) {
      runtime.sysStatus = {
        ...(runtime.sysStatus || {}),
        restartBanner: res.message || tr("restartAfterVersionChange", { first: res.fromSha || "", second: res.toSha || "" }),
      };
      toast(tr("updatedRestartStudioToLoadTheNew"));
    } else {
      toast(res?.message || tr("studioIsUpToDate"));
    }
    if (res?.state) applyState(res.state, { force: true });
    await fetchSystemStatus({ check: false });
  } catch (err) {
    toast(err.message || tr("couldNotApplyUpdate"));
  } finally {
    runtime.sysUpdating = false;
    if (ui.sysOpen) renderSysPop();
  }
}

function formatBlockReason(reason) {
  const s = String(reason || "").trim();
  if (!s) return "";
  if (s === "Dirty working tree") return tr("uncommittedLocalChanges");
  if (s === "Detached HEAD") return tr("detachedHead");
  if (s === "No origin remote") return tr("noOriginRemoteConfigured");
  if (s === "Failed to fetch origin") return tr("couldNotReachTheRemoteServer");
  if (s === "Not a Studio Git worktree") return tr("installationOutsideAStudioGitWorktree");
  if (s === "Update requires a non-fast-forward merge") return tr("divergentHistoryManualMergeRequired");
  return s;
}

async function handleRecordingSettingChange(patch) {
  if (!patch || typeof patch !== "object") return;
  const cur = {
    recordingAgentVariant: "optimized",
    recordingAutoCleanRawOnSettle: true,
    recordingDefaultScope: "stage",
    recordingOptimizeVideo: true,
    ...(ui.state?.recordingSettings || runtime.sysStatus?.recordingSettings || {}),
  };
  const next = { ...cur, ...patch };
  const prevStateSettings = ui.state?.recordingSettings ? { ...ui.state.recordingSettings } : null;
  const prevSysSettings = runtime.sysStatus?.recordingSettings ? { ...runtime.sysStatus.recordingSettings } : null;
  const prevLocalScope = ui.rec.scope;

  if (ui.state) ui.state.recordingSettings = next;
  if (runtime.sysStatus) runtime.sysStatus.recordingSettings = next;
  if (Object.prototype.hasOwnProperty.call(patch, "recordingDefaultScope")) {
    setRecDefaultScopeLocal(patch.recordingDefaultScope);
  }
  renderSysPop();

  try {
    const res = await send("/api/system/settings", "POST", patch);
    if (res?.recordingSettings) {
      if (ui.state) ui.state.recordingSettings = res.recordingSettings;
      if (runtime.sysStatus) runtime.sysStatus.recordingSettings = res.recordingSettings;
      if (res.recordingSettings.recordingDefaultScope) {
        setRecDefaultScopeLocal(res.recordingSettings.recordingDefaultScope);
      }
    }
    if (res?.state) applyState(res.state, { force: true });
    if (ui.sysOpen) renderSysPop();
  } catch (err) {
    if (ui.state && prevStateSettings) ui.state.recordingSettings = prevStateSettings;
    if (runtime.sysStatus && prevSysSettings) runtime.sysStatus.recordingSettings = prevSysSettings;
    setRecDefaultScopeLocal(prevLocalScope);
    toast(err.message || tr("couldNotSaveRecordingPreference"));
    if (ui.sysOpen) renderSysPop();
  }
}

function aggregateRawRecordingUsage() {
  let count = 0;
  let bytes = 0;
  for (const p of (ui.state?.projects || [])) {
    for (const r of (p.recordings || [])) {
      if (r.rawFile && Number(r.rawBytes || 0) > 0) {
        count += 1;
        bytes += Number(r.rawBytes || 0);
      }
    }
  }
  return { count, bytes };
}

export function renderSysPop() {
  const pop = document.getElementById("sysPop");
  if (!pop) return;
  const st = runtime.sysStatus;
  const upd = st?.update || null;
  const channel = upd?.channel || ui.state?.updateChannel || "stable";
  const recSettings = {
    recordingAgentVariant: "optimized",
    recordingAutoCleanRawOnSettle: true,
    recordingDefaultScope: resolveRecDefaultScope(),
    recordingOptimizeVideo: true,
    ...(st?.recordingSettings || {}),
    ...(ui.state?.recordingSettings || {}),
  };
  const agentVariant = recSettings.recordingAgentVariant === "raw" ? "raw" : "optimized";
  const canScreen = canUseDisplayMedia();
  const defScope = recSettings.recordingDefaultScope === "screen" && canScreen ? "screen" : "stage";
  const autoCleanRaw = recSettings.recordingAutoCleanRawOnSettle !== false;
  const rawUsage = aggregateRawRecordingUsage();
  const rawUsageText = rawUsage.count > 0 ? `${rawUsage.count} raw · ${formatBytes(rawUsage.bytes)}` : "0 raw";
  const localUrl = st?.localUrl || location.origin;
  const publicUrl = st?.publicUrl || "";
  const tailnetOn = Boolean(st?.tailnetActive);
  const t3On = Boolean(st?.t3ConnectConfigured || st?.t3Connect?.configured);
  const verLabel = [
    upd?.currentVersion ? `v${upd.currentVersion}` : "",
    upd?.currentSha || "",
  ].filter(Boolean).join(" · ") || tr("loading");
  const changelog = Array.isArray(upd?.changelog) ? upd.changelog : [];
  const visibleLog = runtime.sysChangelogExpanded ? changelog : changelog.slice(0, 5);
  const confirmArmed = channel === "nightly" && Date.now() < runtime.sysConfirmUntil;
  const isBackendStale = Boolean(st?.backendStale);
  const bootSha = st?.bootSha || "";
  const diskSha = st?.currentSha || upd?.currentSha || "";
  const activeProj = currentProject();

  pop.innerHTML = `
    <div class="sys-sec">
      <div class="sys-row">
        <span class="sys-row-lbl" id="sysLangLabel">${tr("language")}</span>
        <div class="sys-mini-seg" role="group" aria-labelledby="sysLangLabel">
          ${["en", "pt-BR"].map(lang => `<button type="button" data-lang="${lang}" aria-pressed="${lang === getLang()}" class="${lang === getLang() ? "on" : ""}" ${runtime.savingLanguage ? "disabled" : ""}>${lang.toUpperCase()}</button>`).join("")}
        </div>
      </div>
      <div class="sys-row">
        <span class="sys-row-lbl" id="sysDecisionFrameLabel">${tr("decisionHighlightOnStage")}</span>
        <button type="button" role="switch" aria-checked="${ui.decisionFrame}" class="sys-switch ${ui.decisionFrame ? "on" : ""}" id="btnSysDecisionFrame" aria-labelledby="sysDecisionFrameLabel">
          <span class="sys-switch-knob" aria-hidden="true"></span>
        </button>
      </div>
      <div class="sys-row">
        <span class="sys-row-lbl" id="sysCanvasLensLabel">${tr("canvasExperiment")}</span>
        <button type="button" role="switch" aria-checked="${canvasExperimentOn()}" class="sys-switch ${canvasExperimentOn() ? "on" : ""}" id="btnSysCanvasLens" aria-labelledby="sysCanvasLensLabel">
          <span class="sys-switch-knob" aria-hidden="true"></span>
        </button>
      </div>
    </div>
    <div class="sys-sec">
      <div class="sys-sec-head">
        <span class="lbl">${tr("connection")}</span>
        <span class="sys-live-pill ${runtime.sseConnected ? "ok" : "off"}">${runtime.sseConnected ? tr("live") : tr("reconnecting")}</span>
      </div>
      <div class="sys-conn-list">
        <button type="button" class="sys-conn-row" data-sys-copy="${esc(localUrl)}" title="${tr("copyLocalUrl")}">
          <span class="sys-dot ok" aria-hidden="true"></span>
          <span class="sys-conn-name">Local</span>
          <span class="sys-conn-val">${esc(localUrl.replace(/^https?:\/\//, ""))}</span>
          ${ic("copy")}
        </button>
        <button type="button" class="sys-conn-row" ${publicUrl ? `data-sys-copy="${esc(publicUrl)}" title="${tr("copyTailnetUrl")}"` : "disabled"}>
          <span class="sys-dot ${tailnetOn ? "ok" : "muted"}" aria-hidden="true"></span>
          <span class="sys-conn-name">Tailnet</span>
          <span class="sys-conn-val">${esc(publicUrl ? publicUrl.replace(/^https?:\/\//, "") : tr("inactive"))}</span>
          ${publicUrl ? ic("copy") : ""}
        </button>
        <div class="sys-conn-row static">
          <span class="sys-dot ${t3On ? "ok" : "muted"}" aria-hidden="true"></span>
          <span class="sys-conn-name">T3 Connect</span>
          <span class="sys-conn-val">${t3On ? tr("active") : tr("notConfigured")}</span>
        </div>
      </div>
    </div>

    <div class="sys-sec">
      <div class="sys-sec-head">
        <span class="lbl">${tr("versionAndChannel")}</span>
        <span class="mono muted" style="font-size:11px">${esc(verLabel)}</span>
      </div>
      <div class="sys-chan-seg" role="radiogroup" aria-label="${tr("updateChannel")}">
        <button type="button" role="radio" aria-checked="${channel === "stable"}" class="${channel === "stable" ? "on" : ""}" data-sys-channel="stable">${tr("stable")}</button>
        <button type="button" role="radio" aria-checked="${channel === "nightly"}" class="${channel === "nightly" ? "on" : ""}" data-sys-channel="nightly">Nightly</button>
      </div>
      ${channel === "nightly" ? `<div class="sys-note warn">${tr("nightlyTracksRecentCommitsBeforeAStable")}</div>` : ""}
      ${isBackendStale ? `<div class="sys-note warn sys-stale-banner" role="alert">${ic("alertTriangle")} <span>${tr("outdatedBackendBoot")} <span class="mono">${esc(bootSha || "?")}</span> ${tr("disk")} <span class="mono">${esc(diskSha || "?")}</span>${tr("restartTheServerToSync")}</span></div>` : ""}
      ${st?.restartBanner ? `<div class="sys-note ok">${esc(st.restartBanner)}</div>` : ""}
    </div>

    ${activeProj ? `
    <div class="sys-sec">
      <div class="sys-sec-head">
        <span class="lbl">${tr("projectHeading", { value: esc(activeProj.name || activeProj.id) })}</span>
      </div>
      <button type="button" id="btnSysHistory" class="btn sys-action-btn">
        ${ic("history")} <span>${tr("historyTitle")}</span>
      </button>
    </div>` : ""}

    <div class="sys-sec">
      <div class="sys-sec-head">
        <span class="lbl">${tr("recordingsAndAgent")}</span>
        <span class="mono muted" style="font-size:11px">${esc(rawUsageText)}</span>
      </div>
      <div class="sys-row">
        <span class="sys-row-lbl">${tr("forTheAgent")}</span>
        <div class="sys-mini-seg" role="radiogroup" aria-label="${tr("videoVersionForAgent")}">
          <button type="button" role="radio" aria-checked="${agentVariant === "optimized"}" class="${agentVariant === "optimized" ? "on" : ""}" data-sys-rec-variant="optimized">${tr("optimized")}</button>
          <button type="button" role="radio" aria-checked="${agentVariant === "raw"}" class="${agentVariant === "raw" ? "on" : ""}" data-sys-rec-variant="raw">Raw</button>
        </div>
      </div>
      ${agentVariant === "raw" ? `<div class="sys-note warn">${tr("rawVideoWarning")}</div>` : ""}
      <div class="sys-row">
        <span class="sys-row-lbl">${tr("defaultScope")}</span>
        <div class="sys-mini-seg" role="radiogroup" aria-label="${tr("defaultRecordingScope")}">
          <button type="button" role="radio" aria-checked="${defScope === "stage"}" class="${defScope === "stage" ? "on" : ""}" data-sys-rec-scope="stage">${tr("stage")}</button>
          <button type="button" role="radio" aria-checked="${defScope === "screen"}" class="${defScope === "screen" ? "on" : ""}" data-sys-rec-scope="screen" ${canScreen ? "" : `disabled title="${tr("unavailableOnThisDevice")}"`}>${tr("screenLabel")}</button>
        </div>
      </div>
      <div class="sys-row">
        <span class="sys-row-lbl">${tr("clearRawVideoOnSettle")}</span>
        <button type="button" role="switch" aria-checked="${autoCleanRaw}" class="sys-switch ${autoCleanRaw ? "on" : ""}" id="btnSysAutoCleanRaw" aria-label="${tr("clearRawVideoOnSettle")}">
          <span class="sys-switch-knob" aria-hidden="true"></span>
        </button>
      </div>
    </div>

    ${changelog.length ? `
    <div class="sys-sec">
      <div class="sys-sec-head">
        <span class="lbl">${tr("whatSNew", { value: upd.commitsBehind || changelog.length })}</span>
        ${upd?.latestVersion ? `<span class="mono" style="font-size:11px;color:var(--green)">→ v${esc(upd.latestVersion)}</span>` : ""}
      </div>
      <div class="sys-log">
        ${visibleLog.map((c) => `<div class="sys-log-row"><span class="mono sys-sha">${esc(c.sha)}</span><span class="sys-subj">${esc(c.subject)}</span></div>`).join("")}
      </div>
      ${changelog.length > 5 ? `<button type="button" class="link" id="btnSysMoreLog">${runtime.sysChangelogExpanded ? tr("showLess") : tr("viewAll", { value: changelog.length })}</button>` : ""}
    </div>` : ""}

    <div class="sys-sec sys-foot">
      ${upd?.blockReason && !st?.restartBanner ? `<div class="sys-note muted">${esc(formatBlockReason(upd.blockReason))}</div>` : ""}
      ${upd?.updateAvailable && upd?.canAutoUpdate
        ? `<button type="button" id="btnSysApply" class="btn primary sys-action-btn ${confirmArmed ? "warn-confirm" : ""}" ${runtime.sysUpdating ? "disabled" : ""}>
            ${ic("refresh")} <span>${runtime.sysUpdating ? tr("updating") : confirmArmed ? tr("confirmNightlyUpdate") : tr("updateNow")}</span>
          </button>`
        : `<button type="button" id="btnSysCheck" class="btn sys-action-btn" ${runtime.sysLoading ? "disabled" : ""}>
            ${ic("refresh")} <span>${runtime.sysLoading ? tr("checking") : (upd?.blockReason || upd?.updateAvailable ? tr("checkForUpdates") : tr("upToDateCheck"))}</span>
          </button>`}
    </div>
  `;

  pop.querySelectorAll("[data-lang]").forEach(btn => {
    btn.onclick = () => switchLanguage(btn.dataset.lang);
  });
  pop.querySelector("#btnSysDecisionFrame")?.addEventListener("click", (e) => {
    e.stopPropagation();
    applyDecisionFrame(!ui.decisionFrame);
    renderSysPop();
  });
  pop.querySelector("#btnSysCanvasLens")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const on = !canvasExperimentOn();
    setCanvasExperiment(on);
    // Turning the experiment off while on the board returns to Stage; turning it on only reveals the switch.
    if (!on) ui.view = "stage";
    renderAll();
    renderSysPop();
    toast(tr(on ? "canvasExperimentOn" : "canvasExperimentOff"));
  });
  pop.querySelectorAll("[data-sys-copy]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      copyTextWithFeedback(btn.dataset.sysCopy || "", null, tr("urlCopied"));
    };
  });
  pop.querySelectorAll("[data-sys-channel]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      handleChannelSwitch(btn.dataset.sysChannel);
    };
  });
  pop.querySelectorAll("[data-sys-rec-variant]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      handleRecordingSettingChange({ recordingAgentVariant: btn.dataset.sysRecVariant });
    };
  });
  pop.querySelectorAll("[data-sys-rec-scope]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      handleRecordingSettingChange({ recordingDefaultScope: btn.dataset.sysRecScope });
    };
  });
  pop.querySelector("#btnSysAutoCleanRaw")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const curVal = e.currentTarget.getAttribute("aria-checked") === "true";
    handleRecordingSettingChange({ recordingAutoCleanRawOnSettle: !curVal });
  });
  pop.querySelector("#btnSysMoreLog")?.addEventListener("click", (e) => {
    e.stopPropagation();
    runtime.sysChangelogExpanded = !runtime.sysChangelogExpanded;
    renderSysPop();
  });
  pop.querySelector("#btnSysHistory")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setSysPop(false);
    document.dispatchEvent(new Event("studio-open-archive"));
  });
  pop.querySelector("#btnSysApply")?.addEventListener("click", (e) => {
    e.stopPropagation();
    handleApplyUpdate();
  });
  pop.querySelector("#btnSysCheck")?.addEventListener("click", (e) => {
    e.stopPropagation();
    fetchSystemStatus({ check: true });
  });
}

/* ───────── Header & Navigation Zapping ───────── */
export function setMobileProjPop(open) {
  ui.mobileProjOpen = Boolean(open);
  if (ui.mobileProjOpen) {
    setSysPop(false);
    setToolsOpen(false);
  }
  const pop = document.getElementById("mobileProjPop");
  const btn = document.getElementById("btnMobileProj");
  if (pop) pop.classList.toggle("open", ui.mobileProjOpen);
  if (btn) {
    btn.classList.toggle("on", ui.mobileProjOpen);
    btn.setAttribute("aria-expanded", String(ui.mobileProjOpen));
  }
}
