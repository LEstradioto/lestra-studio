import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createStudioServer } from "../packages/server/server.mjs";
import { createProject } from "../packages/core/projects.mjs";
import { buildStudioQuery } from "../packages/core/storage.mjs";
import { upsertReel } from "../packages/core/reels.mjs";
import { upsertText } from "../packages/core/texts.mjs";
import { addAnnotation } from "../packages/core/annotations.mjs";
import { saveBundleDecision } from "../packages/core/bundles.mjs";

import { getUpdateStatus, setUpdateChannel, applyStudioUpdate } from "../packages/core/updater.mjs";

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-hq-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t, root, config = {}, updater = {}) {
  const { server } = createStudioServer({
    projectsDir: path.join(root, "projects"),
    config: { portfolioPath: path.join(root, "portfolio.json"), ...config },
    updater: { repoDir: root, ...updater },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return "http://127.0.0.1:" + server.address().port;
}

test("HQ and inbox report the same actionable work with and without a registry", async t => {
  const root = scratch(t);
  const projects = path.join(root, "projects");
  createProject({ id: "demo", name: "Demo", tagline: "Design", repoPath: root, primaryColor: "#abc" }, projects);
  createProject({ id: "empty", name: "Empty" }, projects);
  const bundle = path.join(projects, "demo", "bundles", "landing");
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, "review-bundle.json"), JSON.stringify({ items: [{ id: "hero" }, { id: "nav" }] }));
  saveBundleDecision("demo", "landing", "nav", { status: "needs_changes" }, projects);
  upsertReel("demo", { id: "intro", status: "draft" }, projects);
  upsertReel("demo", { id: "credits", status: "needs_changes" }, projects);
  upsertReel("demo", { id: "done", status: "final" }, projects);
  for (const [id, lifecycleState] of [["one", "open"], ["two", "submitted"], ["three", "resolved"]]) {
    upsertText("demo", { id, title: id, body: "Word", lifecycleState }, projects);
  }
  addAnnotation("demo", { targetType: "text_doc", targetId: "two", text: "Adjust", quote: { exact: "Word" } }, projects);
  const base = await serve(t, root, { pullsReviewBaseUrl: "https://review.example/view", publicUrl: "https://demo.example/studio" });
  const get = async route => {
    const res = await fetch(base + route);
    assert.equal(res.status, 200);
    return res.json();
  };
  const hq = await get("/api/hq");
  const [demo, empty] = hq.companies;
  assert.equal(hq.totalPending, 6);
  assert.deepEqual(demo.counts, { designPending: 1, designAdjust: 1, reelsPending: 1, reelsAdjust: 1, textsPending: 1, textsAdjust: 1, totalOpen: 6, archivedTotal: 0 });
  assert.equal(demo.nextDeepLink, "https://demo.example/studio/?project=demo&mode=design&review=landing&item=hero");
  assert.equal(demo.studioLinked, true);
  assert.equal(demo.accent, "#abc");
  assert.equal(demo.tagline, "Design");
  assert.equal(demo.repoExists, true);
  assert.equal(demo.isRepoFirst, false);
  assert.equal(new URL(demo.pullsReviewUrl).searchParams.get("repo"), root);
  assert.equal(empty.pullsReviewUrl, null);
  assert.deepEqual(demo.t3Connect, { configured: false, threadId: null, threadUrl: null });
  assert.match(empty.nextDeepLink, /project=empty&mode=guide/);
  assert.deepEqual(await get("/api/inbox-summary"), { ok: true, studio: "creative", healthy: true, totalPending: 6, byCompany: {
    demo: { pending: 6, urgent: 3, label: "Demo", deepLink: demo.nextDeepLink },
    empty: { pending: 0, urgent: 0, label: "Empty", deepLink: empty.nextDeepLink },
  } });

  const registry = JSON.stringify({ companies: [
    { id: "demo", status: "live", pullsReviewUrl: "https://review.example/custom", t3ThreadId: "abc", t3ThreadUrl: "https://t3.example/abc", prodHealthUrl: "https://demo.example/health", metrics: { clients: 4 } },
    { id: "extra", name: "Extra" },
  ] });
  fs.writeFileSync(path.join(root, "portfolio.json"), registry);
  const enriched = await get("/api/hq");
  assert.equal(enriched.connectivity.t3ConnectConfigured, true);
  assert.equal(enriched.connectivity.pullsReviewConfigured, true);
  assert.equal(enriched.connectivity.tailnetActive, false);
  assert.equal(enriched.companies[0].status, "live");
  assert.deepEqual(enriched.companies[0].metrics, { clients: 4 });
  assert.equal(enriched.companies[0].prodHealthUrl, "https://demo.example/health");
  assert.equal(enriched.companies[0].pullsReviewUrl, "https://review.example/custom");
  assert.deepEqual(enriched.companies[0].t3Connect, { configured: true, threadId: "abc", threadUrl: "https://t3.example/abc" });
  assert.equal(enriched.companies[2].studioLinked, false);
  assert.equal(enriched.companies[2].nextDeepLink, null);
  assert.equal((await get("/api/inbox-summary")).byCompany.extra.pending, 0);
  assert.equal(fs.readFileSync(path.join(root, "portfolio.json"), "utf8"), registry);
  fs.writeFileSync(path.join(root, "portfolio.json"), "{");
  assert.equal((await get("/api/hq")).companies.length, 2);
});

