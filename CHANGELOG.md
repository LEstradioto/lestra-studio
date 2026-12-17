# Changelog

All notable changes to Lestra Studio are documented in this file.
Every entry is curated for public release and scanned by `npm run check:oss-boundary`.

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
