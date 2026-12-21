# Lestra Studio

Local-first review canvas for interface diffs, short videos, and copy, built for reviewers and coding agents.

Compare before/after screenshots, run blind A/B arenas, pause a video to annotate any frame, click a sentence for 1-click Reframe, or record a continuous narrated walkthrough across projects. Your coding agent pulls structured decisions and `agent-packet.json` through the CLI, applies edits in the product repository, and settles completed work back to Inbox Zero.

[![Watch the Lestra Studio walkthrough video](assets/lestra-studio-demo-poster.png)](https://github.com/LEstradioto/lestra-studio/releases/tag/v0.1.0)

*[Watch the 1080p walkthrough and 35-second X preview on the v0.1.0 Release](https://github.com/LEstradioto/lestra-studio/releases/tag/v0.1.0)*

## Try in 10 seconds

Requires Node.js 20 or later.

```sh
npm run demo
```

Open the printed link to explore Acme Demo: a two-variant navigation redesign, an interactive sandboxed HTML preview, a playable draft video, Markdown copy with inline Reframe, and repository guides. The demo runs on an isolated temporary copy on port `4216`, leaving your checkout untouched. Press `Ctrl+C` to discard the session, or run `npm run demo -- --check` for a non-interactive smoke test.

## Install & connect your coding agent (1 prompt)

Open your **product repository** in Claude Code, Codex, T3 Code, Cursor, or Antigravity. Replace `<studio-source>` with this repository's Git clone URL or local checkout path, then paste:

```text
Connect my current product repository to Lestra Studio. Record its absolute root
before changing directories. Use <studio-source> as the Studio source. Reuse the
local checkout if supplied, or git clone the URL into a sibling directory.
From the Studio checkout, check for Node.js 20+ and run npm install.

For a new registration, create .studio/ in my product root first (and add .studio/
to my product repository's .gitignore unless I want review artifacts tracked in Git).
Pick a project slug and run node bin/studio.mjs init-project --id "<slug>"
--name "<product name>" --repo "<absolute product root>" as one command from Studio.
If my repository is already registered, reuse its ID and existing data location.

Install the directory containing skills/lestra-studio/SKILL.md into this agent's
supported project skills directory (link it if supported, otherwise copy it).
If the harness loads project instructions instead, reference the skill there.
Verify that you can read the installed instructions from my product workspace.

Start the persistent local server with npm start from Studio, or reuse the server
for this checkout if it is running. Verify /api/health and that /api/state lists
my project. Run npm run demo -- --check as a separate disposable smoke test.
Return my project's Guide URL from node bin/studio.mjs link --project "<slug>"
--mode guide --json, the installed skill location, and the smoke-test result.
```

## Four modes, zero bloat

| Workspace | What it does |
| --- | --- |
| **Portfolio HQ (`⌥0`)** | One inbox across every registered project showing pending designs, videos, copy, open notes, and direct links to the next review. |
| **Design (`Eyeball Inspector`)** | 120 fps pan/zoom, Curtain (`S`), Flip (`Space`), Difference/Map/Blend overlays (`O`), bidirectional `band-align` for long pages, spatial pins, Blind Arena (`--kind arena`), and sandboxed interactive HTML previews (`X`). |
| **Videos** | Adaptive 16:9 and 9:16 playback, auto-open timestamped notes on pause (`Space`), freehand/arrow/box drawing on any paused frame (saved as PNG + `frameImagePath`), `ready_for_final` production gate, and synced `Split / Flip / Difference` video diff with SSIM heat-bar. |
| **Copy** | Formatted Markdown view (`Editorial`, `GitHub`, `Email`, `Spec` presets) or Raw view, sentence and paragraph anchored notes, 1-click Reframe with instant Undo, and Approve/Adjust/Reject decisions. |
| **Guide** | Read-only live view of your product repository's `DESIGN.md`, `VOICE.md`, `STORYBOARD.md`, and custom `style-guides`. |

Decisions, notes, and drafts auto-save and broadcast over SSE to every open tab and device (including iPad Safari). Press `?` for shortcuts, `⌘K` / `Ctrl+K` for the command palette, or open **History** to inspect archived items and restore any decision in one click. Switch the UI language between **English** and **Portuguese (`PT-BR`)** from the System menu.

**Spatial Canvas (Beta, opt-in).** Turn on **Spatial Canvas (Beta)** in the System menu to reveal a `Stage | Canvas` switch in the header (or open a link with `?view=canvas`). Canvas lays out the same project on one board: design, video and copy cards with their real decisions, notes as stickies (`N`), text labels (`T`), pen, arrow and box ink (`D`, `A`, `R`), and drawing on a paused video frame. Card positions and board ink are saved per project in `.canvas-layout.json`; everything else stays in the normal review data, so Stage and Canvas always show the same review.

## Key workflows

### Continuous Review Recordings (`⇧R`)

Press `⇧R` from anywhere in Studio (Portfolio HQ, Design, Videos, Copy, or Guide) to start a continuous review recording. Talk naturally, click elements, draw with the Telestrator (`T`), or drop chapter markers (`M`) while switching tabs and projects freely. Studio packages every action, keyframe, bounding box, video timestamp, and timed speech segment into `agent-packet.json`, routed automatically to every project touched during the session (`byProject` + `routedFromProject`).

### Visual Regression & E2E Journey Diff

Add a minimal `visual.config.json` in your product repository and install Chromium once (`npx playwright install chromium`):

```json
{
  "baseUrl": "http://127.0.0.1:4173",
  "browsers": ["chromium"],
  "scenarios": [
    { "id": "home", "path": "/" },
    { "id": "pricing", "path": "/pricing" }
  ]
}
```

Run deterministic captures, inspect hot-pink pixel diffs alongside ARIA/DOM checks and verified chrome groups, and atomically promote or revert hash-bound approvals:

```sh
node bin/studio.mjs vrt test --project acme-demo --config ../product/visual.config.json --baselines baselines --id site-review --json
node bin/studio.mjs vrt promote --project acme-demo --bundle site-review --baselines baselines --dry-run --json
node bin/studio.mjs vrt revert --project acme-demo --baselines baselines --rollback <rollback-id> --dry-run --json
```

#### Studio vs. Capture Environment (Local vs. Docker Linux)

Lestra Studio itself runs natively on your machine (UI, diffing, `band-align`, SSIM/pHash, Smart Pass, `promote`, `revert`) and is capture-agnostic: it reviews whatever PNGs and sidecars you import.

**Golden rule:** baseline and candidate screenshots must come from the same rendering environment (OS, font engine, and browser build). Comparing a macOS CoreText capture against a Linux FreeType baseline creates font-rendering noise across every page.

| Capture mode | How to run | Best for |
| --- | --- | --- |
| **Local (default)** | `node bin/studio.mjs vrt test --project <id> --config <file> --json` | Zero-Docker solo work and local prototyping against local baselines. |
| **Docker Linux** | `node bin/studio.mjs vrt test --project <id> --config <file> --docker --concurrency 4 --json` | Cross-machine teams, CI parity, and Linux baselines. Studio stays native while Chromium runs inside a Linux Docker container (`mcr.microsoft.com/playwright:v<version>-noble` by default) and tunnels host loopback URLs (`http://127.0.0.1:3000`) via Playwright `exposeNetwork: "<loopback>"`. |
| **Remote WebSocket** | `node bin/studio.mjs vrt test --project <id> --config <file> --ws-endpoint ws://127.0.0.1:3000/ --json` | Reusing an already-running Playwright server or CI service container across runs. |

Regression reviews group items into **Changed / New / Errors / Unchanged**. Routes without a baseline start in New. Only a change to a previously captured item marks it Updated. The engine waits for async styles and fonts, tolerates small edge differences by default (`antiAliasTolerance: 0.12`), and reports SSIM and pHash similarity. Smart Pass flags likely matches for human review.

To reuse earlier captures, preview `node bin/studio.mjs vrt import-baselines --from old --config visual.config.json --baselines baselines --dry-run --json`. Remove `--dry-run` to copy matches. Add `--assessment "Check the new navigation"` or `--assessment-file review.json` to `vrt test` or `import-bundle` to supply an `agentAssessment`. Read `batchDecisions` with `node bin/studio.mjs feedback --project acme-demo --json`.

Compare Playwright E2E traces step by step and jump straight to the first divergent step:

```sh
node bin/studio.mjs e2e import --project acme-demo --trace current.zip --baseline previous.zip --json
```

### Hash-bound Unread Rounds & Inbox Zero

Re-importing the same bundle, reel, or text ID with changed content opens an unread round (`r1 ↔ r2`), preserves prior context, and marks stale approvals for re-review instead of silently carrying them forward. Pass `--note "Adjusted header spacing"` to summarize each pass. Once feedback is applied and verified, resolve open notes and run `settle` to archive completed work cleanly.

## Built-in vs. optional local plug-ins

Lestra Studio runs out of the box with **Node.js 20+ only**. No cloud account, database, or API key is required. Optional capabilities plug in through `studio.config.local.json` (git-ignored) or tools on `PATH`:

| Capability | Optional plug-in | Graceful fallback when omitted |
| --- | --- | --- |
| Local speech-to-text | `localSttUrl` (any OpenAI-compatible `/v1/audio/transcriptions` server such as MLX Whisper or whisper.cpp) | Recordings retain media, keyframes, and telemetry. With MediaRecorder and microphone capture, dictation needs a local transcription service. Studio tries Web Speech only when the recording APIs are unavailable. |
| 1-click Copy Reframe | `reframeCommand` (local CLI) or `reframeUrl` | Manual editing, anchored notes, and decisions continue normally. |
| Visual Regression & E2E | Playwright + Chromium (`LESTRA_PLAYWRIGHT_PATH`, product `node_modules`, or Studio devDependency) | Importing and reviewing screenshot/HTML bundles still works. |
| Video Diff & compact agent video | `ffmpeg` and `ffprobe` on `PATH` | Raw recordings, keyframes, telemetry, and video playback still work. |
| Push "Notify agent" webhook | `agentCallbackUrl` + `agentCallbackToken` | UI copies a ready-to-paste handoff summary to the clipboard. |
| Multi-device HTTPS review | `publicUrl` + optional `basePath` behind your reverse proxy or tailnet | Works locally on `http://127.0.0.1:4215`. |

## Quick CLI reference

| Command | Purpose |
| --- | --- |
| `node bin/studio.mjs init-project --id <slug> --name "<name>" --repo <path>` | Register a product repository and print its Guide URL. |
| `node bin/studio.mjs import-bundle --project <id> --dir <dir> [--kind design\|regression\|arena]` | Import a portable review bundle and return its deep-link. |
| `node bin/studio.mjs push-reel --project <id> --file <reel.json>` | Create or update a video reel and return its deep-link. |
| `node bin/studio.mjs link --project <id> --mode design --review <bundle> --item <item> --json` | Generate an exact local or public deep-link. |
| `node bin/studio.mjs feedback --project <id> --json` | Read decisions, `feedbackRevision`, open annotations (`frameImagePath`), and recordings (`agent-packet.json`). |
| `node bin/studio.mjs settle <project> --json` | Archive resolved work after open annotations are cleared. |

See [docs/CLI.md](docs/CLI.md) for every CLI command, environment variable, and `studio.config.local.json` option.

## Documentation

- [CLI & Configuration Reference](docs/CLI.md)
- [Architecture](ARCHITECTURE.md)
- [Security Policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Portable Agent Skill](skills/lestra-studio/SKILL.md)
- [Agent & Contributor Contracts](AGENTS.md)

## Roadmap

- **Live Dev App Preview & Same-Origin Telemetry Proxy:** interact with running local dev apps (Vite, Next, Rails, static HTML) inside Design across Desktop, Tablet, and Mobile viewports while recording (`⇧R`) with live route, DOM selector, console error, and network telemetry.
- **Safe Multi-Machine & Tailnet Dev Targets:** loopback-only by default, with explicit opt-in per-project policies for private tailnet or LAN targets enforcing post-DNS IP verification and isolated cookies.
- **More local plug-in templates:** drop-in adapters for additional local STT servers, Reframe providers, and CI trace pipelines.

## License

[MIT](LICENSE) © 2026 Lestra Studio Contributors.
