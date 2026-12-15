import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { PROJECTS_DIR, resolveConfinedFile, ensureDir, loadStudioConfig } from "../core/storage.mjs";
import { loadProject, resolveBrandLogoFile } from "../core/projects.mjs";
import { copyRenderVideo, listReels, upsertReel } from "../core/reels.mjs";

const run = promisify(execFile);
const require = createRequire(import.meta.url);

function playwrightChromium() {
  for (const module of [process.env.LESTRA_PLAYWRIGHT_PATH, "playwright", "playwright-core"].filter(Boolean)) {
    try {
      const { chromium } = require(module);
      if (chromium?.executablePath) return chromium;
    } catch { /* Playwright is optional. */ }
  }
}

export function findChrome(chromium = playwrightChromium()) {
  const candidates = [process.env.CHROME_BIN, chromium?.executablePath()];
  candidates.push("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome-headless-shell",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  for (const binary of candidates.filter(Boolean)) {
    const files = path.isAbsolute(binary) ? [binary]
      : (process.env.PATH || "").split(path.delimiter).filter(Boolean).map(dir => path.join(dir, binary));
    for (const file of files) {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        if (fs.statSync(file).isFile()) return file;
      } catch { /* Try the next installed browser. */ }
    }
  }
  throw new Error("Chrome or Chromium is required. Set CHROME_BIN or install Playwright Chromium.");
}

function dataImage(file) {
  if (!file) return null;
  const mime = { ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };
  const type = mime[path.extname(file).toLowerCase()];
  return type ? `data:${type};base64,${fs.readFileSync(file).toString("base64")}` : null;
}

function escHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function splitScriptIntoScenes(reel) {
  if (Array.isArray(reel.scenes) && reel.scenes.length >= 2) {
    return reel.scenes.map((sc, i) => ({
      index: i,
      kicker: sc.kicker || (i === 0 ? "HOOK" : i === reel.scenes.length - 1 ? "CLOSE" : `SCENE ${i + 1}`),
      headline: sc.headline || "",
      spoken: sc.spoken || sc.caption || sc.headline || "",
      highlight: sc.highlight || "",
      backgroundImage: sc.backgroundImage || null,
      theme: sc.theme || (i === 0 || i === reel.scenes.length - 1 ? "dark" : "light"),
    }));
  }
  const lines = String(reel.script || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return [{ index: 0, kicker: "DRAFT", headline: reel.title, spoken: reel.title, highlight: "", theme: "dark" }];
  }
  const scenes = [];
  for (let i = 0; i < lines.length; i += 2) {
    const chunk = lines.slice(i, i + 2);
    const idx = scenes.length;
    scenes.push({
      index: idx,
      kicker: idx === 0 ? "HOOK" : i + 2 >= lines.length ? "CLOSE" : `PART ${idx + 1}`,
      headline: chunk[0],
      spoken: chunk.join(" "),
      highlight: chunk[1] || "",
      theme: idx === 0 || i + 2 >= lines.length ? "dark" : "light",
    });
  }
  return scenes;
}