test("company alias resolves HQ links and manifest assets work behind a base path", async t => {
  const base = await serve(t, scratch(t), { basePath: "/studio" });
  assert.equal(buildStudioQuery({ company: "demo", mode: "hq" }), "?project=demo&mode=hq");
  assert.equal(buildStudioQuery({ project: "p", company: "demo", mode: "hq" }), "?project=p&mode=hq");
  assert.match(await (await fetch(base + "/studio/")).text(), /rel="manifest" href="\.\/web\/manifest\.webmanifest"/);
  const alias = await fetch(base + "/studio/?company=demo&mode=hq", { redirect: "manual" });
  assert.equal(alias.status, 302);
  const canonical = new URL(alias.headers.get("location"), base);
  assert.equal(canonical.pathname, "/studio/");
  assert.equal(canonical.searchParams.get("project"), "demo");
  assert.equal(canonical.searchParams.get("mode"), "hq");
  const manifest = await fetch(base + "/studio/web/manifest.webmanifest");
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json; charset=utf-8");
  const data = await manifest.json();
  assert.deepEqual([data.name, data.short_name, data.display, data.theme_color, data.background_color],
    ["Lestra Studio", "Studio", "standalone", "#0b0b0d", "#0b0b0d"]);
  assert.equal(new URL(data.start_url, manifest.url).pathname, "/studio/");
  const icon = await fetch(new URL(data.icons[0].src, manifest.url));
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.ok((await icon.arrayBuffer()).byteLength < 1024);
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Studio Tests", "-c", "user.email=studio@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: {
      ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    } }).trimEnd();
}

function localReleaseRepo(t) {
  const root = scratch(t);
  const repoDir = path.join(root, "installed");
  const publisher = path.join(root, "publisher");
  const origin = path.join(root, "origin.git");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, publisher);
  function release(version, subject) {
    fs.writeFileSync(path.join(publisher, "package.json"), JSON.stringify({ version }));
    git(publisher, "add", "package.json");
    git(publisher, "commit", "-m", subject);
    return git(publisher, "rev-parse", "--short", "HEAD");
  }
  const initial = release("1.0.0", "Initial");
  git(publisher, "push", "origin", "main");
  git(root, "clone", origin, repoDir);
  const stable = release("1.10.0", "Release one");
  git(publisher, "tag", "-a", "v1.10.0", "-m", "Stable");
  git(publisher, "tag", "v1.9.0", "HEAD~1");
  git(publisher, "push", "origin", "main", "--tags");
  git(publisher, "checkout", "-b", "nightly");
  const nightly = release("2.0.0-beta.1", "Nightly feature");
  git(publisher, "tag", "v2.0.0-beta.1");
  git(publisher, "push", "origin", "nightly", "--tags");
  const commands = [];
  const runner = (args, { cwd }) => {
    commands.push(args);
    return git(cwd, ...args);
  };
  return { root, repoDir, publisher, initial, stable, nightly, commands, runner };
}


