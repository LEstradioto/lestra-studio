# CLI & Configuration Reference

Run CLI commands from a Studio checkout using `node bin/studio.mjs <command>`, via `npm run studio -- <command>`, or globally as `lestra-studio <command>` when installed.

## Project management

| Command | Effect |
| --- | --- |
| `node bin/studio.mjs list` | List registered projects with bundle, reel, and open annotation counts. |
| `node bin/studio.mjs init-project --id <slug> --name "<name>" --repo <product-root> [--tagline "<text>"] [--color "<hex>"]` | Register a product repository and print its Guide URL. Create `.studio/` in the product root first to store review data inside the repo. |
| `node bin/studio.mjs style-guides --project <id> [--add <relative-path>] [--remove <relative-path>] [--json]` | List, add, or remove repository-relative Markdown guides shown in the Guide tab. |
| `node bin/studio.mjs link --project <id> [--mode hq\|design\|reels\|texts\|guide] [--review <bundleId>] [--item <itemId>] [--reel <reelId>] [--text <textId>] [--filter <name>] [--drawer] [--json]` | Generate exact local and public deep-links to any Studio artifact. |

## Design bundles, Visual Regression, and E2E journeys

| Command | Effect |
| --- | --- |
| `node bin/studio.mjs import-bundle --project <id> --dir <bundle-dir> [--kind design\|regression\|arena] [--id <bundleId>] [--note "<what changed>"] [--thread <id>] [--callback <url>]` | Import a portable review bundle (`review-bundle.json`, `antes/`, `depois/`, variants, or HTML previews) and print its deep-link. |
| `node bin/studio.mjs vrt test --project <id> --config <visual.config.json> [--base-url <url>] [--id <bundleId>] [--baselines <dir>] [--cross-browser] [--docker \| --local] [--docker-image <image>] [--docker-platform <platform>] [--ws-endpoint <ws://...>] [--expose-network <rules\|none>] [--host-alias <host>] [--concurrency <n>] [--scenario <id>] [--playwright-path <path>] [--note "<what changed>"] [--json]` | Capture deterministic Playwright screenshots (locally, inside Linux Docker, or against a remote Playwright server), run bidirectional `band-align` + ARIA/DOM checks, and import a regression bundle. |
| `node bin/studio.mjs vrt import-baselines --from <dir> --config <file> --baselines <dir> [--dry-run] [--overwrite] [--json]` | Match existing PNGs and copy their ARIA and DOM JSON companions. |
| `node bin/studio.mjs vrt promote --project <id> --bundle <bundleId> --baselines <dir> [--dry-run] [--json]` | Atomically promote hash-bound, reviewer-approved baselines and return a `rollbackId`. Cross-browser runs are ineligible. |
| `node bin/studio.mjs vrt revert [--project <id>] --baselines <dir> --rollback <rollbackId> [--dry-run] [--json]` | Restore a previous baseline promotion snapshot after checking for intervening edits. |
| `node bin/studio.mjs e2e import --project <id> --trace <trace.zip\|dir> [--baseline <prev.zip\|dir>] [--baselines <dir>] [--id <bundleId>] [--note "<what changed>"] [--json]` | Import a Playwright trace or step directory, locate the first divergent step, and print a direct review link. |

## Videos and Reels

| Command | Effect |
| --- | --- |
| `node bin/studio.mjs push-reel --project <id> --file <reel.json> [--render] [--note "<what changed>"] [--thread <id>] [--callback <url>]` | Create or update a video reel from a JSON spec and print its deep-link. Reusing the ID advances unread rounds when content changes. |
| `node bin/studio.mjs render-draft --project <id> [--reel <reelId> \| --all]` | Render a local draft when optional local Chrome and `ffmpeg` tools are available. |
| `node bin/studio.mjs video-diff --project <id> --reel <reelId> [--before <mp4>] [--after <mp4>] [--fps <n>] [--json]` | Compute frame-level SSIM peaks and a 6-frame comparison strip between two drafts (requires `ffmpeg` and `ffprobe`). |

## Regression review

