# Changelog

All notable changes to Lestra Studio are documented in this file.
Every entry is curated for public release and scanned by `npm run check:oss-boundary`.

## [0.4.1] - 2026-12-21

### Added
- **Local command callback transport (`agentCallbackCommand`):** Global Feedback Ready and Notify Agent can now deliver committed turns directly to a local CLI command (`shell: false`, JSON payload over stdin, `STUDIO_AGENT_CALLBACK_COMMAND` / `STUDIO_AGENT_CALLBACK_TIMEOUT_MS`, default 25 s timeout) with zero extra HTTP daemon required. On timeout, Studio escalates `SIGTERM` to `SIGKILL` across the command's process group with a bounded exit wait and honors a clean exit `0` during the grace window to prevent duplicate deliveries on retry.
- **Project default thread CLI (`init-project --thread` and `set-thread`):** bind, update, or clear a project's top-level `t3ThreadId` (and optional `http(s)` `t3ThreadUrl`) directly from the CLI, with lock-protected manifest writes and stale-URL cleanup when switching thread IDs.
- **Actionable delivery error display:** Global Feedback Ready now renders sanitized command or webhook delivery errors directly next to the Retry button inside each project card.

### Fixed
- **Unified target thread precedence:** Global Feedback Ready, Notify Agent, and Portfolio HQ now resolve recipients identically (`request` > `item` > `bundle`/`reel`/`text` > non-empty `portfolio.json` override > `project.json` `t3ThreadId`), trimming whitespace-only overrides consistently.
- **Retry consistency and concurrent manifest safety:** retrying a failed Feedback Ready turn now rebuilds `messageText` with the original turn's note, avoids returning a phantom aggregate `batchId` when retrying multiple prior batches together, and serializes concurrent `project.json` updates (`style-guides` and `set-thread`) behind a shared file lock.

## [0.4.0] - 2026-12-21

### Added
- **Quiet Video Studio:** review videos on a distraction-free stage with inline pen, arrow, and box drawing directly on any paused frame, threaded one-level frame notes, synced transcripts that follow playback, revision switching with preserved playhead, and one-click final delivery ZIP downloads.
- **Global Feedback Ready turn:** batch feedback across multiple projects and close one global turn from the header, with per-project thread routing, atomic turn history, partial-failure retry, and zero-noise CLI watching via `node bin/studio.mjs feedback --ready --json`.
- **Opt-in Spatial Canvas (Beta) lens:** enable **Spatial Canvas (Beta)** from the System menu or open `?view=canvas` to reveal a `Stage | Canvas` switch in the header. Canvas renders the same live Design, Video, and Copy items as Stage on a spatial board with sticky notes, text labels, freehand/arrow/box ink, and per-project layout persistence in `.canvas-layout.json` while keeping all review decisions and notes synchronized in real time.
- **On-demand band-alignment detail endpoint (`GET /api/projects/:id/bundles/:bundleId/items/:itemId/detail`):** keeps large visual-regression snapshots lean by deferring full band-slice geometry until alignment is active while preserving band counts, `ΔY`, and `detailHash` revision tracking in the compact state summary.

### Performance & Fixed
- **Eliminated intermittent multi-second lag on Approval and Pagination (Mac and iPad):**
  - Added built-in `node:zlib` gzip compression on `/api/state`, streaming SSE `/api/events`, and UI static assets, plus `?ifRevision=&ifUiVersion=` short-circuiting (`{ unchanged: true }`) and compact transport projection for large bundles (>16 items), shrinking large multi-project `/api/state` payloads by >25x on the wire.
  - Added stat-validated LRU caches (`FILE_HASH_CACHE`, `SPEC_CACHE`, `videoHashCache`) using nanosecond `ino`/`size`/`mtimeNs`/`ctimeNs` tokens and per-project disk-fingerprinted queue caching with manifest-race guards, eliminating idle polling CPU spikes and synchronous event-loop stalls.
  - Added multi-tab shared SSE (`packages/web/core/live-sync.mjs`) via Web Locks + `BroadcastChannel` with heartbeats, suspended-leader `{ steal: true }` failover (for iPad Safari and background tabs), `AbortController` lock cleanup, and backpressure-coalesced server SSE streams that destroy stalled TCP sockets on timeout, eliminating HTTP/1.1 6-socket per-origin deadlocks when opening many tabs.
  - Eliminated duplicate `GET /api/state` refetches after Design approvals, guarded out-of-order HTTP responses and `ui.pendingState` with monotonic `serverInstanceId` + `stateSeq`, protected active mouse/touch presses and drags from mid-interaction SSE DOM replacement, memoized `buildEvalSignal`, reused the Design filmstrip DOM with delegated click/hover listeners, and prioritized `+1` item preloading over previous-round archives.

