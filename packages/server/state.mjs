import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { STUDIO_ROOT, readJsonSafe, recordingSettings } from "../core/storage.mjs";
import { listProjects, readProjectGuideDocs } from "../core/projects.mjs";
import { listArchivedReels } from "../core/reels.mjs";
import { getWatchedBundleFiles, listArchivedBundles } from "../core/bundles.mjs";
import { listArchivedRecordings } from "../core/recordings.mjs";
import { listArchivedTexts } from "../core/texts.mjs";
import { buildPortfolio, inboxSummary, projectCard } from "../core/portfolio.mjs";
import { readUpdateChannel } from "../core/updater.mjs";
import { loadFeedbackQueue, projectFeedback, readFeedbackTurns } from "../core/feedback-turns.mjs";
import { feedbackRevision } from "../core/feedback.mjs";
import { localConfigPath, isAgentCallbackConfigured } from "../core/config.mjs";
import { loadCanvasLayout } from "../core/canvas-layout.mjs";
import { STATIC_ASSETS, WEB_DIR, WEB_INDEX, acceptsGzip, sendJson, sendPreEncodedJson } from "./http.mjs";
import { compactBundleForTransport } from "./state-transport.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FULL_VERIFY_EVERY_N_POLLS = 15;

function uiFiles(root, rel = "", files = []) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const name = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) uiFiles(root, name, files);
    else if (entry.isFile() && /\.(?:html|css|mjs|js|svg|json|webmanifest)$/.test(name)) files.push(name);
  }
  return files;
}

function statToken(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false, bigint: true });
    return st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
  } catch {
    return "-";
  }
}

function lstatToken(filePath) {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
    return st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
  } catch {
    return "-";
  }
}

function dirEntryNames(dirPath) {
  try {
    return fs.readdirSync(dirPath).filter(n => !n.startsWith(".")).sort();
  } catch {
    return [];
  }
}

function dirSubdirNames(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith("."))
      .map(e => e.name)
      .sort();
  } catch {
    return [];
  }
}

function projectsRootManifestSig(projectsDir) {
  const parts = [`root=${statToken(projectsDir)}`];
  for (const name of dirSubdirNames(projectsDir)) {
    if (name.startsWith("_")) continue;
    const pDir = path.join(projectsDir, name);
    parts.push(`${name}:j=${statToken(path.join(pDir, "project.json"))}`);
    parts.push(`${name}:t=${statToken(path.join(pDir, "taste-rules.md"))}`);
  }
  return parts.join("|");
}