function buildSceneHtml({ project, reel, scene, totalScenes, logo, bgDataUri = null }) {
  const pal = project.brand?.palette || {};
  const primary = pal.primary || "#c66b3d";
  const bgLight = pal.bg || "#FAF8F4";
  const inkLight = pal.ink || "#1F2328";
  const hasBgImg = Boolean(bgDataUri);
  const isDark = hasBgImg || scene.theme === "dark";
  const bg = isDark ? "#13161E" : bgLight;
  const fg = isDark ? "#F5F7FA" : inkLight;
  const muted = isDark ? "#D1D5DB" : "#5C636E";
  const cardBg = hasBgImg ? "rgba(15,18,26,0.68)" : isDark ? "rgba(255,255,255,0.06)" : "#FFFFFF";
  const cardBorder = hasBgImg ? "rgba(255,255,255,0.22)" : isDark ? "rgba(255,255,255,0.12)" : "#E5DFD3";
  const pct = Math.round(((scene.index + 1) / totalScenes) * 100);
  const logoHtml = logo
    ? `<img class="logo-svg" src="${logo}" alt="">`
    : `<div class="logo-dot" style="background:${escHtml(primary)}"></div>`;
  const frameBgCss = hasBgImg
    ? `linear-gradient(180deg, rgba(12,14,20,0.66) 0%, rgba(12,14,20,0.24) 36%, rgba(12,14,20,0.52) 66%, rgba(12,14,20,0.92) 100%), url("${bgDataUri}") center/cover no-repeat`
    : isDark
      ? `radial-gradient(circle at 85% 12%, ${primary}38, transparent 48%), radial-gradient(circle at 15% 88%, ${primary}22, transparent 42%), #13161E`
      : `radial-gradient(circle at 90% 8%, ${primary}1c, transparent 44%), ${bgLight}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 540px; height: 960px; overflow: hidden;
    background: ${bg}; color: ${fg};
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .frame {
    width: 540px; height: 960px; padding: 44px 36px 40px;
    display: flex; flex-direction: column; justify-content: space-between;
    position: relative;
    background: ${frameBgCss};
  }
  .top {
    display: flex; align-items: center; justify-content: space-between;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .logo-svg { width: 28px; height: 24px; object-fit: contain; }
  .logo-dot { width: 14px; height: 14px; border-radius: 50%; }
  .brand-txt { font-size: 15px; font-weight: 800; letter-spacing: -0.01em; }
  .draft-pill {
    font-size: 11px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase;
    padding: 5px 10px; border-radius: 999px;
    background: ${primary}26; color: ${isDark ? "#FFD4BE" : primary};
    border: 1px solid ${primary}55;
  }
  .body {
    display: flex; flex-direction: column; gap: ${hasBgImg ? "14px" : "22px"};
    margin: ${hasBgImg ? "auto 0 18px" : "auto 0"};
  }
  .kicker {
    display: inline-flex; align-self: flex-start;
    font-size: 12px; font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase;
    color: ${hasBgImg ? "#FFD4BE" : primary};
    background: ${hasBgImg ? "rgba(15,18,26,0.72)" : `${primary}1c`}; padding: 6px 12px; border-radius: 8px;
    border: ${hasBgImg ? `1px solid ${primary}66` : "none"};
  }
  .headline {
    margin: 0; font-size: ${hasBgImg ? "34px" : "38px"}; line-height: 1.14; font-weight: 900; letter-spacing: -0.03em;
    text-shadow: ${hasBgImg ? "0 3px 18px rgba(0,0,0,0.65)" : "none"};
  }
  .highlight {
    background: ${cardBg}; border: 1.5px solid ${cardBorder};
    border-left: 5px solid ${primary}; border-radius: 16px;
    padding: 18px 20px; font-size: 20px; line-height: 1.42; font-weight: 600;
    color: ${isDark ? "#E5E7EB" : "#2D333B"};
  }
  .karaoke {
    background: rgba(15, 18, 26, 0.88);
    color: #FFFFFF;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 16px;
    padding: 16px 18px;
    font-size: 17px;
    line-height: 1.38;
    font-weight: 700;
    box-shadow: 0 10px 28px rgba(0,0,0,0.22);
  }
  .karaoke .accent { color: #FFB38A; }
  .bottom { display: flex; flex-direction: column; gap: 12px; }
  .meta-row {
    display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; color: ${muted};
  }
  .bar-bg { width: 100%; height: 6px; border-radius: 99px; background: ${isDark ? "rgba(255,255,255,0.12)" : "#E5DFD3"}; overflow: hidden; }
  .bar-fill { width: ${pct}%; height: 100%; background: ${primary}; border-radius: 99px; }
</style>
</head>
<body>
  <div class="frame">
    <div class="top">
      <div class="brand">
        ${logoHtml}
        <span class="brand-txt">${escHtml(project.name)}</span>
      </div>
      <div class="draft-pill">DRAFT v${reel.version || 1} · ${scene.index + 1}/${totalScenes}</div>
    </div>

    <div class="body">
      <div class="kicker">${escHtml(scene.kicker)}</div>
      <h1 class="headline">${escHtml(scene.headline)}</h1>
      ${scene.highlight ? `<div class="highlight">${escHtml(scene.highlight)}</div>` : ""}
    </div>

    <div class="bottom">
      <div class="karaoke">
        <span class="accent">▸</span> ${escHtml(scene.spoken)}
      </div>
      <div class="meta-row">
        <span>${escHtml(reel.tag || "Reel")} · ${escHtml(reel.audience || "General")}</span>
        <span>Draft · 540×960</span>
      </div>
      <div class="bar-bg"><div class="bar-fill"></div></div>
    </div>
  </div>
</body>
</html>`;
}

async function probeDurationSec(filePath) {
  const { stdout } = await run(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8" }
  );
  const val = parseFloat(stdout);
  return Number.isFinite(val) && val > 0.2 ? val : 3.5;
}