test("release channels compare real Git refs, bound fetches, refuse dirty trees and apply fast-forwards", async t => {
  const fixture = localReleaseRepo(t);
  const { repoDir, runner, commands, stable, nightly, initial } = fixture;
  const opts = { repoDir, runner };
  const file = path.join(repoDir, "studio.config.local.json");
  fs.writeFileSync(file, JSON.stringify({ other: "keep" }));
  const cachedRefs = await getUpdateStatus(opts);
  assert.equal(cachedRefs.currentSha, initial);
  assert.equal(cachedRefs.updateAvailable, false);
  assert.equal(commands.some(c => c[0] === "fetch"), false);
  const stableStatus = await getUpdateStatus({ ...opts, fetchRemote: true });
  assert.equal(stableStatus.branch, "main");
  assert.equal(stableStatus.channel, "stable");
  assert.equal(stableStatus.currentVersion, "1.0.0");
  assert.equal(stableStatus.latestVersion, "1.10.0");
  assert.equal(stableStatus.latestSha, stable);
  assert.equal(stableStatus.commitsBehind, 1);
  assert.ok(Date.parse(stableStatus.commitDate));
  assert.equal(stableStatus.isDirty, false);
  assert.equal(stableStatus.canAutoUpdate, true);
  assert.equal(stableStatus.hasRemote, true);
  assert.equal(stableStatus.remoteUrl, path.join(fixture.root, "origin.git"));
  assert.deepEqual(stableStatus.changelog.map(c => c.subject), ["Release one"]);
  assert.equal(stableStatus.changelog[0].sha, stable);
  assert.ok(Date.parse(stableStatus.changelog[0].date));
  assert.throws(() => setUpdateChannel("preview", opts));
  setUpdateChannel("nightly", opts);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { other: "keep", updateChannel: "nightly" });
  const preview = await getUpdateStatus({ ...opts, fetchRemote: true });
  assert.equal(preview.channel, "nightly");
  assert.equal(preview.latestSha, nightly);
  assert.equal(preview.latestVersion, "2.0.0-beta.1");
  assert.deepEqual(preview.changelog.map(c => c.subject), ["Nightly feature", "Release one"]);
  assert.equal(commands.filter(c => c[0] === "fetch").length, 1);
  await getUpdateStatus({ ...opts, fetchRemote: true, force: true });
  assert.equal(commands.filter(c => c[0] === "fetch").length, 2);

  const packagePath = path.join(repoDir, "package.json");
  const original = fs.readFileSync(packagePath);
  fs.writeFileSync(packagePath, "edited");
  for (const staged of [false, true]) {
    if (staged) git(repoDir, "add", "package.json");
    await assert.rejects(applyStudioUpdate(opts), e => e.statusCode === 409 && /dirty/i.test(e.message));
    assert.equal(fs.readFileSync(packagePath, "utf8"), "edited");
  }
  fs.writeFileSync(packagePath, original);
  git(repoDir, "add", "package.json");
  const dry = await applyStudioUpdate({ ...opts, dryRun: true, channel: "stable" });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.updated, false);
  assert.equal(dry.toSha, stable);
  assert.equal(git(repoDir, "rev-parse", "--short", "HEAD"), initial);
  const applied = await applyStudioUpdate({ ...opts, channel: "stable" });
  assert.equal(applied.fromSha, initial);
  assert.equal(applied.toSha, stable);
  assert.equal(applied.updated, true);
  assert.equal(applied.restartRequired, true);
  assert.equal(git(repoDir, "rev-parse", "--short", "HEAD"), stable);
  assert.ok(commands.filter(c => c[0] === "merge").every(c => c.includes("--ff-only")));
  const again = await applyStudioUpdate({ ...opts, channel: "stable" });
  assert.equal(again.updated, false);
  assert.equal(again.restartRequired, false);
  git(repoDir, "checkout", "--detach");
  await assert.rejects(applyStudioUpdate(opts), e => e.statusCode === 409 && /detached/i.test(e.message));
  git(repoDir, "checkout", "main");
  git(repoDir, "commit", "--allow-empty", "-m", "Local work");
  await assert.rejects(applyStudioUpdate(opts), e => e.statusCode === 409 && /fast-forward/.test(e.message));
  git(repoDir, "remote", "remove", "origin");
  await assert.rejects(applyStudioUpdate(opts), e => e.statusCode === 409 && /remote/i.test(e.message));
});

