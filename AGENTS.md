# Contributing to Lestra Studio

## Six rules for an empty review inbox

1. Keep the product repository authoritative. Record visual decisions in `DESIGN.md`, tone in `VOICE.md`, and scripts in `STORYBOARD.md` when relevant. Keep working instructions in `AGENTS.md`, CLI details in `docs/CLI.md`, and usage in `README.md`.
2. Submit artifacts from the product repository to Studio. The reviewer decides and annotates there. Apply feedback in the product repository and validate the result.
3. Always send the exact review deep-link. Use the `urls` returned by `import-bundle`, `vrt test`, `e2e import`, or `push-reel`, or generate one with `node bin/studio.mjs link`. Include the project, mode, and target IDs.
4. Before finalizing or settling any review, always run `node bin/studio.mjs feedback --project <project> --json` and inspect `feedbackRevision`, `openAnnotations` (including `frameImagePath`), `recordings`, and `staleDecision`. After applying and validating feedback, resolve every addressed item and run `node bin/studio.mjs settle <project>`.
5. Promote recurring, reviewer-approved preferences to the product's `DESIGN.md` or `VOICE.md`.
6. Keep drafts fast and inexpensive. Start paid voice or video production only after the reviewer marks the reel `ready_for_final`.

## Simplicity guardrails (four hard limits)

1. Keep technical complexity in the engines and coding agent. Run Playwright, browsers, metrics, and scripts via the CLI or agent. Keep configuration forms out of Studio.
2. Freeze the chrome at four modes (Design, Videos, Copy, Guide) plus Portfolio HQ, and keep the keyboard grammar (`←`/`→`, `A`, `C`, `R`, `Space`, `⇧R`, `Q`, `I`). No fifth tab or new permanent header menus.
3. Reveal controls only when the current item or bundle requires them. Examples include `r1 ↔ r2`, the regression unchanged filter, verified chrome groups, multi-variant Arena, and synced video diff.
4. Keep IDE, issue tracker, moodboard, and ML dashboard features out of Studio. Run `npm run check:oss-boundary` and keep private names, paths, and company terms out of shipping files.

## Implementation contracts

- Keep secrets, personal data, and product source code out of Studio. Reference the product repository, default agent thread (`t3ThreadId`, set via `init-project --thread` or `set-thread`), and brand assets from `projects/<id>/project.json`, and configure local settings (`agentCallbackCommand`, `agentCallbackUrl`, STT, Reframe) via `studio.config.local.json` or `STUDIO_DATA_DIR`.
- Enforce same-origin and MIME validation centrally in `packages/server/http.mjs` (`guardApiRequest`) on every mutating `/api/*` route. Never forward `agentCallbackToken` to an untrusted origin, never execute `agentCallbackCommand` through a shell, and never expose callback settings to `/api/system/settings`. Serve bundle HTML previews with strict CSP and sandboxed iframes (without `allow-same-origin`), and serve brand logos via `/media/:projectId/brand-logo` with `Content-Security-Policy: default-src 'none'; sandbox`.
- Bind decisions to reviewed content hashes (`pairHash` for bundle items, `contentHash` for reels and texts). Changing content advances `round`, sets `unread: true`, and moves previous approvals to `staleDecision`.
- Preserve the portable design review bundle contract (`review-bundle.json`, `antes/`, `depois/`, `decisions.json`, and optional `STUDIO_LEGACY_DECISIONS_FILE` compatibility) and keyboard controls (`←`/`→`, `A`, `R`/`N`, `U`, `C`, `V`, `Z`).
- Every HTTP mutation returns updated `state` and broadcasts a full SSE `event: snapshot` on `/api/events` (gzipped when supported, with backpressure coalescing and monotonic `serverInstanceId`/`stateSeq` ordering). Keep the disk poller active while SSE clients are connected so edits from the CLI or disk reach the UI, and share one SSE connection per origin across tabs via Web Locks + `BroadcastChannel` (`packages/web/core/live-sync.mjs`) with suspended-leader failover.
- Use `cache: "no-store"` for state requests (with `?ifRevision=&ifUiVersion=` short-circuiting on unchanged refreshes). Reconnect SSE and provide fallback polling. Refresh on `visibilitychange`, `pageshow`, `focus`, and `online`, including on iPad Safari. Preserve the active video element and its `currentTime` during updates. Reload automatically when `uiVersion` changes.
- Auto-save typed and dictated notes and decisions as the reviewer edits. Debounce writes and flush on blur, navigation, and `pagehide` with `keepalive`. Support Undo with `⌘Z` / `Ctrl+Z`.
- Keep modules small, cohesive, and free of circular imports. Core modules in `packages/core` must remain zero-dependency Node.js ES modules.
- Support native EN / PT-BR UI switching persisted through `POST /api/system/settings { language: "en" | "pt-BR" }` (default `"en"`).
- Run `npm ci`, install Chromium with `npx playwright install chromium`, and provide `ffmpeg` and `ffprobe` for integration tests. Before committing, run `npm test`, `npm run demo -- --check`, `npm run check:oss-boundary`, and `npm pack --dry-run`. Keep private deny terms outside the checkout in `~/.config/pstack-safety/deny.txt` or `STUDIO_OSS_DENY_FILE`. Obtain explicit maintainer approval before a push, pull request, or visibility change.