- **Changed / New / Errors / Unchanged** separate differences, first captures, failed or missing captures and clean matches. A new ID starts at round 1. Updated requires a changed prior hash.
- Set `waitUntil` to `load` (default), `domcontentloaded` or `networkidle` globally or per scenario. Async stylesheet preloads get up to 4 seconds. Fonts settle before scrolling and again after `waitMs`. Each font wait uses `fontWaitMs` (default 4000, maximum 30000). Set `reducedMotion` to `reduce` (default) or `no-preference` globally or per scenario when CSS `@media (prefers-reduced-motion: reduce)` alters page layout (stabilization CSS still freezes animations). Blocked requests in `blockUrls` are neutralized cleanly without logging false `console.error` failures.
- `antiAliasTolerance` defaults to 0.12 on intermediate edge shades. Set it to 0 to use only `colorThreshold`. SSIM measures local structure and pHash compares low frequencies. Smart Pass requires nonzero pixel change, equal dimensions, stable capture, zero runtime/DOM/ARIA blocking findings, edge-only anti-aliasing deltas (no strong non-edge or localized high-contrast clusters), and SSIM >= 0.992 with pHash >= 0.96 and <= 3.5% raw difference. PNG decoding and diffing support captures up to 64 million pixels (for example 1920x33333).
- `vrt test --json` returns a `diagnostics` block (`captureErrors`, `unstableIds`, `runtimeErrorIds`, `suspectedNoiseIds`, `smartPassIds`, `newBaselinesCount`, `verifiedGroupsCount`, `calibrationHints`) so coding agents can fix capture noise (`expectStatus`, `allowBlank`, `blockUrls`, `hideSelectors`, `fontWaitMs`) before sending the review link to a human. Never raise `colorThreshold` (> 0.12) or `antiAliasTolerance` (> 0.15) to mask a real visual bug.
- Run `vrt import-baselines` with `--dry-run --json` first. Exact `<entry.id>.png` wins over `Route_-pricing_chromium_desktop.png` for `/pricing`, followed by normalized names. Paths resolve from the working directory. Existing matches count as skipped unless you pass `--overwrite`. Symlink sources are ignored.

### Capture environments: Local vs. Docker Linux vs. Remote

Lestra Studio stays native on the host while `visual-engine` can launch browsers in three modes. Always keep baselines and candidates in the same rendering environment (OS, font engine, and browser build):

- **Local (default):** launches native host Playwright with zero Docker overhead. Best for solo local baselines. Pass `--local` to override a config that enables Docker.
- **Docker Linux (`--docker` or `"docker": true` / `"runner": "docker"` in `visual.config.json`):** spawns an ephemeral Linux container running `playwright run-server` on a random loopback port and unguessable path token, connects via `browserType.connect(wsEndpoint, { exposeNetwork: "<loopback>" })`, and removes the container automatically when captures finish or fail. Because loopback is tunneled by Playwright, local servers like `http://127.0.0.1:3000` work directly without `Host` header mismatches (use `--host-alias host.docker.internal` + `--expose-network none` only if you want direct container networking instead). Default image matches the installed Playwright version (`mcr.microsoft.com/playwright:v<version>-noble`); override with `--docker-image` or `docker.image`, and match the host Playwright version (or point `--playwright-path` / `LESTRA_PLAYWRIGHT_PATH` to a matching version).
- **Remote WebSocket (`--ws-endpoint <ws://...>` or `"wsEndpoint"` in `visual.config.json`):** connects directly to an existing `playwright run-server` (for example a persistent container or CI service).
- **Concurrency (`--concurrency <1..16>` or `"concurrency"` in `visual.config.json`):** bounds parallel browser contexts per browser (default `1` preserves sequential capture; `4` speeds up large multi-route suites while keeping deterministic bundle ordering).

Example `visual.config.json` snippet for Docker Linux:

```json
{
  "baseUrl": "http://127.0.0.1:3000",
  "docker": {
    "enabled": true,
    "image": "mcr.microsoft.com/playwright:v1.62.1-noble"
  },
  "concurrency": 4,
  "reducedMotion": "no-preference",
  "scenarios": [{ "id": "home", "path": "/" }]
}
```

### Agent recommendations and batch decisions

Both `vrt test` and `import-bundle` accept `--assessment "<summary>"` and `--assessment-file <json>`. The file contains the `agentAssessment` object directly. Agent recommendations replace matching IDs and retain other engine suggestions. Inline text overrides the summary.

```json
{
  "summary": "Check the revised pricing copy.",
  "recommendations": [
    { "id": "new_baselines", "kind": "new_baselines", "label": "Pricing", "verdict": "review", "rationale": "New checkout text", "itemIds": ["pricing_chromium_desktop"] }
  ]
}
```

Verdicts are `approve`, `review` or `caution`. The reviewer decides. Batch approval and Undo require every current pair hash. One stale item rejects the whole batch. `feedback --json` includes `batchDecisions` globally and per bundle with the last 50 actions per bundle. Each lists up to 50 IDs, the full count and a truncation flag. `alignedWithAgent` compares approval with the supplied verdict and is null for Undo or absent advice.

