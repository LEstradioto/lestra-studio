---
name: lestra-studio
description: "Submit design, copy and reel reviews to Lestra Studio, apply reviewer decisions and recordings in the product repository, and settle completed work."
---

# Lestra Studio

## Send work for review

1. Work in the product repository. Consult `DESIGN.md` for visual decisions, `VOICE.md` for tone, and `STORYBOARD.md` for scripts when present. Keep review assets and decisions in the configured data directory. For a new repo-first project, create `.studio/` in the product root before registration and add `.studio/` to `.gitignore` unless the user wants review artifacts tracked in Git.
2. Run Studio CLI commands from the Studio checkout (or via the installed `lestra-studio` binary). For a new project, run `node bin/studio.mjs init-project --id <project> --name "<name>" --repo "<absolute-product-root>"`. Reuse existing registrations.
3. For design reviews, package `review-bundle.json`, before and after images, and any variants or HTML previews. Run `node bin/studio.mjs import-bundle --project <project> --dir <bundle-dir>`. For a reel, run `node bin/studio.mjs push-reel --project <project> --file <reel.json>`. When a draft is needed and the local renderer is available, run `node bin/studio.mjs render-draft --project <project> --reel <reel-id>`. Keep drafts cheap. Wait for the reviewer to mark the reel `ready_for_final` before using paid video or voice services.
4. Always send the exact artifact deep-link. Use the returned `urls.local` or configured `urls.public`. Journey links open the first divergent step when available. For another item, run `node bin/studio.mjs link --project <project> --mode design --review <bundle-id> --item <item-id> --json`. For reel and text links use the corresponding mode with `--reel <id>` or `--text <id>`.

## Review proposals and revisions

Use `node bin/studio.mjs import-bundle --project <project> --dir <bundle-dir> --kind arena` for blind review of multiple variants. Treat favorites and eliminations as triage. Wait for an explicit decision before applying a winner. Keep the same item, bundle, and reel IDs on revisions and include `--note "<what changed>"`. Check unread rounds and stale decisions before settlement.

Use `decisions.json` by default. To support an existing legacy mirror, set `STUDIO_LEGACY_DECISIONS_FILE` to its separate JSON filename consistently for the CLI and server.

## Review visual regressions

