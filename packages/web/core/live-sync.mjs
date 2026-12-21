import { BASE, apiUrl, runtime, ui } from "./context.mjs";
import { applyState, refreshState } from "./runtime.mjs";

// Multi-tab shared SSE client using Web Locks + BroadcastChannel so N open tabs
// to the same Studio origin share a single EventSource socket (preventing HTTP/1.1
// 6-connection pool starvation), with leader heartbeats, suspended-leader steal
// failover, and fallback polling.

const CHANNEL_NAME = `lestra-studio-sse:${BASE || "/"}`;
const LOCK_NAME = `lestra-studio-sse-leader:${BASE || "/"}`;
const ENSURE_SYNC_COALESCE_MS = 500;
const HEARTBEAT_INTERVAL_MS = 2500;
const WATCHDOG_INTERVAL_MS = 2000;
const LEADER_SILENCE_TIMEOUT_MS = 6500;
const FOLLOWER_PING_TIMEOUT_MS = 1200;

const tabId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

let eventSource = null;
let sseReconnectTimer = null;
let sseFallbackTimer = null;
let heartbeatTimer = null;
let watchdogTimer = null;
let followerPingTimer = null;
let channel = null;
let isLeader = false;
let lockRequested = false;
let lockRelease = null;
let lockAbortController = null;
let stealingLock = false;
let generation = 0;
let hadSseError = false;
let lastEnsureFetchAt = 0;
let lastLeaderSeenAt = 0;
let onStatusChangeCb = null;

export function configureLiveSync({ onStatusChange } = {}) {
  onStatusChangeCb = typeof onStatusChange === "function" ? onStatusChange : null;
}