## [0.3.1] - 2026-12-18

### Fixed
- **Node 20 event-loop compatibility in Docker capture startup:** kept the startup timeout timer and ephemeral loopback port probe referenced while awaited in `packages/visual-engine/src/docker.mjs` (still cleared deterministically on settle), fixing premature event-loop exit on Node.js 20.

## [0.3.0] - 2026-12-18

### Added
- **Deterministic Docker Linux capture (`--docker`):** keeps Lestra Studio native on the host while running Playwright inside an ephemeral Linux container (`mcr.microsoft.com/playwright:v<version>-noble` by default, overridable via `--docker-image` and `--docker-platform`, or `"docker"` / `"runner": "docker"` in `visual.config.json`). Binds `playwright run-server` to a random loopback port with a 128-bit random path token, tunnels local dev servers (`http://127.0.0.1:3000`) through Playwright `exposeNetwork: "<loopback>"`, enforces a strict allowlist on `docker.extraArgs`, redacts WebSocket tokens from error logs, and removes containers cleanly on exit or failure.
- **Remote WebSocket capture (`--ws-endpoint`) and `--local` override:** connect `vrt test` directly to an existing Playwright server (persistent container or CI service), or force native host capture with `--local`.
- **Bounded parallel capture (`--concurrency <1..16>`):** speeds up large visual regression suites with a per-browser worker pool while preserving deterministic bundle item order.
- **Configurable `reducedMotion` (`"reduce"` | `"no-preference"`):** set globally or per scenario in `visual.config.json` when `@media (prefers-reduced-motion: reduce)` changes page layout (stabilization CSS still freezes animations).
- **Capture-environment documentation:** added Local vs. Docker Linux vs. Remote guidance and the same-rendering-environment baseline rule across `README.md`, `docs/CLI.md`, `skills/lestra-studio/SKILL.md`, `AGENTS.md`, and `ARCHITECTURE.md`.

### Fixed
- **Clean `blockUrls` neutralization:** blocked scripts, stylesheets, images, and auxiliary requests now fulfill cleanly without polluting `consoleErrorsCount` with synthetic `net::ERR_FAILED` messages.
- **Ultra-tall PNG decode limit:** raised the safe PNG decode ceiling in `packages/visual-engine/src/png.mjs` from 32M to 64M pixels (matching `compare.mjs`) so tall full-page desktop captures decode reliably.
- **Custom multi-recommendation batch cards:** batch approval banners in Design now render any custom agent recommendation `kind` and prioritize the recommendation matching the currently viewed screen.

## [0.2.0] - 2026-12-17