function projectDiskFingerprint(proj, legacyDecFile) {
  const parts = [];
  const add = (label, filePath) => parts.push(`${label}=${statToken(filePath)}`);
  const addLocal = (label, filePath) => parts.push(`${label}=${lstatToken(filePath)}`);
  const bases = new Set([proj.dir, proj.dataDir]);
  for (const base of bases) {
    add(`p:${base}:json`, path.join(base, "project.json"));
    add(`p:${base}:taste`, path.join(base, "taste-rules.md"));
    add(`p:${base}:vrules`, path.join(base, "video-rules.md"));
    add(`p:${base}:anns`, path.join(base, "annotations.jsonl"));
    add(`p:${base}:turns`, path.join(base, ".feedback-turns.json"));
    add(`p:${base}:frev`, path.join(base, ".feedback-revision.json"));
    add(`p:${base}:canvas`, path.join(base, ".canvas-layout.json"));
  }
  const d = proj.dataDir;
  for (const sub of ["reels", "texts"]) {
    const sd = path.join(d, sub);
    add(`${sub}:cat`, path.join(sd, "catalog.json"));
    add(`${sub}:arch`, path.join(sd, "archive.json"));
    add(`${sub}:pend`, path.join(sd, ".archive-pending.json"));
  }
  const rendersDir = path.join(d, "renders");
  add("renders", rendersDir);
  for (const name of dirEntryNames(rendersDir)) {
    add(`ren:${name}`, path.join(rendersDir, name));
  }
  const recsDir = path.join(d, "recordings");
  add("recs", recsDir);
  add("recs:arch", path.join(recsDir, "archive.json"));
  for (const name of dirSubdirNames(recsDir)) {
    add(`rec:${name}`, path.join(recsDir, name, "meta.json"));
  }
  const bundlesDir = path.join(d, "bundles");
  add("bundles", bundlesDir);
  add("bundles:_arch", path.join(bundlesDir, "_archive"));
  for (const name of dirSubdirNames(bundlesDir)) {
    if (name.startsWith("_")) continue;
    const bDir = path.join(bundlesDir, name);
    add(`b:${name}:spec`, path.join(bDir, "review-bundle.json"));
    add(`b:${name}:dec`, path.join(bDir, "decisions.json"));
    add(`b:${name}:rnd`, path.join(bDir, "_rounds.json"));
    add(`b:${name}:lc`, path.join(bDir, "_lifecycle.json"));
    if (legacyDecFile) add(`b:${name}:leg`, path.join(bDir, legacyDecFile));
    for (const sub of ["antes", "depois", "diffs", "snapshots", "prev-rounds"]) {
      addLocal(`b:${name}:d:${sub}`, path.join(bDir, sub));
    }
    const watched = getWatchedBundleFiles(bDir);
    if (watched) {
      const dirs = new Set();
      for (const file of watched) {
        addLocal(`b:${name}:f:${file}`, file);
        dirs.add(path.dirname(file));
      }
      for (const dir of dirs) addLocal(`b:${name}:fd:${dir}`, dir);
    } else {
      parts.push(`b:${name}:unloaded`);
    }
  }
  if (proj.brand?.logoPath) {
    add("logo", path.resolve(proj.repoPath || proj.dir, proj.brand.logoPath));
  }
  if (proj.repoPath) {
    for (const rel of ["DESIGN.md", "VOICE.md", "BRAND.md", "docs/brand-voice.md", "STORYBOARD.md", "docs/storyboard.md"]) {
      add(`repo:${rel}`, path.join(proj.repoPath, rel));
    }
  }
  for (const g of proj.styleGuides || []) {
    const p = g.resolvedPath || (g.path ? path.resolve(proj.repoPath || proj.dir, g.path) : "");
    if (p) add(`sg:${g.path || p}`, p);
  }
  for (const entry of Array.isArray(proj.docs) ? proj.docs : []) {
    const rawRel = typeof entry === "string" ? entry.trim() : String(entry?.path || "").trim();
    if (!rawRel) continue;
    for (const base of new Set([proj.repoPath, proj.dir].filter(Boolean))) {
      add(`doc:${base}:${rawRel}`, path.resolve(base, rawRel));
    }
  }
  return parts.join("|");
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
  let lastUiStatSig = "";
  let backgroundPollTimer = null;
  let pollCounter = 0;
  const pollIntervalMs = Number(config.pollIntervalMs || 2000);

  const serverInstanceId = crypto.randomBytes(6).toString("hex");
  let stateSeq = 0;

  // Per-project queue cache & last serialized/gzipped HTTP state cache.
  const projectQueueCache = new Map();
  let cachedTransport = null; // { snap, rawBuf, gzBuf, diskSig, revision, uiVersion }

  function computeUiHash(rawHtml = null) {
    try {
      const statParts = [];
      const entries = [];
      for (const [area, { root }] of Object.entries(STATIC_ASSETS)) {
        if (!fs.existsSync(root)) continue;
        for (const rel of uiFiles(root).sort()) {
          const full = path.join(root, rel);
          const st = fs.statSync(full, { throwIfNoEntry: false, bigint: true });
          statParts.push(`${area}/${rel}:${st?.ino}:${st?.size}:${st?.mtimeNs}:${st?.ctimeNs}`);
          entries.push([area, root, rel, full]);
        }
      }
      const sig = statParts.join("\n");
      if (rawHtml === null && sig === lastUiStatSig && lastValidUiVersion !== "unknown") {
        return lastValidUiVersion;
      }
      const hash = crypto.createHash("sha256");
      for (const [area, root, rel, full] of entries) {
        hash.update("\0" + area + "/" + rel + "\0");
        hash.update(rawHtml !== null && root === WEB_DIR && rel === "index.html" ? rawHtml : fs.readFileSync(full));
      }
      const next = hash.digest("hex").slice(0, 12);
      lastValidUiVersion = next;
      if (rawHtml === null) lastUiStatSig = sig;
      return next;
    } catch {
      return lastValidUiVersion !== "unknown" ? lastValidUiVersion : "unknown";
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
    return computeUiHash(null);
  }

  function loadProjectQueue(p) {
    const { reels, bundles: loaded, recordings, texts, annotations } = loadFeedbackQueue(p.id, projectsDir);
    const bundles = loaded.map(({ dir, ...bundle }) => {
      // The shared bundle reader keeps only generic run fields.
      if (bundle.run?.axis === "journey" && bundle.items[0]?.journey) {
        bundle.run.flowId = bundle.items[0].journey.flowId;
        bundle.run.stepCount = bundle.items.length;
        bundle.run.firstDivergentItemId = bundle.items.find(item => item.journey?.firstDivergent)?.id ?? null;
      }
      return compactBundleForTransport(bundle);
    });
    const archivedRecordings = listArchivedRecordings(p.id, projectsDir).length;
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
      canvasLayout: loadCanvasLayout(p.id, projectsDir),
      archivedCounts: {
        ...(recordings.length || archivedRecordings ? { recordings: archivedRecordings } : {}),
        bundles: listArchivedBundles(p.id, projectsDir).length,
        reels: listArchivedReels(p.id, projectsDir).length,
        texts: listArchivedTexts(p.id, projectsDir).length,
      },
    };
  }

  function computeDiskSignature(projs, uiVersion, fpMap = null) {
    const legacyDecFile = process.env.STUDIO_LEGACY_DECISIONS_FILE || "";
    const parts = [
      `ui=${uiVersion}`,
      `cfg=${statToken(local)}`,
      `root=${statToken(projectsDir)}`,
      `jobs=${JSON.stringify([...renderingJobs.entries()])}`,
    ];
    for (const p of projs) {
      const fp = fpMap?.has(p.id) ? fpMap.get(p.id) : projectDiskFingerprint(p, legacyDecFile);
      if (fpMap && !fpMap.has(p.id)) fpMap.set(p.id, fp);
      parts.push(`proj:${p.id}=${fp}`);
    }
    return parts.join("\n");
  }

  function refreshPortfolio(projects) {
    const nextCards = projects ? projects.map(project => projectCard(project, config)) : cards;
    if (!nextCards) throw Object.assign(new Error("Project queues unavailable"), { statusCode: 503 });
    const hq = buildPortfolio(nextCards, config);
    cachedInbox = inboxSummary(hq);
    cards = nextCards;
    return hq;
  }

  function encodeState(snap, diskSig) {
    const jsonStr = JSON.stringify(snap);
    const rawBuf = Buffer.from(jsonStr, "utf8");
    const gzBuf = rawBuf.length >= 1024 ? zlib.gzipSync(rawBuf, { level: 1 }) : null;
    cachedTransport = { snap, jsonStr, rawBuf, gzBuf, diskSig, revision: snap.revision, uiVersion: snap.uiVersion };
    return cachedTransport;
  }

  const hasUnloadedBundle = (sig) => typeof sig === "string" && sig.includes(":unloaded");

  function buildFullState({ readOnly = false, projectId = null, verifyAll = true } = {}) {
    const uiVersionBefore = getUiVersion();
    const rootSigBefore = projectsRootManifestSig(projectsDir);
    const rawProjects = listProjects(projectsDir);
    const legacyDecFile = process.env.STUDIO_LEGACY_DECISIONS_FILE || "";
    const fpBeforeByProj = new Map();
    const diskSigBefore = computeDiskSignature(rawProjects, uiVersionBefore, fpBeforeByProj);
    const activeIds = new Set(rawProjects.map(p => p.id));
    for (const id of projectQueueCache.keys()) {
      if (!activeIds.has(id)) projectQueueCache.delete(id);
    }

    let anyReloaded = false;
    const fpAfterByProj = new Map();
    const projects = rawProjects.map(p => {
      const fpBefore = fpBeforeByProj.get(p.id);
      const cached = projectQueueCache.get(p.id);
      const canReuse = Boolean(cached && cached.fp && !hasUnloadedBundle(fpBefore) && cached.fp === fpBefore && !verifyAll && (!projectId || p.id !== projectId));
      if (canReuse) {
        fpAfterByProj.set(p.id, fpBefore);
        return { ...cached.queue, guideDocs: cached.guideDocs };
      }
      anyReloaded = true;
      const queue = loadProjectQueue(p);
      const guideDocs = readProjectGuideDocs(p.id, projectsDir);
      const fpAfter = projectDiskFingerprint(p, legacyDecFile);
      fpAfterByProj.set(p.id, fpAfter);
      // Only cache the project fingerprint when nothing mutated concurrently and all bundles are tracked.
      const stableProjFp = fpBefore === fpAfter && !hasUnloadedBundle(fpAfter) ? fpAfter : "";
      projectQueueCache.set(p.id, { fp: stableProjFp, queue, guideDocs });
      return { ...queue, guideDocs };
    });

    const allRecordings = projects.flatMap(p => p.recordings);
    const hq = refreshPortfolio(projects);
    const feedbackReady = { pendingProjects: 0, pendingRoutes: 0, pendingItems: 0,
      webhookConfigured: isAgentCallbackConfigured(config), lastCommittedAt: null, projects: [] };
    for (const project of projects) {
      project.feedbackRevision = feedbackRevision(project.id, projectsDir, project, allRecordings, { readOnly });
      const history = readFeedbackTurns(project.id, projectsDir);
      const { lastTurnId: turnId, lastCommittedAt: committedAt, lastCommittedRevision } = history;
      project.lastFeedbackTurn = turnId ? { turnId, committedAt, feedbackRevision: lastCommittedRevision } : null;
      if (committedAt && committedAt > (feedbackReady.lastCommittedAt || "")) feedbackReady.lastCommittedAt = committedAt;
      const company = hq.companies.find(c => c.id === project.id);
      const summary = projectFeedback(project, company, allRecordings, history, { projectsDir, config, compact: true });
      if (summary.routeCount) {
        feedbackReady.projects.push(summary);
        feedbackReady.pendingProjects++;
        feedbackReady.pendingRoutes += summary.routeCount;
        feedbackReady.pendingItems += summary.pendingItems;
      }
    }
    const payload = {
      uiVersion: uiVersionBefore, feedbackReady,
      serverInstanceId,
      stateSeq: ++stateSeq,
      serverTs: new Date().toISOString(),
      hq,
      language: language(),
      agentCallbackConfigured: isAgentCallbackConfigured(config),
      recordingSettings: currentRecordingSettings(),
      updateChannel: config.disableUpdates ? "stable" : readUpdateChannel(updateOptions),
      defaultProject: config.defaultProject || projects[0]?.id || null,
      fluidVoiceUrl: config.fluidVoiceUrl || "",
      reframeConfigured: Boolean(reframeProvider || String(config.reframeUrl || "").trim() || String(config.reframeCommand || "").trim()),
      rendering: [...renderingJobs.entries()].map(([k, v]) => ({ key: k, ...v })),
      projects,
    };
    const revision = crypto.createHash("sha256").update(JSON.stringify({ projects, language: payload.language, recordingSettings: payload.recordingSettings, rendering: payload.rendering, hq: payload.hq, updateChannel: payload.updateChannel })).digest("hex").slice(0, 12);
    const snap = { revision, ...payload };
    const rootSigAfter = projectsRootManifestSig(projectsDir);
    const uiVersionAfter = getUiVersion();
    const rootChanged = rootSigBefore !== rootSigAfter;
    if (rootChanged) projectQueueCache.clear();
    const diskSigAfter = anyReloaded
      ? computeDiskSignature(listProjects(projectsDir), uiVersionAfter, fpAfterByProj)
      : (uiVersionAfter === uiVersionBefore ? diskSigBefore : "");
    const stableDiskSig = (
      !rootChanged &&
      uiVersionBefore === uiVersionAfter &&
      diskSigBefore === diskSigAfter &&
      !hasUnloadedBundle(diskSigAfter)
    ) ? diskSigAfter : "";
    if (!readOnly) encodeState(snap, stableDiskSig);
    return snap;
  }

  function getFreshEncodedState({ verifyAll = false } = {}) {
    const uiVersion = getUiVersion();
    const rawProjects = listProjects(projectsDir);
    const diskSig = computeDiskSignature(rawProjects, uiVersion);
    if (!verifyAll && !hasUnloadedBundle(diskSig) && cachedTransport && cachedTransport.diskSig && cachedTransport.diskSig === diskSig) {
      return cachedTransport;
    }
    const snap = buildFullState({ verifyAll });
    return cachedTransport && cachedTransport.snap === snap ? cachedTransport : encodeState(snap, "");
  }

  function sendState(req, res, url) {
    const ifRevision = url?.searchParams?.get("ifRevision") || "";
    const ifUiVersion = url?.searchParams?.get("ifUiVersion") || "";
    const entry = getFreshEncodedState({ verifyAll: !ifRevision });
    if (ifRevision && entry.revision === ifRevision && (!ifUiVersion || entry.uiVersion === ifUiVersion)) {
      return sendJson(res, 200, { unchanged: true, revision: entry.revision, uiVersion: entry.uiVersion });
    }
    return sendPreEncodedJson(res, 200, entry.rawBuf, entry.gzBuf);
  }

  function formatSseFrames(snap, reason = "update", jsonStr = null) {
    const snapJson = jsonStr || JSON.stringify(snap);
    const snapFrame = `event: snapshot\ndata: ${snapJson}\n\n`;
    const metaFrame = `event: state\ndata: ${JSON.stringify({ reason, revision: snap.revision, uiVersion: snap.uiVersion, stateSeq: snap.stateSeq, serverTs: snap.serverTs })}\n\n`;
    const turnFrame = reason === "feedback_ready"
      ? `event: feedback_ready\ndata: ${JSON.stringify({ revision: snap.revision, feedbackReady: snap.feedbackReady })}\n\n` : "";
    return snapFrame + metaFrame + turnFrame;
  }

  function pushSnapshotToSse(snap, reason = "update", jsonStr = null) {
    lastBroadcastKey = `${snap.revision}:${snap.uiVersion}`;
    if (sseClients.size === 0) return;
    const frames = formatSseFrames(snap, reason, jsonStr);
    for (const client of [...sseClients]) {
      try {
        client.sendSnapshot(frames);
      } catch {
        client.close();
      }
    }
  }

  function broadcast(reason = "update", { force = true, projectId = null, verifyAll = false } = {}) {
    if (projectId) projectQueueCache.delete(projectId);
    const snap = buildFullState({ projectId, verifyAll: verifyAll || !projectId });
    const key = `${snap.revision}:${snap.uiVersion}`;
    if (!force && key === lastBroadcastKey) return snap;
    pushSnapshotToSse(snap, reason, cachedTransport?.snap === snap ? cachedTransport.jsonStr : null);
    return snap;
  }

  function refreshFromDisk() {
    try {
      pollCounter += 1;
      const forceVerify = pollCounter % FULL_VERIFY_EVERY_N_POLLS === 0;
      const uiVersion = getUiVersion();
      const rawProjects = listProjects(projectsDir);
      const diskSig = computeDiskSignature(rawProjects, uiVersion);
      const unchangedOnDisk = Boolean(!forceVerify && !hasUnloadedBundle(diskSig) && cachedTransport && cachedTransport.diskSig && cachedTransport.diskSig === diskSig);
      const ssePending = Boolean(sseClients.size && cachedTransport && `${cachedTransport.revision}:${cachedTransport.uiVersion}` !== lastBroadcastKey);
      if (unchangedOnDisk && !ssePending) {
        return;
      }
      if (sseClients.size) {
        if (unchangedOnDisk && ssePending) {
          pushSnapshotToSse(cachedTransport.snap, "poll", cachedTransport.jsonStr);
        } else {
          broadcast("poll", { force: false, verifyAll: forceVerify });
        }
      } else {
        buildFullState({ verifyAll: forceVerify });
      }
    } catch {
      // Keep the last complete projection while another process changes files.
    }
  }

  const SSE_HIGH_WATER_BYTES = 64 * 1024;
  const sseStallTimeoutMs = Number(config.sseStallTimeoutMs || 30_000);
  const ssePingIntervalMs = Number(config.ssePingIntervalMs || 15_000);

  function subscribe(req, res) {
    const entry = getFreshEncodedState({ verifyAll: false });
    const snap = entry.snap;
    const useGzip = acceptsGzip(req);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Vary": "Accept-Encoding",
      ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
    });
    res.flushHeaders?.();
    if (sseClients.size === 0 && !lastBroadcastKey) {
      lastBroadcastKey = `${snap.revision}:${snap.uiVersion}`;
    }

    const gz = useGzip ? zlib.createGzip({ level: 1 }) : null;
    if (gz) {
      gz.pipe(res);
    }

    let closed = false;
    let flushing = false;
    let pendingSnapshot = null;
    let stalledSince = 0;

    const isBackpressured = () => Boolean(
      res.writableNeedDrain ||
      res.writableLength > SSE_HIGH_WATER_BYTES ||
      (res.socket && (res.socket.writableNeedDrain || res.socket.writableLength > SSE_HIGH_WATER_BYTES)) ||
      (gz && (gz.writableNeedDrain || gz.writableLength > SSE_HIGH_WATER_BYTES))
    );

    const markStalledOrClose = () => {
      if (!stalledSince) stalledSince = Date.now();
      else if (Date.now() - stalledSince >= sseStallTimeoutMs) {
        client.close({ destroy: true });
        return true;
      }
      return false;
    };

    const writeChunk = (chunk) => {
      if (closed || res.destroyed || res.writableEnded) throw new Error("SSE closed");
      if (gz) {
        flushing = true;
        const ok = gz.write(chunk);
        if (!ok || isBackpressured()) stalledSince ||= Date.now();
        gz.flush(zlib.constants.Z_SYNC_FLUSH, () => {
          flushing = false;
          if (closed) return;
          if (isBackpressured()) {
            stalledSince ||= Date.now();
            return;
          }
          if (pendingSnapshot) {
            const next = pendingSnapshot;
            pendingSnapshot = null;
            stalledSince = 0;
            try { writeChunk(next); } catch { client.close(); }
          } else {
            stalledSince = 0;
          }
        });
      } else {
        const ok = res.write(chunk);
        if (!ok || isBackpressured()) stalledSince ||= Date.now();
        else stalledSince = 0;
      }
    };

    const onDrain = () => {
      if (closed) return;
      if (isBackpressured()) return;
      stalledSince = 0;
      if (!flushing && pendingSnapshot) {
        const next = pendingSnapshot;
        pendingSnapshot = null;
        try { writeChunk(next); } catch { client.close(); }
      }
    };

    const client = {
      sendSnapshot(frames) {
        if (closed || res.destroyed || res.writableEnded) throw new Error("SSE closed");
        if (flushing || isBackpressured()) {
          pendingSnapshot = frames;
          markStalledOrClose();
          return;
        }
        stalledSince = 0;
        writeChunk(frames);
      },
      sendPing() {
        if (closed || res.destroyed || res.writableEnded) throw new Error("SSE closed");
        if (flushing || pendingSnapshot || isBackpressured()) {
          markStalledOrClose();
          return;
        }
        writeChunk(`: ping ${Date.now()}\n\n`);
      },
      close({ destroy = false } = {}) {
        if (closed) return;
        closed = true;
        pendingSnapshot = null;
        clearInterval(ping);
        sseClients.delete(client);
        if (gz) {
          try { gz.unpipe(res); } catch {}
          try { gz.destroy(); } catch {}
        }
        try { res.socket?.off("drain", onDrain); } catch {}
        if (destroy) {
          try { res.destroy(); } catch {}
          try { req.destroy?.(); } catch {}
          try { res.socket?.destroy?.(); } catch {}
        } else {
          try { if (!res.writableEnded && !res.destroyed) res.end(); } catch {}
        }
      },
    };

    const ping = setInterval(() => {
      try {
        client.sendPing();
      } catch {
        client.close();
      }
    }, ssePingIntervalMs);
    ping.unref?.();

    if (gz) {
      gz.on("drain", onDrain);
      gz.on("error", () => client.close());
    }
    res.on("drain", onDrain);
    res.socket?.on("drain", onDrain);
    res.on("error", () => client.close());
    req.on("close", () => client.close());
    res.on("close", () => client.close());

    sseClients.add(client);
    try {
      client.sendSnapshot("retry: 2000\n\n" + formatSseFrames(snap, "hello", entry.jsonStr));
    } catch {
      client.close();
    }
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
      for (const client of [...sseClients]) {
        client.close();
      }
      sseClients.clear();
    });
  }

  return {
    attach, subscribe, sendState, getUiVersion, readIndexWithVersion, buildFullState, broadcast,
    currentRecordingSettings, language, updateOptions, gitDir, bootSha, backendStatus,
    refreshPortfolio, getInbox: () => cachedInbox, renderingJobs,
  };
}