function postChannel(msg) {
  if (!channel) return;
  try { channel.postMessage(msg); } catch {}
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(gen) {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (gen !== generation || !isLeader) {
      stopHeartbeat();
      return;
    }
    if (runtime.sseConnected) {
      postChannel({ type: "heartbeat", leaderId: tabId, revision: runtime.lastAppliedRevision || "" });
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function stopWatchdog() {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
}

function startWatchdog(gen) {
  stopWatchdog();
  watchdogTimer = setInterval(() => {
    if (gen !== generation) {
      stopWatchdog();
      return;
    }
    if (isLeader || !channel) return;
    if (lastLeaderSeenAt > 0 && Date.now() - lastLeaderSeenAt > LEADER_SILENCE_TIMEOUT_MS) {
      // Leader was likely suspended by the OS/browser (e.g., iPad Safari background tab) while holding the Web Lock.
      setConnectedState(false);
      stealLeadership(gen);
    }
  }, WATCHDOG_INTERVAL_MS);
}

function setConnectedState(connected, { broadcast = false } = {}) {
  const prev = runtime.sseConnected;
  runtime.sseConnected = Boolean(connected);
  const dot = document.getElementById("sseDot");
  dot?.classList.toggle("off", !runtime.sseConnected);
  if (runtime.sseConnected) {
    if (sseFallbackTimer) {
      clearInterval(sseFallbackTimer);
      sseFallbackTimer = null;
    }
    if (followerPingTimer) {
      clearTimeout(followerPingTimer);
      followerPingTimer = null;
    }
  } else if (!sseFallbackTimer) {
    sseFallbackTimer = setInterval(() => refreshState().catch(() => {}), 4000);
  }
  if (broadcast && isLeader) {
    postChannel({ type: "status", leaderId: tabId, connected: runtime.sseConnected });
  }
  if (prev !== runtime.sseConnected) onStatusChangeCb?.(runtime.sseConnected);
}

function closeLeaderEventSource() {
  stopHeartbeat();
  if (sseReconnectTimer) {
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = null;
  }
  if (eventSource) {
    try { eventSource.close(); } catch {}
    eventSource = null;
  }
}

function stepDownAsLeader(gen) {
  closeLeaderEventSource();
  if (lockRelease) {
    const rel = lockRelease;
    lockRelease = null;
    try { rel(); } catch {}
  }
  isLeader = false;
  if (gen === generation && canUseSharedLeader() && !lockRequested) {
    queueMicrotask(() => {
      if (gen === generation && !isLeader && !lockRequested) requestLeadership(gen);
    });
  }
}

function openLeaderEventSource(gen) {
  closeLeaderEventSource();
  if (gen !== generation) return;
  if (typeof EventSource === "undefined") {
    setConnectedState(false);
    return;
  }
  const es = new EventSource(apiUrl("/api/events"));
  eventSource = es;

  es.onopen = () => {
    if (gen !== generation || eventSource !== es) return;
    const shouldCatchUp = hadSseError || !ui.state;
    hadSseError = false;
    setConnectedState(true, { broadcast: true });
    startHeartbeat(gen);
    if (shouldCatchUp) refreshState().catch(() => {});
  };

  es.addEventListener("snapshot", (ev) => {
    if (gen !== generation || eventSource !== es) return;
    hadSseError = false;
    setConnectedState(true, { broadcast: true });
    let snap = null;
    try {
      snap = JSON.parse(ev.data);
    } catch {
      return;
    }
    postChannel({
      type: "snapshot",
      leaderId: tabId,
      raw: ev.data,
      revision: snap?.revision || "",
      uiVersion: snap?.uiVersion || "",
      stateSeq: snap?.stateSeq ?? null,
    });
    applyState(snap);
  });

  es.addEventListener("state", (ev) => {
    if (gen !== generation || eventSource !== es) return;
    try {
      const msg = JSON.parse(ev.data);
      postChannel({
        type: "state",
        leaderId: tabId,
        revision: msg?.revision || "",
        uiVersion: msg?.uiVersion || "",
        stateSeq: msg?.stateSeq ?? null,
      });
      const sameUi = !msg?.uiVersion || !window.__STUDIO_UI_VERSION__ || msg.uiVersion === window.__STUDIO_UI_VERSION__;
      if (ui.state && sameUi && msg?.revision && msg.revision === runtime.lastAppliedRevision) {
        if (!ui.pendingState || !Number.isFinite(msg?.stateSeq) || !Number.isFinite(ui.pendingState.stateSeq) || msg.stateSeq >= ui.pendingState.stateSeq) {
          ui.pendingState = null;
        }
        return;
      }
      refreshState().catch(() => {});
    } catch {}
  });

  es.onerror = () => {
    if (gen !== generation || eventSource !== es) return;
    hadSseError = true;
    stopHeartbeat();
    setConnectedState(false, { broadcast: true });
    if (es.readyState === EventSource.CLOSED && !sseReconnectTimer) {
      sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null;
        if (gen === generation && isLeader) openLeaderEventSource(gen);
      }, 2000);
    }
  };
}

function handleChannelMessage(ev) {
  const msg = ev?.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "ping") {
    if (isLeader) {
      postChannel({ type: "status", leaderId: tabId, connected: runtime.sseConnected });
    }
    return;
  }
  // If another tab claimed or is actively heartbeating leadership after we were suspended, step down cleanly.
  if (isLeader && msg.leaderId && msg.leaderId !== tabId && ["leader_claimed", "heartbeat", "snapshot"].includes(msg.type)) {
    lastLeaderSeenAt = Date.now();
    stepDownAsLeader(generation);
  }
  if (isLeader) return;
  if (msg.leaderId) lastLeaderSeenAt = Date.now();
  if (msg.type === "heartbeat" || msg.type === "leader_claimed") {
    setConnectedState(true);
    return;
  }
  if (msg.type === "status") {
    setConnectedState(Boolean(msg.connected));
    return;
  }
  if (msg.type === "snapshot" && typeof msg.raw === "string") {
    setConnectedState(true);
    const sameUi = !msg.uiVersion || !window.__STUDIO_UI_VERSION__ || msg.uiVersion === window.__STUDIO_UI_VERSION__;
    if (ui.state && sameUi && msg.revision && msg.revision === runtime.lastAppliedRevision) {
      if (!ui.pendingState || !Number.isFinite(msg.stateSeq) || !Number.isFinite(ui.pendingState.stateSeq) || msg.stateSeq >= ui.pendingState.stateSeq) {
        ui.pendingState = null;
      }
      return;
    }
    try {
      applyState(JSON.parse(msg.raw));
    } catch {}
    return;
  }
  if (msg.type === "state") {
    const sameUi = !msg.uiVersion || !window.__STUDIO_UI_VERSION__ || msg.uiVersion === window.__STUDIO_UI_VERSION__;
    if (ui.state && sameUi && msg.revision && msg.revision === runtime.lastAppliedRevision) {
      if (!ui.pendingState || !Number.isFinite(msg.stateSeq) || !Number.isFinite(ui.pendingState.stateSeq) || msg.stateSeq >= ui.pendingState.stateSeq) {
        ui.pendingState = null;
      }
      return;
    }
    refreshState().catch(() => {});
  }
}

function canUseSharedLeader() {
  return (
    typeof BroadcastChannel === "function" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.locks && typeof navigator.locks.request === "function")
  );
}

function becomeLeader(gen, resolve) {
  if (gen !== generation) {
    resolve();
    return;
  }
  isLeader = true;
  stealingLock = false;
  lastLeaderSeenAt = Date.now();
  lockRelease = () => {
    const rel = resolve;
    lockRelease = null;
    isLeader = false;
    rel();
  };
  postChannel({ type: "leader_claimed", leaderId: tabId });
  openLeaderEventSource(gen);
}