test("system API checks locally by default and guards channel and apply mutations", async t => {
  const { root, repoDir, runner, commands, nightly } = localReleaseRepo(t);
  const publicUrl = "https://demo.example." + "ts.net/app";
  const base = await serve(t, root, { t3CallbackUrl: "https://t3.example/hook", publicUrl }, { repoDir, runner });
  const getStatus = async (suffix = "") => (await fetch(base + "/api/system/status" + suffix)).json();
  const info = await getStatus();
  assert.equal(info.update.channel, "stable");
  assert.equal(info.publicUrl, publicUrl + "/");
  assert.equal(info.tailnetActive, true);
  assert.equal(info.t3Connect.configured, true);
  assert.equal(info.nodeVersion, process.version);
  assert.ok(info.uptimeSec >= 0 && info.uiVersion);
  assert.equal(commands.some(c => c[0] === "fetch"), false);
  const post = (route, body, headers = {}) => fetch(base + "/api/system/update/" + route, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: base, ...headers }, body: JSON.stringify(body),
  });
  for (const route of ["channel", "apply"]) {
    assert.equal((await post(route, {}, { Origin: "https://cross.example" })).status, 403);
    assert.equal((await post(route, {}, { "Content-Type": "text/plain" })).status, 415);
  }
  assert.equal((await post("apply", { dryRun: "false" })).status, 400);
  assert.equal((await post("channel", { channel: "edge" })).status, 400);
  assert.equal((await (await post("channel", { channel: "nightly" })).json()).state.updateChannel, "nightly");
  const checked = await getStatus("?check=1");
  assert.equal(checked.update.latestSha, nightly);
  assert.equal(commands.filter(c => c[0] === "fetch").length, 1);
  const dry = await (await post("apply", { dryRun: true })).json();
  assert.equal(dry.updated, false);
  assert.equal(dry.state.updateChannel, "nightly");
  const applied = await (await post("apply", {})).json();
  assert.equal(applied.updated, true);
  assert.equal(applied.restartRequired, true);
  assert.equal((await getStatus()).update.currentSha, nightly);
  fs.writeFileSync(path.join(repoDir, "package.json"), "dirty");
  assert.equal((await post("apply", {})).status, 409);
});

