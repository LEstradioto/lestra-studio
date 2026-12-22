import { STATUS_LABEL, esc, req, send, ui } from "../core/context.mjs";
import { getLang, t, tCount } from "../core/i18n.mjs";
import { applyState } from "../core/runtime.mjs";
import { flushActiveDesignAutoSave } from "../modules/design/decisions.mjs";
import { flushActiveReelNoteAutoSave, reelLiveNote, settleReelNoteSaves } from "../modules/reels/live-note.mjs";
import { ic } from "./icons.mjs";

export function renderFeedbackReady(summary) {
  const button = document.getElementById("btnGlobalFeedbackReady");
  const count = summary?.pendingProjects || 0;
  button.hidden = !count;
  button.setAttribute("aria-label", t("feedbackReady") + " · " + count);
  button.innerHTML = `${ic("check")}<span>${t("feedbackReady")}</span><b>${count}</b>`;
  button.onclick = openFeedbackReady;
}

function summary(counts) {
  const labels = { reels: "frVideo", texts: "frText", notes: "frNote", recordings: "frRec" };
  const parts = counts.design ? [counts.design + " design"] : [];
  for (const [key, label] of Object.entries(labels)) {
    if (counts[key]) parts.push(tCount(label, { count: counts[key] }));
  }
  return parts.join(" · ") || t("frUpdated");
}

function itemHtml(item) {
  const status = STATUS_LABEL[item.decision || item.status];
  const text = [item.text || item.title || item.id, status, item.comment].filter(Boolean).join(" · ");
  return `<li>${esc(text)}</li>`;
}

function cardHtml(project, index, result) {
  const accent = /^#[0-9a-f]{3,8}$/i.test(project.accent) ? project.accent : "var(--accent)";
  const badge = !result ? "" : result.error
    ? `<button class="fr-retry" data-retry="${index}">${t("frRetry")}</button>`
    : `<span class="fr-saved">${ic("check")}${t(result.delivered ? "frSent" : "frSaved")}</span>`;
  const errorHtml = result?.error ? `<div class="fr-error" role="alert">${esc(result.error)}</div>` : "";
  return `<article class="fr-card">
    <div class="fr-row">
      <label>${result ? "" : `<input type="checkbox" checked value="${index}">`}
        <i style="background:${accent}"></i><strong>${esc(project.name)}</strong>
      </label>
      ${badge}<button class="fr-copy" data-copy="${index}">${ic("copy")}${t("copy")}</button>
    </div>
    <div class="fr-summary">${summary(project.counts)}</div>${errorHtml}
    ${project.routes.map((route, j) => {
      const label = route.sourceThreadId || t("frPull");
      return `<div class="fr-route"><details>
        <summary title="${esc(label)}">${esc(label)}</summary>
        <ul>${route.items.map(itemHtml).join("") || "<li>" + t("frUpdated") + "</li>"}</ul>
      </details><button class="icon-btn" data-copy="${index}" data-route="${j}"
        aria-label="${esc(t("frCopyRoute", { route: label }))}">${ic("copy")}</button></div>`;
    }).join("")}
  </article>`;
}

export async function openFeedbackReady() {
  const dialog = document.getElementById("feedbackReadyModal");
  if (dialog.open) return;
  dialog.onclick = dialog.oninput = null;
  dialog.innerHTML = `<header><h2 id="frTitle">${t("feedbackReady")}</h2>
    <button class="icon-btn" aria-label="${t("close")}">${ic("x")}</button></header>
    <section>${t("loading")}</section><footer></footer><div class="fr-status" role="status"></div>`;
  const list = dialog.querySelector("section");
  const footer = dialog.querySelector("footer");
  const status = dialog.querySelector(".fr-status");
  dialog.querySelector("header button").onclick = () => dialog.close();
  dialog.showModal();
  let preview;
  try {
    if (ui.mode === "design") await flushActiveDesignAutoSave();
    if (ui.mode === "reels") {
      flushActiveReelNoteAutoSave();
      await settleReelNoteSaves(reelLiveNote.annId);
    }
    ({ preview } = await req("/api/feedback-ready/preview"));
  } catch {
    list.textContent = t("frFailure");
    return;
  }
  if (!dialog.open || !list.isConnected) return;
  let projects = preview.pendingProjects;
  if (!projects.length) {
    const date = preview.lastCommittedAt && new Date(preview.lastCommittedAt).toLocaleString(getLang());
    list.innerHTML = `<div class="fr-empty">${t("frEmpty")}${date ? "<p>" + t("frLast", { date }) + "</p>" : ""}</div>`;
    return;
  }
  const results = new Map();
  let selected = new Set(projects);
  let busy = false, note = "";
  function updateActions() {
    const commit = footer.querySelector("#frCommit");
    if (!commit) return;
    const agents = [...selected].reduce((n, p) => n + p.routeCount, 0);
    commit.textContent = preview.webhookConfigured ? tCount("frSend", { count: agents })
      : tCount("frCommit", { count: selected.size });
    commit.disabled = !selected.size;
    footer.querySelector("[data-all]").disabled = !selected.size;
  }
  function render() {
    list.innerHTML = projects.map((p, i) => cardHtml(results.get(p) || p, i, results.get(p))).join("");
    footer.innerHTML = `${results.size ? "" : `<input id="frNote" class="field" maxlength="2000" placeholder="${t("frNote")}" aria-label="${t("frNote")}">`}
      <div class="fr-row"><button class="btn" data-all>${ic("copy")}${t("frCopyAll")}</button>
      ${results.size ? `<button class="btn primary" data-close>${t("done")}</button>`
        : '<button class="btn primary" id="frCommit"></button>'}</div>`;
    updateActions();
  }
  async function commit(targets) {
    busy = true;
    status.textContent = t("frWorking");
    list.inert = footer.inert = true;
    try {
      const response = await send("/api/feedback-ready", "POST", { projectIds: targets.map(p => p.projectId), note });
      applyState(response.state, { force: true });
      if (!dialog.open || !list.isConnected) return;
      for (const p of targets) {
        const result = response.results.find(r => r.projectId === p.projectId);
        if (result) results.set(p, { ...p, ...result });
      }
      status.textContent = response.results.length ? "" : t("frEmpty");
      if (results.size) {
        projects = projects.filter(p => results.has(p));
        selected = new Set(projects);
        render();
      }
    } catch {
      status.textContent = t("frFailure");
    } finally {
      list.inert = footer.inert = busy = false;
    }
  }
  function message(p, routeIndex) {
    const result = results.get(p);
    const routes = (result || p).routes;
    return (routeIndex === undefined ? routes : [routes[routeIndex]]).map(route =>
      [route.messageText, !result && note].filter(Boolean).join("\n")).join("\n\n");
  }
  dialog.oninput = e => {
    if (e.target.id === "frNote") note = e.target.value.trim();
    if (e.target.type === "checkbox") {
      const p = projects[e.target.value];
      if (e.target.checked) selected.add(p);
      else selected.delete(p);
      updateActions();
    }
  };
  dialog.onclick = async e => {
    const button = e.target.closest("button");
    if (!button || busy) return;
    const { copy, route, retry, all, close } = button.dataset;
    if (close !== undefined) return dialog.close();
    if (retry !== undefined) return commit([projects[retry]]);
    if (button.id === "frCommit") return commit([...selected]);
    if (copy === undefined && all === undefined) return;
    const text = copy !== undefined ? message(projects[copy], route) : [...selected].map(p => message(p)).join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = t("copied");
    } catch { status.textContent = t("couldNotCopy"); }
  };
  render();
}