Run captures and comparisons in the product repository. With `packages/visual-engine` present, create a single `visual.config.json` (`{"baseUrl":"http://127.0.0.1:4173","browsers":["chromium"],"waitMs":300,"removeSelectors":[],"blockUrls":[],"scenarios":[{"id":"home","path":"/"}]}`; shared `removeSelectors`, `hideSelectors`, `blockUrls`, and `waitMs` live at the top level and inherit into every scenario), ensure Chromium is installed (`npx playwright install chromium`), and run `node bin/studio.mjs vrt test --project <project> --config <visual.config.json> [--base-url <url>] [--id <bundle-id>] [--baselines <dir>] [--cross-browser] [--note "<what changed>"] [--json]` (use `--base-url` + `--baselines` + `--id` to target local, staging, or prod from one config; Playwright is resolved dynamically from `LESTRA_PLAYWRIGHT_PATH`, the product repository, or Studio's development installation). For a portable regression bundle use `node bin/studio.mjs import-bundle --project <project> --dir <bundle-dir> --kind regression`. Reuse the bundle and item IDs on retries and add `--note "<what changed>"` for the reviewer.

For prior PNGs, run `node bin/studio.mjs vrt import-baselines --from <dir> --config <file> --baselines <dir> --dry-run --json`. Check matches, then remove `--dry-run`. Review Changed / New / Errors / Unchanged separately. New IDs have no previous hash and stay out of Updated. For suspected font shifts, check async preload timing and `fontWaitMs` (4000 by default). Compare SSIM, pHash and Smart Pass against DOM and ARIA findings. Set `antiAliasTolerance` to 0 to investigate edge noise hidden by the 0.12 default.

Pre-calibrate the suite before sending a link to the human reviewer. Read `diagnostics` in `vrt test --json` (`captureErrors`, `unstableIds`, `runtimeErrorIds`, `suspectedNoiseIds`, `smartPassIds`, `calibrationHints`). Fix root causes in `visual.config.json` first: add `expectStatus` for intentional non-2xx routes, `allowBlank: true` for intentional embed-only pages, `blockUrls`/`hideSelectors` for noisy widgets or third-party scripts, and `fontWaitMs`/`waitMs` for async fonts. Never loosen `colorThreshold` (keep 0.08 to 0.12) or `antiAliasTolerance` (keep 0.10 to 0.15) to hide a genuine visual regression.

Attach an `agentAssessment` with `--assessment "<summary>"` or `--assessment-file <json>` on `vrt test` or `import-bundle`. Give each recommendation an ID, kind, label, verdict (`approve`, `review` or `caution`), rationale and optional item IDs. Read `batchDecisions` and `alignedWithAgent` in `feedback --json` to identify reviewer overrides.

Approval and rejection bind to the exact comparison hash. A changed baseline, candidate, preview, variant, capture state, or ARIA finding reopens the item. Inspect `staleDecision` for context and request a new decision. Fix missing or broken captures before approval. An unchanged item needs no review and grants no approval.

Before settling, read `node bin/studio.mjs feedback --project <project> --json`. Consider only `bundles[].eligibleBaselinePromotions` for updates in the product repository, or use `node bin/studio.mjs vrt promote --project <project> --bundle <bundle-id> --baselines <dir> [--dry-run] [--json]` (and `node bin/studio.mjs vrt revert --baselines <dir> --rollback <rollback-id> [--dry-run] [--json]` if a promotion must be undone). Match the run and item IDs, confirm `decisionValid` and `decisionHash === pairHash`, and verify the product files still match both reviewed images. Never promote cross-browser comparisons or infer permission from a group, a low diff, or a legacy decision without a hash.

## Review journeys and video changes

Run `node bin/studio.mjs e2e import --project <project> --trace <trace.zip|dir> [--baseline <prev.zip|dir>] [--baselines <dir>] [--id <bundle-id>] [--note "<what changed>"] --json`. Supply a Playwright trace with screenshots, its extracted folder, or a directory containing `steps.json` and local images. Use stable step IDs and relative image paths. Remove sensitive content before import. A prior trace takes precedence over a directory of `<stepId>.png`, `<stepId>.aria.json`, and `<stepId>.dom.json` files. Share the returned link and inspect `firstDivergentItemId` first.

With `ffmpeg` and `ffprobe` installed, run `node bin/studio.mjs video-diff --project <project> --reel <reel-id> [--before <mp4>] [--after <mp4>] [--fps <n>] --json`. Studio defaults to the archived previous round and current draft at four samples per second. Use `--before` to copy in an earlier reference. Review the peaks and nearby frames via the returned reel link.

## Apply feedback and settle

1. **Mandatory feedback pull before acting or finalizing.** Always run `node bin/studio.mjs feedback --project <project> --json` before reporting completion, shipping a final asset, or settling a review. Check `feedbackRevision` and inspect every `openAnnotations` entry (never skip notes left on videos, designs, or texts).
2. Match design decisions, selected variants, `texts[].decision` (`approved`/`needs_changes`/`rejected`), `reels[].status`, comments, and open annotations to their targets. Whenever an annotation includes `frameImagePath`, open that PNG image directly to see what the reviewer drew on the paused video frame.
3. For Review Recordings (including global cross-project sessions routed via `routedFromProject`), open `agent-packet.json` at `recordings[].preferredAgentPath` first. Read moments against `byProject`, `videoTimeline`, asset, speech, and annotated frame. Use the CLI's absolute `keyframes` and `summaryPath` for detail. When motion matters, use `preferredMediaPath` (compact agent video by default; falls back to raw or telemetry-only when unavailable).
4. For text submissions (issues, PRs, specs, copy), pass `"kind":"issue"` or `"style":"github"` (`editorial`/`github`/`email`/`spec`) when posting to `/api/projects/:id/texts`.
5. Make the requested edits in the product repository and verify the affected artifact. Promote recurring approved preferences to `DESIGN.md` or `VOICE.md`.
6. Resolve each addressed note with `node bin/studio.mjs resolve --project <project> --annotation <id>`. When the whole bundle is ready, run `node bin/studio.mjs set-lifecycle --project <project> --review <bundle-id> --state resolved`. For a text, replace `--review <bundle-id>` with `--text <text-id>`. For each addressed recording, send JSON `{"status":"resolved"}` to `PATCH /api/projects/:id/recordings/:recId` (for multi-project recordings, resolve on each project you handled; Studio keeps the recording open for remaining projects until all resolve).
7. Run `node bin/studio.mjs settle <project> --json` after resolution. Read the archive counts, `remainingOpen`, and any errors. Settlement holds back any target with open annotations and preserves `raw.*` if video compaction has not finished.
