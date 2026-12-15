# Security Policy

Lestra Studio is a local-first review server designed to run on your own workstation or private network. Because it serves local review assets and writes to project data directories, the server enforces strict boundaries by default.

## Security model

- **Loopback by default.** The server binds to `127.0.0.1:4215` unless you explicitly configure a different `HOST` or `PORT`.
- **Same-origin and MIME enforcement.** Every mutating `/api/*` request (`POST`, `PATCH`, `PUT`, `DELETE`) passes through `guardApiRequest` in `packages/server/http.mjs`. Requests with an `Origin` header must match loopback (`127.0.0.1`, `localhost`, `[::1]`), the configured `publicUrl` origin, or forwarded headers when `trustProxy: true` is explicitly set. JSON routes require `Content-Type: application/json`, and binary upload routes require `audio/*` or `video/*`.
- **Sandboxed HTML previews and bundle SVGs.** Bundle HTML previews are served with `Content-Security-Policy: default-src 'self' 'unsafe-inline' data: blob:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'self'; sandbox allow-scripts allow-forms` and `X-Content-Type-Options: nosniff`, enforcing an opaque origin both inside the preview iframe (`sandbox="allow-scripts allow-forms"`, without `allow-same-origin`) and when opened directly in a new tab. Bundle `.svg` assets are served with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`.
- **Isolated brand logos.** Project brand logos are served via `GET /media/:projectId/brand-logo` with `Content-Security-Policy: default-src 'none'; sandbox` and rendered inside `<img>`, never injected as raw SVG markup.
- **Confined file access.** Style guides, brand logos, bundle assets, audio notes, frame annotations, renders, and recordings resolve inside their allowed roots with symlink checks (`realpathSync` / `lstatSync`) and reject path traversal segments.
- **Token-isolated agent callbacks.** When `agentCallbackUrl` and `agentCallbackToken` are configured, the bearer token is sent only to the configured server-side callback origin. Caller-supplied or bundle-supplied callback URLs from untrusted origins are rejected with HTTP 400.
- **Hash-bound approvals.** Design, visual regression, reel, and text decisions bind to the exact reviewed content hash (`pairHash` or `contentHash`). Updating an item invalidates prior approvals instead of carrying them forward silently.

## Privacy guidance for product repositories

When you store review data inside your product repository (`.studio/`), recordings, screenshots, and voice transcripts may contain unreleased UI or internal notes. Add `.studio/` to your product repository's `.gitignore` unless you intentionally want to commit review artifacts.

Keep local configuration and tokens in `studio.config.local.json`, which is git-ignored in Lestra Studio.

## Reporting a vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Use GitHub Security Advisories (Private Vulnerability Reporting) on the repository so the issue can be investigated and patched before disclosure.

Include:
- Affected route, CLI command, or file path
- Minimal reproduction steps
- Expected vs. actual impact
