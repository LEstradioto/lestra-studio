import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECTS_DIR, STUDIO_ROOT, loadStudioConfig, updateStudioLocalSettings } from "../core/storage.mjs";
import { createProject, listProjects, resolveBrandLogoFile } from "../core/projects.mjs";
import { resolveRenderFile } from "../core/reels.mjs";
import { resolveBundleAssetPath } from "../core/bundles.mjs";
import { listAnnotations, resolveAnnotationAudioFile, resolveAnnotationFrameFile } from "../core/annotations.mjs";
import { getRecordingMeta, refreshRecordingMediaPreferences, resolveRecordingFile } from "../core/recordings.mjs";
import { applyStudioUpdate, getUpdateStatus, setUpdateChannel } from "../core/updater.mjs";
import { normalizeConfig } from "../core/config.mjs";
import { guardApiRequest, sendJson, readBody, readJsonBody, serveUiAsset, streamFileWithRanges, NO_CACHE } from "./http.mjs";
import { createThumbnailer, isRasterImagePath } from "./thumbnails.mjs";
import { buildGlobalFeedbackPreview, commitGlobalFeedbackTurn } from "./feedback-ready.mjs";
import { createState } from "./state.mjs";
import { transcribeAudioBuffer as transcribe } from "./stt.mjs";
import { projectRoute } from "./routes.mjs";
import { recoverStaleRecordingsInBackground } from "./upload.mjs";

const exec = promisify(execFile);

