# Contributing to Lestra Studio

Thank you for contributing to Lestra Studio. Keep changes focused, verifiable on the real running app, and faithful to the four-mode simplicity guardrails.

## Prerequisites

- Node.js 20 or later (`node -v`)
- npm (bundled with Node.js)
- Optional for Playwright visual regression and E2E tests: `npx playwright install chromium`
- Optional for video diff and recording compaction tests: `ffmpeg` and `ffprobe` on `PATH`

## Local setup

```sh
git clone <repository-url>
cd lestra-studio
npm ci
npm run demo
```

To run the persistent server locally:

```sh
npm start
```

## Verification checks

Run every check before opening a pull request:

```sh
npm test
npm run demo -- --check
npm run check:oss-boundary
npm pack --dry-run
```

What each check proves:
- `npm test` runs the full Node test suite (core, server security, feedback integrity, visual engine, E2E engine, inspector contracts, and docs contracts).
- `npm run demo -- --check` boots an isolated disposable Acme Demo server, verifies routes and assets, and cleans up after itself.
- `npm run check:oss-boundary` scans shipping files for personal filesystem paths, private domains, leaked API tokens, static `video-engine` imports, and optional deny-list terms (`STUDIO_OSS_DENY_FILE`).
- `npm pack --dry-run` verifies the published npm tarball excludes tests, local data, and large media assets.

## Architecture and simplicity guardrails

Read [AGENTS.md](AGENTS.md) and [ARCHITECTURE.md](ARCHITECTURE.md) before making structural changes. Four hard limits govern the UI:

1. **Engine complexity stays in the CLI and agents.** Do not add heavy configuration forms to the Studio UI.
2. **Freeze top-level chrome at four modes** (Design, Videos, Copy, Guide) plus Portfolio HQ, preserving the keyboard grammar (`←`/`→`, `A`, `C`, `R`, `Space`, `⇧R`, `Q`, `I`, `⌘K`, `?`).
3. **Progressive disclosure only.** Reveal specialized controls (`r1 ↔ r2`, regression unchanged filter, verified chrome groups, multi-variant Arena, synced video diff) only when the active artifact supports them.
4. **Keep modules small and cohesive.** Split files before they grow into monoliths, keep business logic in `packages/core` free of npm runtime dependencies, and avoid circular imports.

## Pull request guidelines

- Keep diffs scoped to one behavior or refactor.
- Add or update automated tests that assert observable behavior.
- Never commit personal paths, private repositories, local `projects/` data, or `studio.config.local.json`.
- Update `docs/CLI.md`, `README.md`, or `skills/lestra-studio/SKILL.md` whenever CLI flags or contracts change (`tests/docs-contract.test.mjs` enforces alignment).