function requestLeadership(gen) {
  if (lockRequested || isLeader || gen !== generation) return;
  lockRequested = true;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  lockAbortController = ctrl;
  const lockOpts = ctrl ? { signal: ctrl.signal } : {};
  try {
    navigator.locks.request(LOCK_NAME, lockOpts, () => new Promise((resolve) => {
      if (lockAbortController === ctrl) lockAbortController = null;
      becomeLeader(gen, resolve);
    })).then(() => {
      if (gen !== generation) return;
      if (lockAbortController === ctrl) lockAbortController = null;
      lockRequested = false;
      if (!isLeader && canUseSharedLeader()) {
        queueMicrotask(() => {
          if (gen === generation && !isLeader && !lockRequested) requestLeadership(gen);
        });
      }
    }).catch((err) => {
      if (gen !== generation) return;
      if (lockAbortController === ctrl) lockAbortController = null;
      lockRequested = false;
      if (err?.name === "AbortError") return;
      // Lock may have been stolen by an active peer while suspended; only fall back if no leader is alive.
      if (!isLeader && !eventSource && Date.now() - lastLeaderSeenAt > LEADER_SILENCE_TIMEOUT_MS) {
        isLeader = true;
        openLeaderEventSource(gen);
      } else if (!isLeader && canUseSharedLeader()) {
        queueMicrotask(() => {
          if (gen === generation && !isLeader && !lockRequested) requestLeadership(gen);
        });
      }
    });
  } catch {
    if (gen !== generation) return;
    if (lockAbortController === ctrl) lockAbortController = null;
    lockRequested = false;
    if (!eventSource) {
      isLeader = true;
      openLeaderEventSource(gen);
    }
  }
}

function stealLeadership(gen) {
  if (isLeader || stealingLock || !canUseSharedLeader()) return;
  stealingLock = true;
  try {
    navigator.locks.request(LOCK_NAME, { steal: true }, () => new Promise((resolve) => {
      becomeLeader(gen, resolve);
    })).catch(() => {
      stealingLock = false;
      if (gen === generation && !isLeader && !eventSource) {
        isLeader = true;
        openLeaderEventSource(gen);
      }
    });
  } catch {
    stealingLock = false;
    if (gen === generation && !isLeader && !eventSource) {
      isLeader = true;
      openLeaderEventSource(gen);
    }
  }
}

function probeLeaderOrFailover(gen) {
  if (isLeader || !channel) return;
  const probeSentAt = Date.now();
  postChannel({ type: "ping" });
  if (followerPingTimer) clearTimeout(followerPingTimer);
  followerPingTimer = setTimeout(() => {
    followerPingTimer = null;
    if (gen !== generation || isLeader) return;
    if (lastLeaderSeenAt < probeSentAt) {
      setConnectedState(false);
      stealLeadership(gen);
    }
  }, FOLLOWER_PING_TIMEOUT_MS);
}

export function closeSSE() {
  generation += 1;
  closeLeaderEventSource();
  stopWatchdog();
  if (sseFallbackTimer) {
    clearInterval(sseFallbackTimer);
    sseFallbackTimer = null;
  }
  if (followerPingTimer) {
    clearTimeout(followerPingTimer);
    followerPingTimer = null;
  }
  if (channel) {
    try { channel.close(); } catch {}
    channel = null;
  }
  if (lockAbortController) {
    try { lockAbortController.abort(); } catch {}
    lockAbortController = null;
  }
  lockRequested = false;
  stealingLock = false;
  lastLeaderSeenAt = 0;
  if (lockRelease) {
    try { lockRelease(); } catch {}
    lockRelease = null;
  }
  isLeader = false;
  runtime.sseConnected = false;
}

export function connectSSE() {
  closeSSE();
  const gen = generation;
  if (typeof EventSource === "undefined") {
    if (!sseFallbackTimer) sseFallbackTimer = setInterval(() => refreshState().catch(() => {}), 3000);
    return;
  }
  if (!canUseSharedLeader()) {
    isLeader = true;
    openLeaderEventSource(gen);
    return;
  }
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = handleChannelMessage;
  } catch {
    channel = null;
    isLeader = true;
    openLeaderEventSource(gen);
    return;
  }
  lastLeaderSeenAt = Date.now();
  startWatchdog(gen);
  probeLeaderOrFailover(gen);
  requestLeadership(gen);
}

export function ensureLiveSync(forceFetch = false) {
  const gen = generation;
  if (isLeader) {
    if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
      openLeaderEventSource(gen);
    }
  } else if (!lockRequested && !eventSource) {
    connectSSE();
  } else if (channel) {
    probeLeaderOrFailover(gen);
  }
  if (forceFetch) {
    const now = Date.now();
    if (now - lastEnsureFetchAt >= ENSURE_SYNC_COALESCE_MS) {
      lastEnsureFetchAt = now;
      refreshState().catch(() => {});
    }
  }
}