export function createStudioServer({ projectsDir = PROJECTS_DIR, config = loadStudioConfig(), renderDraft = null, reframeProvider = null, updater = {}, settingsPath = updater.statePath, ffmpegPath = "ffmpeg", thumbCacheDir } = {}) {
  config = normalizeConfig(config);
  const basePrefix = String(config.basePath || "").replace(/\/+$/, "");
  const thumbnailer = createThumbnailer({ ffmpegPath, ...(thumbCacheDir ? { cacheDir: thumbCacheDir } : {}) });

  function stripBase(pathname) {
    return basePrefix && pathname.startsWith(basePrefix + "/") ? pathname.slice(basePrefix.length) : pathname;
  }

  const state = createState({ projectsDir, config, reframeProvider, updater, settingsPath, basePrefix });
  const { getUiVersion, readIndexWithVersion, buildFullState, broadcast, currentRecordingSettings,
    language, updateOptions, gitDir, bootSha, backendStatus, refreshPortfolio, getInbox } = state;
  const transcribeAudioBuffer = (...args) => transcribe({ ...config, language: language() }, ...args);
  const context = { projectsDir, config, renderDraft, reframeProvider, ffmpegPath, transcribeAudioBuffer, state };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const p = stripBase(url.pathname);
      guardApiRequest(req, p, config);
      // Match the request target before URL normalization can erase a dot segment or backslash.
      const rawPath = stripBase(req.url.split("?", 1)[0]);
      const frameMedia = /^\/media\/([^/]+)\/annotations-frames\/(.*)$/.exec(rawPath);
      if (frameMedia && ["GET", "HEAD"].includes(req.method)) {
        const [projectId, name] = frameMedia.slice(1).map(decodeURIComponent);
        const file = resolveAnnotationFrameFile(projectId, name, projectsDir);
        if (!file || !listAnnotations(projectId, {}, projectsDir).some(row => row.frameFile === name)) {
          return sendJson(res, 404, { error: "Frame not found" });
        }
        return streamFileWithRanges(req, res, file, { allRanges: true });
      }
      const renderMedia = /^\/media\/([^/]+)\/renders\/(.*)$/.exec(rawPath);
      if (renderMedia && ["GET", "HEAD"].includes(req.method)) {
        const [projectId, rel] = renderMedia.slice(1).map(decodeURIComponent);
        const file = resolveRenderFile(projectId, rel, projectsDir);
        if (!file) return sendJson(res, 404, { error: "Render not found" });
        if (/\.svg$/i.test(file)) {
          res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
          res.setHeader("X-Content-Type-Options", "nosniff");
        }
        return streamFileWithRanges(req, res, file, { allRanges: true });
      }
      const recordingMedia = /^\/media\/([^/]+)\/recordings\/([^/]+)\/(.*)$/.exec(rawPath);
      if (recordingMedia && ["GET", "HEAD"].includes(req.method)) {
        const [projectId, id, rel] = recordingMedia.slice(1).map(decodeURIComponent);
        const file = resolveRecordingFile(projectId, id, rel, projectsDir);
        const mime = rel === "raw.webm" ? getRecordingMeta(projectId, id, projectsDir).rawMime : undefined;
        return streamFileWithRanges(req, res, file, { allRanges: true, mime });
      }
      const asset = /^\/(web|inspector)\/(.*)$/.exec(rawPath);
      if (asset && (req.method === "GET" || req.method === "HEAD")) {
        return serveUiAsset(req, res, asset[1], asset[2]);
      }
      if (basePrefix && url.pathname === basePrefix) {
        res.writeHead(302, { Location: basePrefix + "/" + url.search });
        return res.end();
      }
      if ((req.method === "GET" || req.method === "HEAD") && (p === "/" || p === "/index.html")) {
        if (!url.searchParams.get("project") && url.searchParams.get("company")) {
          url.searchParams.set("project", url.searchParams.get("company"));
          url.searchParams.delete("company");
          res.writeHead(302, { Location: basePrefix + p + url.search, ...NO_CACHE });
          return res.end();
        }
        const { html, uiVersion } = readIndexWithVersion();
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "X-Studio-Version": uiVersion, ...NO_CACHE });
        return res.end(req.method === "HEAD" ? undefined : html);
      }

      if (req.method === "GET" && p === "/api/health") {
        const currentSha = bootSha && await exec("git", ["rev-parse", "--short", "HEAD"], { cwd: gitDir, timeout: 1500 })
          .then(({ stdout }) => stdout.trim(), () => null);
        return sendJson(res, 200, {
          ok: true, service: "lestra-studio", projects: listProjects(projectsDir).length, uiVersion: getUiVersion(),
          ...backendStatus(currentSha),
        });
      }

      if (req.method === "GET" && p === "/api/inbox-summary") {
        const cachedInbox = getInbox();
        if (!cachedInbox) return sendJson(res, 503, { ok: false, studio: "creative", healthy: false });
        return sendJson(res, 200, cachedInbox);
      }
      if (req.method === "GET" && p === "/api/hq") {
        return sendJson(res, 200, refreshPortfolio());
      }
      if (req.method === "GET" && p === "/api/system/status") {
        const { connectivity } = refreshPortfolio();
        const update = config.disableUpdates ? { disabled: true } : await getUpdateStatus({ ...updateOptions, fetchRemote: url.searchParams.get("check") === "1" });
        return sendJson(res, 200, {
          ok: true, language: language(), recordingSettings: currentRecordingSettings(), ...connectivity, t3Connect: { configured: connectivity.t3ConnectConfigured },
          uiVersion: getUiVersion(), nodeVersion: process.version, uptimeSec: Math.floor(process.uptime()), update,
          ...backendStatus(update.currentSha),
        });
      }
      if (req.method === "POST" && p === "/api/system/settings") {
        const patch = await readJsonBody(req);
        updateStudioLocalSettings(patch, settingsPath);
        const settings = currentRecordingSettings();
        if (Object.hasOwn(patch, "recordingAgentVariant")) {
          for (const project of listProjects(projectsDir)) refreshRecordingMediaPreferences(project.id, settings.recordingAgentVariant, projectsDir);
        }
        const state = broadcast("recording_settings_updated");
        return sendJson(res, 200, { ok: true, language: language(), recordingSettings: settings, state });
      }
      if (config.disableUpdates && p.startsWith("/api/system/update/")) {
        return sendJson(res, 403, { error: "Updates are disabled" });
      }
      if (req.method === "POST" && p === "/api/system/update/channel") {
        const body = await readJsonBody(req);
        const channel = setUpdateChannel(body?.channel, updateOptions);
        const state = broadcast("update_channel_changed");
        return sendJson(res, 200, { ok: true, channel, state });
      }
      if (req.method === "POST" && p === "/api/system/update/apply") {
        const body = await readJsonBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected JSON object");
        const result = await applyStudioUpdate({ ...updateOptions, dryRun: body.dryRun });
        const state = broadcast("system_update_checked");
        return sendJson(res, 200, { ...result, state });
      }

      if (req.method === "GET" && p === "/api/feedback-ready/preview") {
        return sendJson(res, 200, { ok: true, preview: buildGlobalFeedbackPreview(projectsDir, config) });
      }
      if (req.method === "POST" && p === "/api/feedback-ready") {
        const result = await commitGlobalFeedbackTurn(await readJsonBody(req), context);
        const state = result.committed ? broadcast("feedback_ready") : buildFullState({ readOnly: result.dryRun });
        return sendJson(res, 200, { ...result, state });
      }
      if (req.method === "GET" && p === "/api/state") {
        return state.sendState(req, res, url);
      }
      if (req.method === "GET" && p === "/api/events") return state.subscribe(req, res);

      // Create new project
      if (req.method === "POST" && p === "/api/projects") {
        const body = await readJsonBody(req);
        const created = createProject(body, projectsDir);
        const state = broadcast("project_created");
        return sendJson(res, 201, { ok: true, project: { id: created.id, name: created.name }, state });
      }

      if (req.method === "POST" && p === "/api/voice/transcribe") {
        const audioBuf = await readBody(req, 20 * 1024 * 1024);
        if (!audioBuf.length) {
          return sendJson(res, 400, { ok: false, error: "Empty audio" });
        }
        const out = await transcribeAudioBuffer(audioBuf, req.headers["content-type"]);
        if (out.ok) return sendJson(res, 200, { ok: true, provider: out.provider, text: out.text });
        return sendJson(res, 503, { ok: false, provider: out.provider, error: out.error });
      }

      // Project-scoped routes: /api/projects/:projectId/...
      const mProj = /^\/api\/projects\/([^/]+)(.*)$/.exec(p);
      if (mProj) {
        const projectId = decodeURIComponent(mProj[1]);
        const sub = mProj[2] || "/";
        return await projectRoute(req, res, url, projectId, sub, context);
      }

      // Media routes: /media/:projectId/annotations-audio/:file, /media/:projectId/bundles/:bundleId/*
      if (req.method === "GET" || req.method === "HEAD") {
        const logo = /^\/media\/([^/]+)\/brand-logo$/.exec(rawPath);
        if (logo) {
          const file = resolveBrandLogoFile(decodeURIComponent(logo[1]), projectsDir);
          if (!file) return sendJson(res, 404, { error: "Brand logo not found" });
          res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
          res.setHeader("X-Content-Type-Options", "nosniff");
          const mime = /\.svg$/i.test(file) ? "image/svg+xml; charset=utf-8" : undefined;
          return streamFileWithRanges(req, res, file, { mime });
        }
        const mAudio = /^\/media\/([^/]+)\/annotations-audio\/([^/]+)$/.exec(rawPath);
        if (mAudio) {
          const [projectId, name] = mAudio.slice(1).map(decodeURIComponent);
          const file = resolveAnnotationAudioFile(projectId, name, projectsDir);
          if (!file || !listAnnotations(projectId, {}, projectsDir).some(row => row.audioFile === name)) {
            return sendJson(res, 404, { error: "Audio not found" });
          }
          return streamFileWithRanges(req, res, file);
        }
        const mBundleAsset = /^\/media\/([^/]+)\/bundles\/([^/]+)\/(.+)$/.exec(p);
        if (mBundleAsset) {
          const file = resolveBundleAssetPath(
            decodeURIComponent(mBundleAsset[1]),
            decodeURIComponent(mBundleAsset[2]),
            decodeURIComponent(mBundleAsset[3]),
            projectsDir
          );
          if (!file) return sendJson(res, 404, { error: "Bundle asset not found" });
          if (/\.html?$/i.test(file)) {
            res.setHeader("Content-Security-Policy", "default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'self'; sandbox allow-scripts allow-forms");
            res.setHeader("X-Content-Type-Options", "nosniff");
            return streamFileWithRanges(req, res, file);
          }
          if (/\.svg$/i.test(file)) {
            res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
            res.setHeader("X-Content-Type-Options", "nosniff");
            return streamFileWithRanges(req, res, file);
          }
          const versionParam = url.searchParams.get("v");
          const hasVersionToken = Boolean(versionParam && /^[a-zA-Z0-9._-]{4,80}$/.test(versionParam));
          const thumbParam = url.searchParams.get("thumb");
          if (thumbParam && isRasterImagePath(file)) {
            const thumb = await thumbnailer.getThumbnail(file, thumbParam);
            if (thumb) {
              return streamFileWithRanges(req, res, thumb.filePath, { mime: thumb.mime, immutable: hasVersionToken });
            }
          }
          return streamFileWithRanges(req, res, file, { immutable: hasVersionToken && isRasterImagePath(file) });
        }
      }

      return sendJson(res, 404, { error: "Not found", path: p });
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const status = Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 600 ? Number(err.statusCode) : 400;
      return sendJson(res, status, { ...(status === 409 && { ok: false }), error: err.message || "Bad request", ...(err?.code ? { code: err.code } : {}) });
    }
  });

  state.attach(server);
  try { recoverStaleRecordingsInBackground(context); } catch {}
  const recoveryTimer = setInterval(() => {
    try { recoverStaleRecordingsInBackground(context); } catch {}
  }, 60_000);
  recoveryTimer.unref?.();
  server.on("close", () => clearInterval(recoveryTimer));
  return { server, broadcast, buildFullState };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = loadStudioConfig();
  const host = process.env.HOST || cfg.host || "127.0.0.1";
  const port = Number(process.env.PORT || cfg.port || 4215);
  const { server } = createStudioServer({ config: { ...cfg, host, port } });
  server.listen(port, host, () => {
    console.log(`[lestra-studio] listening on http://${host}:${port} (root=${STUDIO_ROOT})`);
  });
}