## Recording feedback

Read `recordings` from `node bin/studio.mjs feedback --project <project> --json`. Open the `agent-packet.json` identified by each recording's `preferredAgentPath`. Its moments connect actions to assets, available speech, and annotated frames. The CLI returns absolute paths in `keyframes`, `summaryPath`, and, when available, `preferredMediaPath`. Prefer the optimized agent version by default. The packet also exists for telemetry-only reviews.

For global multi-project recordings (`routedFromProject`), acknowledge each touched project independently with `{"status":"resolved"}` to `PATCH /api/projects/:id/recordings/:recId`. Studio settles a recording only after every touched project resolves it, and retains `raw.*` whenever video compaction is still pending or failed.

## Visual regression engine (optional)

When `packages/visual-engine` is present, Studio dynamically loads it through the CLI without adding a hard Playwright dependency to Studio itself (Playwright or `playwright-core` is resolved at runtime from `LESTRA_PLAYWRIGHT_PATH`, the product repository, or Studio's development installation):

- Run deterministic captures and import a regression bundle: `node bin/studio.mjs vrt test --project <project> --config <visual.config.json> [--base-url <url>] [--id <bundleId>] [--baselines <dir>] [--docker | --local] [--docker-image <image>] [--ws-endpoint <ws://...>] [--concurrency <n>] [--cross-browser] [--note "<what changed>"] [--json]`. Keep baselines and candidates in the same rendering environment (Local native vs. deterministic Linux Docker).
- Promote only hash-bound, reviewer-approved baselines (never cross-browser runs): `node bin/studio.mjs vrt promote --project <project> --bundle <bundleId> --baselines <dir> [--dry-run] [--json]`.
- Roll back a baseline promotion snapshot: `node bin/studio.mjs vrt revert --baselines <dir> --rollback <rollbackId> [--dry-run] [--json]`.
- Migrate existing PNGs with `node bin/studio.mjs vrt import-baselines --from <dir> --config <file> --baselines <dir> --dry-run --json`. Check matches before removing `--dry-run`.
- Keep Changed / New / Errors / Unchanged separate. Only a changed prior hash triggers Updated. Capture waits for async stylesheet preloads and fonts. Check SSIM, pHash and Smart Pass alongside DOM and ARIA findings. Default `antiAliasTolerance` is 0.12.
- Supply `agentAssessment` through `--assessment` or `--assessment-file` on `vrt test` and `import-bundle`. Inspect `batchDecisions` in `feedback --json`. Recommendations never authorize promotion.

## Journey and reel comparisons

- Import a Playwright trace with screenshots or a journey directory with `node bin/studio.mjs e2e import --project <id> --trace <trace.zip|dir> [--baseline <prev.zip|dir>] [--baselines <dir>] [--id <bundleId>] [--note "<what changed>"] --json`. Prefer a prior trace when available. A baseline directory uses `<stepId>.png` and optional `.aria.json` and `.dom.json` sidecars. Share the returned link to the first divergent step, or the first step if none diverged.
- Compare a draft to its archived previous round with `node bin/studio.mjs video-diff --project <id> --reel <reelId> [--before <mp4>] [--after <mp4>] [--fps <n>] --json`. The optional comparison module uses local `ffmpeg` and `ffprobe`. An explicit before video becomes the reel's comparison reference.