test("mutations refresh inbox links through Design, Reels, Texts and Guide, including archives", async t => {
  const root = scratch(t);
  const projects = path.join(root, "projects");
  createProject({ id: "p", name: "Project" }, projects);
  const bundle = path.join(projects, "p", "bundles", "one");
  fs.mkdirSync(bundle);
  fs.writeFileSync(path.join(bundle, "review-bundle.json"), JSON.stringify({ items: [], technicalPolish: [{ title: "Spacing" }] }));
  upsertReel("p", { id: "r" }, projects);
  upsertText("p", { id: "x", title: "Text", body: "Copy" }, projects);
  const base = await serve(t, root);
  const next = async () => (await (await fetch(base + "/api/inbox-summary")).json()).byCompany.p.deepLink;
  const mutate = async (route, body, method = "POST") => {
    const res = await fetch(base + "/api/projects/p" + route, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  assert.equal(await next(), base + "/?project=p&mode=design&review=one&item=__technical_polish__");
  await mutate("/bundles/one/archive", {});
  assert.equal(await next(), base + "/?project=p&mode=reels&reel=r");
  await mutate("/reels/r", { status: "final" }, "PATCH");
  assert.equal(await next(), base + "/?project=p&mode=texts&text=text%3Ax");
  await mutate("/texts/x/lifecycle", { state: "resolved" });
  const { state } = await mutate("/settle", {});
  assert.equal(await next(), base + "/?project=p&mode=guide");
  assert.equal(state.hq.totalPending, 0);
  assert.equal(state.hq.companies[0].counts.archivedTotal, 3);
});

test("remote checks fall back to main after releases disappear and skip locally invented release tags", async t => {
  const { repoDir, publisher, stable } = localReleaseRepo(t);
  const opts = { repoDir, fetchRemote: true, force: true };
  git(repoDir, "tag", "v999.0.0");
  assert.equal((await getUpdateStatus(opts)).latestSha, stable);
  git(publisher, "push", "origin", "--delete", "nightly", "v1.9.0", "v1.10.0", "v2.0.0-beta.1");
  for (const channel of ["nightly", "stable"]) {
    const status = await getUpdateStatus({ ...opts, channel });
    assert.equal(status.targetRef, "refs/remotes/origin/main");
    assert.equal(status.latestSha, stable);
  }
  assert.equal((await getUpdateStatus({ repoDir })).latestSha, stable);
  const result = await applyStudioUpdate({ repoDir });
  assert.equal(result.toSha, stable);
  assert.equal(git(repoDir, "rev-parse", "--short", "HEAD"), stable);
});

test("updater fails closed without Git, with missing refs or failed fetch, and preserves malformed config", async t => {
  const { root, repoDir, runner } = localReleaseRepo(t);
  const outside = await getUpdateStatus({ repoDir: root });
  assert.equal(outside.canAutoUpdate, false);
  assert.equal(outside.currentSha, null);
  const nested = path.join(repoDir, "nested");
  fs.mkdirSync(nested);
  await assert.rejects(applyStudioUpdate({ repoDir: nested }), e => e.statusCode === 409);
  const statePath = path.join(root, "state", "options.json");
  setUpdateChannel("nightly", { statePath });
  assert.equal((await getUpdateStatus({ repoDir, statePath })).channel, "nightly");
  fs.writeFileSync(statePath, "{");
  assert.throws(() => setUpdateChannel("stable", { statePath }));
  assert.equal(fs.readFileSync(statePath, "utf8"), "{");
  git(repoDir, "update-ref", "-d", "refs/remotes/origin/main");
  const noTarget = await getUpdateStatus({ repoDir, runner });
  assert.match(noTarget.blockReason, /target ref/i);
  const opts = { repoDir, runner(args, options) {
    if (args[0] === "fetch") throw new Error("Simulated fetch failure");
    return runner(args, options);
  } };
  const offline = await getUpdateStatus({ ...opts, fetchRemote: true });
  assert.equal(offline.ok, false);
  assert.equal(offline.canAutoUpdate, false);
  await assert.rejects(applyStudioUpdate(opts), e => e.statusCode === 409);
});

test("changelog caps at twelve and apply rechecks tracked edits made during fetch", async t => {
  const { repoDir, publisher, runner, initial } = localReleaseRepo(t);
  for (let i = 0; i < 13; ++i) git(publisher, "commit", "--allow-empty", "-m", "Increment " + i);
  git(publisher, "push", "origin", "nightly");
  const history = await getUpdateStatus({ repoDir, runner, channel: "nightly", fetchRemote: true });
  assert.equal(history.commitsBehind, 15);
  assert.equal(history.changelog.length, 12);
  assert.equal(history.changelog[0].subject, "Increment 12");
  const edit = path.join(repoDir, "package.json");
  await assert.rejects(applyStudioUpdate({ repoDir, runner(args, options) {
    const result = runner(args, options);
    if (args[0] === "fetch") fs.writeFileSync(edit, "local work");
    return result;
  } }), e => e.statusCode === 409);
  assert.equal(fs.readFileSync(edit, "utf8"), "local work");
  assert.equal(git(repoDir, "rev-parse", "--short", "HEAD"), initial);
});

test("default registry enriches a repo-first project, preserving project-specific links", async t => {
  const root = scratch(t);
  t.mock.method(os, "homedir", () => root);
  const projects = path.join(root, "projects");
  const repoPath = path.join(root, "product");
  fs.mkdirSync(path.join(repoPath, ".studio"), { recursive: true });
  createProject({ id: "demo", name: "Demo", repoPath }, projects);
  const file = path.join(projects, "demo", "project.json");
  const project = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...project, t3ThreadId: "thread", pullsReviewUrl: "https://review.example/demo" }));
  const registry = path.join(root, ".config", "lestra-studio", "portfolio.json");
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ companies: [null, { id: "demo", status: "live" }] }));
  const base = await serve(t, root, { portfolioPath: "" });
  const { companies: [demo] } = await (await fetch(base + "/api/hq")).json();
  assert.equal(demo.isRepoFirst, true);
  assert.equal(demo.repoExists, true);
  assert.equal(demo.repoPath, repoPath);
  assert.equal(demo.status, "live");
  assert.equal(demo.t3Connect.threadId, "thread");
  assert.equal(demo.pullsReviewUrl, "https://review.example/demo");
});

test("update preserves ignored operational files that a release would overwrite", async t => {
  const { repoDir, publisher, initial } = localReleaseRepo(t);
  const operational = "settings.local";
  fs.appendFileSync(path.join(repoDir, ".git", "info", "exclude"), "\n" + operational + "\n");
  fs.writeFileSync(path.join(repoDir, operational), "private setting");
  fs.writeFileSync(path.join(publisher, operational), "release default");
  git(publisher, "add", operational);
  git(publisher, "commit", "-m", "Package settings");
  git(publisher, "push", "origin", "nightly");
  await assert.rejects(applyStudioUpdate({ repoDir, channel: "nightly" }), e => e.statusCode === 409);
  assert.equal(fs.readFileSync(path.join(repoDir, operational), "utf8"), "private setting");
  assert.equal(git(repoDir, "rev-parse", "--short", "HEAD"), initial);
});

