# Architecture

Lestra Studio is a zero-database, local-first Node.js application split into focused workspace packages. Core storage, domain state, and the HTTP server have zero third-party runtime dependencies. Optional engines (Playwright visual regression, E2E trace import, and ffmpeg video diff) load dynamically only when invoked. Every module in `packages/`, `bin/`, and `scripts/` stays below 1,000 lines with direct ES-module imports and zero circular dependencies.

## High-level flow

```mermaid
flowchart LR
  Agent["Coding Agent (CLI + SKILL.md)"] -->|"import-bundle / vrt / e2e / push-reel"| Core["packages/core (File Store + Locks)"]
  Core --> Server["packages/server (HTTP + SSE + Guards)"]
  Server -->|"SSE snapshot + REST API"| Web["packages/web + packages/inspector"]
  Web -->|"Decisions, Notes, Recordings"| Server
  Core -->|"feedback --json + agent-packet.json"| Agent
  Agent -->|"Apply edits + resolve + settle"| Core
```

## Workspace packages

| Package | Role | Key modules |
| --- | --- | --- |
| `packages/core` | File-backed state, advisory file locking, schemas, hash-bound decisions, feedback turns, canvas layout sidecars, settlement, and history (zero npm deps). | `config.mjs`, `files.mjs`, `storage.mjs`, `projects.mjs`, `catalog.mjs`, `bundles.mjs`, `bundles-schema.mjs`, `bundles-decisions.mjs`, `bundles-reader.mjs`, `bundles-sidecar.mjs`, `canvas-layout.mjs`, `feedback-turns.mjs`, `reels.mjs`, `texts.mjs`, `annotations.mjs`, `recordings.mjs`, `reframe.mjs`, `feedback.mjs`, `settle.mjs`, `history.mjs`, `portfolio.mjs`, `updater.mjs` |
| `packages/server` | Loopback HTTP server, centralized same-origin/MIME guard (`guardApiRequest`), gzipped JSON/SSE/static delivery, compact transport projection, Range streaming, delivery ZIP packaging, and disk poller. | `server.mjs`, `http.mjs`, `routes.mjs`, `state.mjs`, `state-transport.mjs`, `feedback-ready.mjs`, `reel-review.mjs`, `notify.mjs`, `stt.mjs`, `upload.mjs` |
| `packages/web` | Vanilla ES-module UI shell with four modes (Design, Videos, Copy, Guide), Portfolio HQ, opt-in Spatial Canvas lens (`Stage | Canvas`), shared multi-tab SSE (`core/live-sync.mjs`), unified undo (`core/undo.mjs`), shared stroke renderer (`ui/strokes.mjs`), centralized app keymap (`core/keymap.mjs`), and native EN/PT-BR localization (`core/i18n*.mjs`). | `app.mjs`, `shell.mjs`, `shell/{render,appearance,command-palette,keyboard,navigation,system-popover}.mjs`, `core/{context,runtime,live-sync,decisions,buckets,deep-link,keymap,seen,undo,i18n*}.mjs`, `modules/design/*`, `modules/reels/*`, `modules/canvas/*`, `modules/texts/{model,view}.mjs`, `modules/{guide,hq}/view.mjs`, `ui/*`, `styles/*` |
| `packages/inspector` | Standalone `<eyeball-inspector>` Web Component for 120 fps pan/zoom, Curtain/Flip/Difference/Map/Blend/Mosaic lenses, canvas export (`renderToCanvas`), spatial pins, and band alignment. | `eyeball-inspector.mjs`, `layout.mjs`, `interactions.mjs`, `camera.mjs`, `column-spread.mjs`, `shortcuts.mjs`, `labels.mjs`, `styles.mjs`, `overlay-styles.mjs` |
| `packages/band-align` | Pure bidirectional horizontal band-alignment algorithm that absorbs layout insertions and removals during visual diffs. | `index.mjs`, `band-align.mjs`, `row-signature.mjs` |
| `packages/visual-engine` | Optional Playwright deterministic capture runner (Local, Docker Linux, or Remote WebSocket), RGBA comparison, ARIA/DOM diff, verified chrome groups, diagnostics, and atomic baseline promotion/revert. | `index.mjs`, `config.mjs`, `capture.mjs`, `docker.mjs`, `compare.mjs`, `metrics.mjs`, `diagnostics.mjs`, `png.mjs`, `baselines.mjs`, `runner.mjs` |
| `packages/e2e-engine` | Optional Playwright trace and step-directory importer that pinpoints the first divergent journey step. | `index.mjs`, `trace-reader.mjs`, `runner.mjs` |
| `packages/video-engine` | Optional `ffmpeg`/`ffprobe` SSIM video comparison and local draft renderer. | `video-diff.mjs`, `render-draft.mjs` |

The web shell connects rendering, snapshot application and live sync in `core/runtime.mjs` before binding controls. Views share these three entry points without importing the shell. `tests/no-cycles.test.mjs` checks the static import graph on every test run.

## Data and trust boundaries

1. **Product repository is authoritative.** Source code, `DESIGN.md`, `VOICE.md`, and `STORYBOARD.md` stay in the product repository. Studio reads guides read-only inside `repoPath` and never stores secrets or product code inside the Studio repo.
2. **Project data location.** Each project manifest in `projects/<id>/project.json` points to a `dataDir` (recommended: `<product-repo>/.studio/`, git-ignored in the product repo). Writes use atomic temp-file renames and per-file advisory locks (`withProjectFileLock`).
3. **Real-time synchronization and transport.** Every HTTP mutation returns the updated `state` and broadcasts a full gzipped SSE `event: snapshot` over `/api/events` with backpressure coalescing and monotonic `serverInstanceId` + `stateSeq` ordering. Open tabs to the same origin share a single SSE socket through Web Locks and `BroadcastChannel` (`core/live-sync.mjs`) with heartbeat failover for suspended tabs. Conditional `GET /api/state?ifRevision=&ifUiVersion=` short-circuits unchanged refreshes, large bundles defer heavy band-slice geometry to `/api/projects/:id/bundles/:bundleId/items/:itemId/detail`, and a disk-fingerprinted background poller detects external CLI writes across tabs and devices (including iPad Safari).
4. **Decision integrity.** Bundle items bind decisions to `pairHash` (computed from baseline, candidate, preview, variants, capture state, and ARIA/DOM evidence). For reels and texts, the UI sends the displayed round, content hash and expected decision on both PATCH and Undo. The server checks them under the catalog write lock and returns HTTP 409 on conflict. Re-importing changed content advances `round`, flags `unread: true`, and moves previous approvals to `staleDecision`.
5. **Settlement and feedback safety.** `feedbackRevision` provides a monotonic high-water mark so agents never miss new reviewer notes. `settle` archives completed work while holding back any target with open annotations and preserving `raw.*` recordings whenever compact video generation is pending or failed.
