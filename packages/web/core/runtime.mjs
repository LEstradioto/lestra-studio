import { isRecBusy, req, runtime, ui } from "./context.mjs";

// The shell installs these synchronous entry points once, before binding any controls.
export let renderAll;
export let applyState;
export let ensureLiveSync;

export function bindRuntime(render, apply, sync) {
  renderAll = render;
  applyState = apply;
  ensureLiveSync = sync;
}

export function flushPendingStateAfterVoice() {
  if (!ui.recording && !isRecBusy() && !ui.reframing && !ui.vaNoteEditing && !ui.frameAnnotating && !runtime.pointerDownInMain && ui.pendingState) {
    const next = ui.pendingState;
    ui.pendingState = null;
    applyState(next, { force: true });
  }
}

/** Apply the state a mutation returned, or refetch when it returned none. */
export async function applyResultState(res, opts = {}) {
  if (res?.state) applyState(res.state, { force: true, ...opts });
  else await refreshState(opts.beforeRender, { force: true });
}

let refreshInFlight = null;

export async function refreshState(beforeRender, { force = false } = {}) {
  if (refreshInFlight && !beforeRender && !force) return refreshInFlight;
  let path = "/api/state";
  if (!force && !beforeRender && ui.state && runtime.lastAppliedRevision) {
    const qs = new URLSearchParams();
    qs.set("ifRevision", runtime.lastAppliedRevision);
    if (typeof window !== "undefined" && window.__STUDIO_UI_VERSION__) {
      qs.set("ifUiVersion", window.__STUDIO_UI_VERSION__);
    }
    path = `/api/state?${qs.toString()}`;
  }
  const pendingAtStart = ui.pendingState;
  const p = req(path).then((snap) => {
    if (snap?.unchanged) {
      if (ui.pendingState === pendingAtStart) ui.pendingState = null;
      return ui.state;
    }
    applyState(snap, { force: force || Boolean(beforeRender), beforeRender });
    return snap;
  }).finally(() => {
    if (refreshInFlight === p) refreshInFlight = null;
  });
  refreshInFlight = p;
  return p;
}