### Added
- **Cross-project Updates Inbox and Updates Queue:** review agent-updated items one by one across projects directly from Portfolio HQ, with automatic grouping when a single regression bundle has many updates.
- **Sticky Auto-Panic with periodic pink diff flash:** Auto-Panic now flips before and after every 250 ms, flashes the pink diff overlay every 7 seconds for 700 ms (including in Column Spread mode), stays active across item navigation (`←`/`→`/`A`), pauses silently on single-image items, and resumes automatically on the next paired screen.
- **Client-side pink diff overlay with live tolerance:** Overlay now focuses on a single crisp pink diff view, generates live browser diffs when no precomputed mask exists (such as `r2 ↔ r3` comparisons and Design bundles), and provides persistent Opacity and Tolerance sliders.
- **Persistent viewer preferences and default Long-Page Columns:** Column Spread (`L`) starts enabled by default for tall pages, and viewer preferences (lens, columns, overlay opacity and tolerance, Auto-Panic speed and intent, and metrics bar) persist across items and reloads.
- **Toggleable engine metrics bar:** hidden by default behind a header toggle button; reveals raw and aligned diff %, changed pixels, SSIM, pHash, dimensions, band shifts, DOM/ARIA counts, HTTP status, capture attempts, and Smart Pass status.
- **Split visual regression queues (`Changed`, `New`, `Errors`, `Unchanged`):** keeps comparable diffs, first-time baseline captures, and failed captures in separate queues, with contextual one-click error route copying.
- **Hash-bound batch approvals with agent assessments and lossless Undo:** `POST /api/projects/:id/bundles/:bundleId/batch-decision` enforces per-item pair hashes and concurrent-edit checks (`409 CONCURRENT_CHANGE`), preserves prior decisions, `staleDecision`, Arena triage, and unread flags on `⌘Z`/`Ctrl+Z`, surfaces agent/engine recommendations via `--assessment` / `--assessment-file`, and reports `batchDecisions` with `alignedWithAgent` in `feedback --json`.
- **Perceptual visual-engine metrics and baseline migration:** zero-dependency windowed SSIM, 64-bit DCT pHash, conservative Smart Pass (blocking on DOM/ARIA/runtime errors, strong non-edge changes, and localized contrast clusters), `antiAliasTolerance: 0.12` default, `vrt import-baselines` for migrating existing PNG baseline directories, and a `diagnostics` calibration block in `vrt test --json`.

### Fixed
- **Async preload webfont drift:** `captureScenarioEntry` now waits for `<link rel="preload" as="style">` stylesheets to settle and awaits `document.fonts.ready` both before lazy scrolling and again after `waitMs`, eliminating false font-fallback diffs between rounds.
- **False unread badges on newly added items:** adding brand-new routes to an existing bundle now keeps them at round 1 (`unread: false`) instead of marking every new item as an update.
- **Mobile overlay slider fit:** Overlay controls now adapt cleanly inside the 390 px mobile tools menu in both English and PT-BR without horizontal clipping.
- **Command palette Auto-Panic and columns sync:** stopping Auto-Panic from `⌘K` now cancels sticky intent cleanly, and toggling Columns from `⌘K` persists viewer preferences.

## [0.1.2] - 2026-12-16

### Added
- **Streaming Review Recordings:** incremental chunk upload with crash recovery and chunked STT transcription, removing the 10-minute single-blob ceiling.
- **1-step voice adjust and instant note sync:** pressing `G` on pending/draft items marks them for changes and starts voice dictation in one step (`Alt+G` works inside note textareas), while `Enter` saves notes immediately and syncs the video timeline (`Shift+Enter` inserts a newline).
- **2x press-and-hold video playback:** hold on the video stage to scrub at 2x speed and release to return to normal playback.
- **Stage decision highlight:** subtle top indicator reflecting the active item's decision state (enabled by default, toggleable in System settings).

### Fixed
- **Seekable WebM playback:** remuxes recorded WebM streams cleanly so sidebar recording previews seek accurately across the full timeline.

## [0.1.1] - 2026-12-15

### Added
- **Fast tall-image navigation and cached thumbnails:** smooth instant switching across tall full-page screenshots and cached thumbnail generation on the server.
- **Lazy-image scrolling in VRT capture:** full-page Playwright captures scroll through the viewport before screenshotting so below-the-fold `loading="lazy"` images load deterministically.

### Fixed
- **Updater reliability:** improved channel checks and safe fast-forward update flow.

## [0.1.0] - 2026-12-15

### Added
- Initial open-source release of Lestra Studio: Design, Videos, Copy, Guide, and Portfolio HQ review workspace, `<eyeball-inspector>` with bidirectional `band-align`, Arena blind triage, optional Playwright `visual-engine` and `e2e-engine`, native EN / PT-BR UI, and zero-dependency Node.js core.