export async function renderReelDraft(projectId, reelId, { rootDir = PROJECTS_DIR, withAudio = true, config: cfg = loadStudioConfig() } = {}) {
  const project = loadProject(projectId, rootDir);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const reel = listReels(projectId, rootDir).find((r) => r.id === reelId);
  if (!reel) throw new Error(`Reel not found: ${reelId}`);

  const chromium = playwrightChromium();
  const chrome = findChrome(chromium);
  const logo = dataImage(resolveBrandLogoFile(projectId, rootDir));
  const rendersDir = ensureDir(path.join(project.dataDir, "renders"));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `lestra-studio-draft-${reelId}-`));
  const chromeProf = path.join(tmpDir, "chrome-profile");

  let browser;
  try {
    let page;
    if (chromium) {
      browser = await chromium.launch({ headless: true, executablePath: chrome, chromiumSandbox: true });
      page = await browser.newPage({ viewport: { width: 540, height: 960 } });
    }
    const scenes = splitScriptIntoScenes(reel);
    const segmentFiles = [];
    let totalDuration = 0;

    for (const scene of scenes) {
      const htmlPath = path.join(tmpDir, `scene-${scene.index}.html`);
      const pngPath = path.join(tmpDir, `scene-${scene.index}.png`);
      const bgDataUri = dataImage(resolveConfinedFile(rendersDir, scene.backgroundImage));
      fs.writeFileSync(htmlPath, buildSceneHtml({ project, reel, scene, totalScenes: scenes.length, logo, bgDataUri }), "utf8");

      if (page) {
        await page.goto(pathToFileURL(htmlPath).href);
        await page.screenshot({ path: pngPath });
      } else {
        await run(chrome, [
          "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
          "--disable-background-networking", "--disable-extensions", `--user-data-dir=${chromeProf}`,
          "--hide-scrollbars", "--window-size=540,960", `--screenshot=${pngPath}`, pathToFileURL(htmlPath).href,
        ], { timeout: 30000 });
        if (!fs.existsSync(pngPath)) throw new Error("Chromium did not produce the draft screenshot");
      }

      let dur = Math.max(2.6, Math.min(7.5, scene.spoken.split(/\s+/).length / 2.6));
      let audioPath = null;
      if (withAudio && fs.existsSync("/usr/bin/say")) {
        const aiffPath = path.join(tmpDir, `scene-${scene.index}.aiff`);
        const voice = project.brand?.voice?.draftTts || cfg.ttsVoice;
        const rate = String(cfg.ttsRateWpm || 190);
        try {
          await run("/usr/bin/say", [...(voice ? ["-v", voice] : []), "-r", rate, "-o", aiffPath, "--", scene.spoken], { timeout: 90000 });
          dur = await probeDurationSec(aiffPath) + 0.35;
          audioPath = aiffPath;
        } catch {
          audioPath = null;
        }
      }

      const segMp4 = path.join(tmpDir, `seg-${scene.index}.mp4`);
      const ffArgs = ["-nostdin", "-v", "error", "-y", "-loop", "1", "-i", pngPath];
      if (audioPath) {
        ffArgs.push("-i", audioPath);
      } else {
        ffArgs.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
      }
      ffArgs.push(
        "-t",
        dur.toFixed(2),
        "-c:v",
        "libx264",
        "-tune",
        "stillimage",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "24",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-ar",
        "44100",
        "-ac",
        "2",
        "-shortest",
        segMp4
      );
      await run("ffmpeg", ffArgs, { timeout: 90000 });
      segmentFiles.push(segMp4);
      totalDuration += dur;

    }

    const concatList = path.join(tmpDir, "concat.txt");
    fs.writeFileSync(concatList, segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n") + "\n", "utf8");

    const videoName = `${reel.id}-v${reel.version || 1}-draft.mp4`;
    const thumbName = `${reel.id}-v${reel.version || 1}-thumb.png`;
    const outMp4 = path.join(rendersDir, videoName);
    const staged = path.join(tmpDir, videoName);
    await run(
      "ffmpeg",
      ["-nostdin", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", concatList, "-c", "copy", "-movflags", "+faststart", staged],
      { timeout: 90000 }
    );

    copyRenderVideo(staged, rendersDir, videoName);
    copyRenderVideo(path.join(tmpDir, "scene-0.png"), rendersDir, thumbName);
    const updated = upsertReel(
      projectId,
      {
        id: reel.id,
        draftVideo: videoName,
        thumbnail: thumbName,
        durationSec: Math.round(totalDuration),
      },
      rootDir
    );
    return {
      ok: true,
      reel: updated,
      videoPath: outMp4,
      durationSec: Number(totalDuration.toFixed(1)),
      scenesCount: scenes.length,
    };
  } finally {
    try { await browser?.close(); }
    finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  }
}

// CLI execution
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [projectId, reelId] = process.argv.slice(2);
  if (!projectId || !reelId) {
    console.error("Usage: node packages/video-engine/render-draft.mjs <projectId> <reelId|--all>");
    process.exit(1);
  }
  const targets = reelId === "--all" ? listReels(projectId).map((r) => r.id) : [reelId];
  for (const id of targets) {
    const res = await renderReelDraft(projectId, id);
    console.log(`Rendered ${projectId}/${id}: ${res.videoPath} (${res.durationSec}s, ${res.scenesCount} scenes)`);
  }
}