## Reading feedback, resolving, and settling

| Command | Effect |
| --- | --- |
| `node bin/studio.mjs feedback --project <id> [--all] [--ready] [--json]` | Read `feedbackRevision`, design decisions, eligible baseline promotions, reel statuses, text decisions, open annotations (including `frameImagePath`), and open recordings (`preferredAgentPath`, `keyframes`, `preferredMediaPath`). Pass `--ready` to return only work committed through a Global Feedback Ready turn (ideal for durable delta watchers). |
| `node bin/studio.mjs recordings <project> [--json]` | List active review recordings and their `agent-packet.json` paths. |
| `node bin/studio.mjs resolve --project <id> --annotation <annId> [--promote]` | Resolve an annotation. Pass `--promote` to append the rule to the project's taste rules. |
| `node bin/studio.mjs set-lifecycle --project <id> (--review <bundleId> \| --text <textId>) --state <open\|submitted\|resolved>` | Update a design bundle or text document lifecycle state. |
| `node bin/studio.mjs settle <project> [--dry-run] [--json]` | Archive resolved bundles, texts, final/discarded reels, and resolved recordings, and clean raw recording uploads only when compact video is ready or kept by policy. Items with open annotations are held back. |
| `node bin/studio.mjs history <project> [--json]` | Inspect archived/discarded items and recent project activity. |
| `node bin/studio.mjs archived-bundles --project <id> [--json]` | List archived design bundles. |
| `node bin/studio.mjs archive-bundle --project <id> --bundle <bundleId> [--reason "..."]` | Archive an active design bundle. |
| `node bin/studio.mjs unarchive-bundle --project <id> --bundle <bundleId>` | Restore an archived design bundle and print its review URL. |
| `node bin/studio.mjs cleanup (--project <id> \| --all) [--dry-run] [--keep-media] [--json]` | Archive completed bundles and resolved texts, optionally removing bundle media unless `--keep-media` is set. |
| `node bin/studio.mjs export-share --project <id>` | Write a portable JSON snapshot of reels, bundles, and open annotations to `exports/`. |

## Environment variables

| Variable | Purpose |
| --- | --- |
| `HOST`, `PORT` | Override server bind address and port (defaults: `127.0.0.1`, `4215`). |
| `STUDIO_DATA_DIR` | Override the root `projects/` directory where manifests and project data live. |
| `STUDIO_LOCAL_CONFIG_PATH` | Override path to `studio.config.local.json`. |
| `STUDIO_PUBLIC_URL`, `STUDIO_BASE_PATH` | Public base URL and optional path prefix when running behind a reverse proxy or tailnet. |
| `STUDIO_AGENT_CALLBACK_URL`, `STUDIO_AGENT_CALLBACK_TOKEN` | Server-side webhook destination and bearer token for Notify Agent. |
| `STUDIO_REFRAME_URL`, `STUDIO_REFRAME_COMMAND`, `STUDIO_REFRAME_TIMEOUT_MS` | Local HTTP endpoint or CLI command for 1-click Copy Reframe. |
| `STUDIO_STT_URL`, `STUDIO_FLUID_VOICE_URL` | Local OpenAI-compatible `/v1/audio/transcriptions` server for voice notes and recording transcripts. |
| `STUDIO_DEFAULT_PROJECT` | Project slug to open by default when no `?project=` query parameter is supplied. |
| `STUDIO_LEGACY_DECISIONS_FILE` | Optional legacy sidecar filename (e.g. `legacy-decisions.json`) for v1 mirror compatibility. |
| `LESTRA_PLAYWRIGHT_PATH` | Explicit path to `playwright` or `playwright-core` for `vrt test`. |
| `STUDIO_OSS_DENY_FILE` | Path to a local line-delimited deny-list checked by `npm run check:oss-boundary`. |

## `studio.config.local.json`

Create `studio.config.local.json` in the Studio root (git-ignored) to persist local preferences:

```json
{
  "host": "127.0.0.1",
  "port": 4215,
  "language": "en",
  "publicUrl": "",
  "basePath": "",
  "trustProxy": false,
  "localSttUrl": "",
  "localSttModel": "whisper-1",
  "reframeCommand": "",
  "reframeUrl": "",
  "agentCallbackUrl": "",
  "agentCallbackToken": "",
  "recordingDefaultScope": "stage",
  "recordingAgentVariant": "optimized",
  "recordingOptimizeVideo": true,
  "recordingAutoCleanRawOnSettle": true
}
```
