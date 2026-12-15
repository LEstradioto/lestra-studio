import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { STUDIO_ROOT, readJsonSafe, recordingSettings } from "../core/storage.mjs";
import { listProjects, readProjectGuideDocs } from "../core/projects.mjs";
import { listArchivedReels, listReels } from "../core/reels.mjs";
import { listArchivedBundles, listBundles } from "../core/bundles.mjs";
import { listAnnotations } from "../core/annotations.mjs";
import { listArchivedRecordings, listRecordings } from "../core/recordings.mjs";
import { listArchivedTexts, listTexts } from "../core/texts.mjs";
import { buildPortfolio, inboxSummary, projectCard } from "../core/portfolio.mjs";
import { readUpdateChannel } from "../core/updater.mjs";
import { feedbackRevision } from "../core/feedback.mjs";
import { localConfigPath } from "../core/config.mjs";
import { STATIC_ASSETS, WEB_DIR, WEB_INDEX } from "./http.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function uiFiles(root, rel = "", files = []) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const name = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) uiFiles(root, name, files);
    else if (entry.isFile() && /\.(?:html|css|mjs|js|svg|json|webmanifest)$/.test(name)) files.push(name);
  }
  return files;
}

function currentBackendVersion() {
  const core = path.join(STUDIO_ROOT, "packages", "core");
  const files = fs.readdirSync(core).filter(name => name.endsWith(".mjs")).sort().map(name => path.join(core, name));
  files.push(...fs.readdirSync(__dirname).filter(name => name.endsWith(".mjs")).sort().map(name => path.join(__dirname, name)));
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    hash.update(`${path.basename(file)}:${stat?.mtimeMs}:${stat?.size}\n`);
  }
  return hash.digest("hex").slice(0, 12);
}

function getLocalGitInfo(cwd) {
  if (!fs.existsSync(path.join(cwd, ".git"))) return null;
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd, timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch { return null; }
}