test("inbox sees disk edits without SSE clients and channel changes broadcast the new snapshot", async t => {
  const root = scratch(t);
  const projects = path.join(root, "projects");
  createProject({ id: "p", name: "P" }, projects);
  const base = await serve(t, root, { pollIntervalMs: 30 });
  const inbox = () => fetch(base + "/api/inbox-summary").then(r => r.json());
  assert.equal((await inbox()).totalPending, 0);
  upsertText("p", { id: "copy", title: "Copy", body: "Body" }, projects);
  const deadline = Date.now() + 2000;
  while (!(await inbox()).totalPending && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal((await inbox()).totalPending, 1);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(base + "/api/events", { signal: controller.signal });
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function snapshot() {
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) {
          const { value, done } = await reader.read();
          assert.equal(done, false);
          buffer += value;
          continue;
        }
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith("event: snapshot\ndata: ")) return JSON.parse(frame.slice(frame.indexOf("data: ") + 6));
      }
    }
    assert.equal((await snapshot()).updateChannel, "stable");
    const changed = await fetch(base + "/api/system/update/channel", {
      method: "POST", headers: { Origin: base, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "nightly" }),
    });
    const next = await snapshot();
    assert.equal(next.revision, (await changed.json()).state.revision);
    assert.equal(next.updateChannel, "nightly");
    assert.equal(next.hq.totalPending, 1);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
});

test("updater treats squashed orphan release tags matching HEAD or an ancestor tree as already up to date", async t => {
  const root = scratch(t);
  const origin = path.join(root, "origin.git");
  const local = path.join(root, "local");
  const publisher = path.join(root, "publisher");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", local);
  git(local, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(local, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(local, "app.txt"), "v1\n");
  git(local, "add", ".");
  git(local, "commit", "-m", "Private commit 1");
  fs.writeFileSync(path.join(local, "app.txt"), "v2\n");
  git(local, "add", ".");
  git(local, "commit", "-m", "Private commit 2");

  // Publish an orphan squashed v0.1.0 snapshot with the exact same tree as local HEAD
  git(root, "init", "-b", "main", publisher);
  git(publisher, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(publisher, "package.json"), JSON.stringify({ version: "0.1.0" }));
  fs.writeFileSync(path.join(publisher, "app.txt"), "v2\n");
  git(publisher, "add", ".");
  git(publisher, "commit", "-m", "Lestra Studio v0.1.0");
  git(publisher, "tag", "v0.1.0");
  git(publisher, "push", "origin", "main", "--tags");

  const sameTree = await getUpdateStatus({ repoDir: local, fetchRemote: true, force: true });
  assert.equal(sameTree.updateAvailable, false);
  assert.equal(sameTree.commitsBehind, 0);
  assert.equal(sameTree.blockReason, null);
  assert.equal(sameTree.canAutoUpdate, true);
  assert.deepEqual(sameTree.changelog, []);

  // Even after a newer local commit on top of the published tree, v0.1.0 is not an update behind
  fs.writeFileSync(path.join(local, "app.txt"), "v3-local\n");
  git(local, "add", ".");
  git(local, "commit", "-m", "Local improvement ahead of v0.1.0");
  const aheadOfSquash = await getUpdateStatus({ repoDir: local, fetchRemote: true, force: true });
  assert.equal(aheadOfSquash.updateAvailable, false);
  assert.equal(aheadOfSquash.commitsBehind, 0);
  assert.equal(aheadOfSquash.blockReason, null);
  const applied = await applyStudioUpdate({ repoDir: local });
  assert.equal(applied.updated, false);
  assert.match(applied.message, /up to date/i);

  // When a genuinely newer v0.2.0 release appears on the orphan line, report it as available + non-FF blocked
  fs.writeFileSync(path.join(publisher, "package.json"), JSON.stringify({ version: "0.2.0" }));
  fs.writeFileSync(path.join(publisher, "app.txt"), "v4-remote\n");
  git(publisher, "add", ".");
  git(publisher, "commit", "-m", "Lestra Studio v0.2.0");
  git(publisher, "tag", "v0.2.0");
  git(publisher, "push", "origin", "main", "--tags");
  const newerRelease = await getUpdateStatus({ repoDir: local, fetchRemote: true, force: true });
  assert.equal(newerRelease.updateAvailable, true);
  assert.equal(newerRelease.latestVersion, "0.2.0");
  assert.match(newerRelease.blockReason || "", /fast-forward/i);
  assert.equal(newerRelease.canAutoUpdate, false);
});