export function createState({ projectsDir, config, reframeProvider, updater, settingsPath, basePrefix }) {
  const local = settingsPath || localConfigPath();
  const settings = () => ({ ...config, ...readJsonSafe(local, {}) });
  const currentRecordingSettings = () => recordingSettings(settings());
  const language = () => settings().language === "pt-BR" ? "pt-BR" : "en";
  const updateOptions = { defaultChannel: config.updateChannel, statePath: settingsPath, ...updater };
  const gitDir = updateOptions.repoDir || STUDIO_ROOT;
  const bootSha = getLocalGitInfo(gitDir);
  const bootBackendVersion = currentBackendVersion();
  function backendStatus(currentSha) {
    const backendVersion = currentBackendVersion();
    const backendStale = Boolean(backendVersion !== bootBackendVersion || (bootSha && currentSha && bootSha !== currentSha));
    return { bootSha, bootBackendVersion, backendVersion, backendStale };
  }
  let cards = null;
  let cachedInbox = null;
  const sseClients = new Set();
  const renderingJobs = new Map();
  let lastBroadcastKey = "";
  let lastValidUiVersion = "unknown";
  let backgroundPollTimer = null;
  const pollIntervalMs = Number(config.pollIntervalMs || 2000);

  function computeUiHash(rawHtml) {
    const hash = crypto.createHash("sha256");
    try {
      for (const [area, { root }] of Object.entries(STATIC_ASSETS)) {
        if (!fs.existsSync(root)) continue;
        for (const rel of uiFiles(root).sort()) {
          hash.update("\0" + area + "/" + rel + "\0");
          hash.update(root === WEB_DIR && rel === "index.html" ? rawHtml : fs.readFileSync(path.join(root, rel)));
        }
      }
      const next = hash.digest("hex").slice(0, 12);
      lastValidUiVersion = next;
      return next;
    } catch {
      return lastValidUiVersion !== "unknown" ? lastValidUiVersion : hash.digest("hex").slice(0, 12);
    }
  }

  function readIndexWithVersion() {
    const rawHtml = fs.readFileSync(WEB_INDEX, "utf8");
    const uiVersion = computeUiHash(rawHtml);
    const manifest = /<link\b[^>]*\brel=["']manifest["']/i.test(rawHtml) ? "" : '<link rel="manifest" href="./web/manifest.webmanifest">';
    const html = rawHtml.replace(
      "</head>",
      `${manifest}<script>window.__STUDIO_UI_VERSION__=${JSON.stringify(uiVersion)};window.__STUDIO_BASE_PATH__=${JSON.stringify(basePrefix)};</script>\n</head>`
    );
    return { html, uiVersion };
  }

  function getUiVersion() {
    try {
      const rawHtml = fs.readFileSync(WEB_INDEX, "utf8");
      return computeUiHash(rawHtml);
    } catch {
      return lastValidUiVersion;
    }
  }

  function loadProjectQueue(p) {
    const reels = listReels(p.id, projectsDir);
    const bundles = listBundles(p.id, projectsDir).map(({ dir, ...bundle }) => {
      // The shared bundle reader keeps only generic run fields.
      if (bundle.run?.axis === "journey" && bundle.items[0]?.journey) {
        bundle.run.flowId = bundle.items[0].journey.flowId;
        bundle.run.stepCount = bundle.items.length;
        bundle.run.firstDivergentItemId = bundle.items.find(item => item.journey?.firstDivergent)?.id ?? null;
      }
      return bundle;
    });
    const recordings = listRecordings(p.id, {}, projectsDir);
    const archivedRecordings = listArchivedRecordings(p.id, projectsDir).length;
    const texts = listTexts(p.id, projectsDir);
    const annotations = listAnnotations(p.id, {}, projectsDir);
    const openAnnotations = annotations.filter((a) => a.status === "open").length;
    const pendingDesign = bundles.reduce((acc, b) => acc + (b.counts?.pending || 0), 0);
    const pendingReels = reels.filter((r) => r.status === "draft" || r.status === "needs_changes").length;
    const unreadDesign = bundles.reduce((sum, b) => sum + b.counts.unread, 0);
    const unreadReels = reels.filter(r => r.unread).length;
    const unreadTexts = texts.filter(t => t.unread).length;
    const { dir, ...pubProj } = p;
    return {
      ...pubProj,
      counts: {
        reels: reels.length,
        pendingReels,
        bundles: bundles.length,
        pendingDesign,
        unreadDesign, unreadReels, unreadTexts, unreadTotal: unreadDesign + unreadReels + unreadTexts,
        texts: texts.length,
        openAnnotations,
      },
      reels,
      bundles,
      texts,
      annotations,
      recordings,
      archivedCounts: {
        ...(recordings.length || archivedRecordings ? { recordings: archivedRecordings } : {}),
        bundles: listArchivedBundles(p.id, projectsDir).length,
        reels: listArchivedReels(p.id, projectsDir).length,
        texts: listArchivedTexts(p.id, projectsDir).length,
      },
    };
  }

  function refreshPortfolio(projects) {
    const nextCards = projects ? projects.map(project => projectCard(project, config)) : cards;
    if (!nextCards) throw Object.assign(new Error("Project queues unavailable"), { statusCode: 503 });
    const hq = buildPortfolio(nextCards, config);
    cachedInbox = inboxSummary(hq);
    cards = nextCards;
    return hq;
  }

  function buildFullState() {
    const uiVersion = getUiVersion();
    const projects = listProjects(projectsDir).map(p => ({
      ...loadProjectQueue(p), guideDocs: readProjectGuideDocs(p.id, projectsDir),
    }));
    const allRecordings = projects.flatMap(p => p.recordings);
    for (const project of projects) {
      project.feedbackRevision = feedbackRevision(project.id, projectsDir, project, allRecordings);
    }
    const hq = refreshPortfolio(projects);
    const payload = {
      uiVersion,
      serverTs: new Date().toISOString(),
      hq,
      language: language(),
      agentCallbackConfigured: Boolean(config.agentCallbackUrl),
      recordingSettings: currentRecordingSettings(),
      updateChannel: config.disableUpdates ? "stable" : readUpdateChannel(updateOptions),
      defaultProject: config.defaultProject || projects[0]?.id || null,
      fluidVoiceUrl: config.fluidVoiceUrl || "",
      reframeConfigured: Boolean(reframeProvider || String(config.reframeUrl || "").trim() || String(config.reframeCommand || "").trim()),
      rendering: [...renderingJobs.entries()].map(([k, v]) => ({ key: k, ...v })),
      projects,
    };
    const revision = crypto.createHash("sha256").update(JSON.stringify({ projects, language: payload.language, recordingSettings: payload.recordingSettings, rendering: payload.rendering, hq: payload.hq, updateChannel: payload.updateChannel })).digest("hex").slice(0, 12);
    return { revision, ...payload };
  }

  function formatSseFrames(snap, reason = "update") {
    const snapFrame = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
    const metaFrame = `event: state\ndata: ${JSON.stringify({ reason, revision: snap.revision, uiVersion: snap.uiVersion, serverTs: snap.serverTs })}\n\n`;
    return snapFrame + metaFrame;
  }

  function broadcast(reason = "update", { force = true } = {}) {
    const snap = buildFullState();
    const key = `${snap.revision}:${snap.uiVersion}`;
    if (!force && key === lastBroadcastKey) return snap;
    lastBroadcastKey = key;
    if (sseClients.size === 0) return snap;
    const frames = formatSseFrames(snap, reason);
    for (const res of [...sseClients]) {
      try {
        res.write(frames);
      } catch {
        sseClients.delete(res);
      }
    }
    return snap;
  }

  function refreshFromDisk() {
    try {
      if (sseClients.size) broadcast("poll", { force: false });
      else refreshPortfolio(listProjects(projectsDir).map(loadProjectQueue));
    } catch {
      // Keep the last complete projection while another process changes files.
    }
  }

  function subscribe(req, res) {
    const snap = buildFullState();
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    if (sseClients.size === 0 && !lastBroadcastKey) {
      lastBroadcastKey = `${snap.revision}:${snap.uiVersion}`;
    }
    res.write("retry: 2000\n\n");
    res.write(formatSseFrames(snap, "hello"));
    sseClients.add(res);
    const ping = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        clearInterval(ping);
        sseClients.delete(res);
      }
    }, 15000);
    ping.unref?.();
    req.on("close", () => {
      clearInterval(ping);
      sseClients.delete(res);
    });
  }

  function attach(server) {
    server.on("listening", () => {
      const address = server.address();
      if (address?.port) config.port = address.port;
      // Keep catalog scans off the launchpad request path, including its first poll.
      refreshFromDisk();
      backgroundPollTimer = setInterval(refreshFromDisk, pollIntervalMs);
      backgroundPollTimer.unref?.();
    });

    server.on("close", () => {
      if (backgroundPollTimer) {
        clearInterval(backgroundPollTimer);
        backgroundPollTimer = null;
      }
      for (const res of [...sseClients]) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
    });
  }

  return {
    attach, subscribe, getUiVersion, readIndexWithVersion, buildFullState, broadcast,
    currentRecordingSettings, language, updateOptions, gitDir, bootSha, backendStatus,
    refreshPortfolio, getInbox: () => cachedInbox, renderingJobs,
  };
}
