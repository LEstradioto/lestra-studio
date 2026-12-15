import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { STUDIO_ROOT, readJsonSafe } from "./storage.mjs";
import { withProjectFileLock } from "./projects.mjs";

const exec = promisify(execFile);
const remoteChecks = new WeakMap();
const applying = new Set();
const cacheMs = 10 * 60 * 1000;

async function runGit(args, { cwd }) {
  const { stdout } = await exec("git", args, {
    cwd, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout;
}

function validateChannel(channel) {
  if (channel !== "stable" && channel !== "nightly") {
    throw Object.assign(new Error("Expected stable or nightly update channel"), { statusCode: 400 });
  }
  return channel;
}

function configPath({ repoDir = STUDIO_ROOT, statePath } = {}) {
  return statePath || path.join(repoDir, "studio.config.local.json");
}

export function readUpdateChannel(options = {}) {
  const stored = readJsonSafe(configPath(options), {})?.updateChannel ?? options.defaultChannel;
  return stored === "nightly" ? stored : "stable";
}

export function setUpdateChannel(channel, options = {}) {
  validateChannel(channel);
  const file = configPath(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withProjectFileLock(file + ".lock", () => {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("Invalid local configuration");
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...state, updateChannel: channel }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return channel;
  });
}

function publicRemote(raw) {
  if (!raw) return null;
  if (path.isAbsolute(raw) || raw.startsWith("./") || raw.startsWith("../")) return raw;
  try {
    const url = new URL(raw);
    if (!["https:", "http:", "ssh:", "git:", "file:"].includes(url.protocol)) return null;
    url.username = url.password = url.search = url.hash = "";
    return url.href;
  } catch {
    // A common alternative to URL syntax is git@host:path.
    return raw.match(/^(?:[\w.-]+@)?([\w.-]+:[\w./-]+)$/)?.[1] || null;
  }
}

function fetchOrigin(runner, key, git, force) {
  let cache = remoteChecks.get(runner);
  if (!cache) remoteChecks.set(runner, cache = new Map());
  const previous = cache.get(key);
  if (previous && (previous.pending || (!force && Date.now() - previous.at < cacheMs))) return previous.result;
  const entry = { pending: true };
  // Keep fetched release tags separate from tags the operator created locally.
  entry.result = git("fetch", "--no-recurse-submodules", "--prune", "--no-tags", "origin",
    "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/v*:refs/studio-updater/tags/v*").then(result => {
    entry.at = Date.now();
    entry.pending = false;
    entry.ok = result !== null;
    return entry.ok;
  });
  cache.set(key, entry);
  return entry.result;
}

async function selectTarget(channel, git, allowLocalTags) {
  let targetRef = "refs/remotes/origin/main";
  let stableTag;
  if (channel === "stable") {
    let namespace = "refs/studio-updater/tags";
    const listTags = prefix => git("for-each-ref", "--format=%(refname)", "--sort=-version:refname", prefix);
    let refs = await listTags(namespace);
    // Before an explicit remote check, an ordinary clone may have only local tag refs.
    if (refs === "" && allowLocalTags) {
      namespace = "refs/tags";
      refs = await listTags(namespace);
    }
    if (refs === null) return {};
    const release = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
    stableTag = refs.split("\n").map(ref => ref.slice(namespace.length + 1)).find(tag => release.test(tag));
    if (stableTag) targetRef = namespace + "/" + stableTag;
  } else if (await git("show-ref", "--verify", "--quiet", "refs/remotes/origin/nightly") !== null) {
    targetRef = "refs/remotes/origin/nightly";
  }
  return { targetRef, stableTag };
}

async function inspect(options) {
  const { repoDir = STUDIO_ROOT, runner = runGit, fetchRemote = false, force = false } = options;
  const channel = validateChannel(options.channel ?? readUpdateChannel(options));
  async function git(...args) {
    try {
      const result = await runner(args, { cwd: repoDir });
      if (result?.error || (result?.status !== undefined && result.status !== 0)) return null;
      const stdout = result?.stdout ?? result;
      return typeof stdout === "string" || Buffer.isBuffer(stdout) ? String(stdout).trimEnd() : null;
    } catch { return null; }
  }
  const currentVersion = readJsonSafe(path.join(repoDir, "package.json"), null)?.version || null;
  const status = {
    ok: true, channel, currentVersion, currentSha: null, branch: null, commitDate: null, isDirty: null,
    hasRemote: false, remoteUrl: null, latestVersion: null, latestSha: null, targetRef: null,
    updateAvailable: false, commitsBehind: 0, changelog: [], canAutoUpdate: false,
    blockReason: null, checkedAt: new Date().toISOString(),
  };
  function block(reason) {
    status.blockReason = reason;
    return { status };
  }
  // An unpacked Studio inside somebody else's worktree must never update its parent.
  if (await git("rev-parse", "--show-prefix") !== "") return block("Not a Studio Git worktree");
  const [head, branch, dirty, origin] = await Promise.all([
    git("log", "-1", "--format=%H%x00%h%x00%cI"), git("symbolic-ref", "--quiet", "--short", "HEAD"),
    git("status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=untracked"), git("remote", "get-url", "origin"),
  ]);
  const [fromOid, short, date] = (head || "").split("\0");
  Object.assign(status, { currentSha: short || null, commitDate: date || null, branch,
    isDirty: dirty === null ? null : Boolean(dirty), hasRemote: Boolean(origin), remoteUrl: publicRemote(origin) });
  if (!fromOid || dirty === null) return block("Unable to inspect Git worktree");
  const localBlock = dirty ? "Dirty working tree" : !branch ? "Detached HEAD" : null;
  if (!origin) return block(localBlock || "No origin remote");

  if (options.applying && localBlock) return block(localBlock);

  const key = JSON.stringify([path.resolve(repoDir), origin]);
  if (fetchRemote) await fetchOrigin(runner, key, git, force);
  const cached = remoteChecks.get(runner)?.get(key);
  if (cached && !cached.pending) {
    status.checkedAt = new Date(cached.at).toISOString();
    if (!cached.ok && Date.now() - cached.at < cacheMs) {
      status.ok = false;
      return block(localBlock || "Failed to fetch origin");
    }
  }
  const { targetRef, stableTag } = await selectTarget(channel, git, !fetchRemote && !cached);
  if (!targetRef) return block(localBlock || "Unable to inspect release refs");
  const toOid = await git("rev-parse", "--verify", targetRef + "^{commit}");
  if (!toOid) return block(localBlock || "No update target ref");
  const [distance, latestSha, pkg, history, fromTree, toTree] = await Promise.all([
    git("rev-list", "--left-right", "--count", fromOid + "..." + toOid), git("rev-parse", "--short", toOid),
    stableTag ? null : git("show", toOid + ":package.json"),
    git("log", "-12", "--format=%h%x00%cI%x00%s", fromOid + ".." + toOid),
    git("rev-parse", "--verify", fromOid + "^{tree}"),
    git("rev-parse", "--verify", toOid + "^{tree}"),
  ]);
  if (!distance || !latestSha || history === null) return block(localBlock || "Unable to compare update target");
  const [ahead, behind] = distance.split(/\s+/).map(Number);
  let targetCoveredByHistory = Boolean(ahead > 0 && behind > 0 && fromTree && toTree && fromTree === toTree);
  if (!targetCoveredByHistory && ahead > 0 && behind > 0 && toTree) {
    const ancestorTrees = await git("log", "-n", "64", "--format=%T", fromOid);
    if (ancestorTrees && ancestorTrees.split("\n").includes(toTree)) {
      targetCoveredByHistory = true;
    }
  }
  status.latestSha = latestSha;
  status.targetRef = targetRef;
  if (stableTag) status.latestVersion = stableTag.slice(1);
  else {
    try { status.latestVersion = JSON.parse(pkg)?.version || null; } catch {}
  }
  status.commitsBehind = targetCoveredByHistory ? 0 : behind;
  status.updateAvailable = targetCoveredByHistory ? false : behind > 0;
  status.changelog = targetCoveredByHistory ? [] : (history ? history.split("\n").map(line => {
    const [sha, date, subject] = line.split("\0");
    return { sha, date, subject };
  }) : []);
  status.blockReason = localBlock || (!targetCoveredByHistory && ahead && behind ? "Update requires a non-fast-forward merge" : null);
  status.canAutoUpdate = !status.blockReason;
  return { status, fromOid, toOid, git };
}

export async function getUpdateStatus(options = {}) {
  return (await inspect(options)).status;
}

function conflict(message) {
  return Object.assign(new Error(message), { statusCode: 409 });
}

export async function applyStudioUpdate(options = {}) {
  const { dryRun = false, repoDir = STUDIO_ROOT } = options;
  if (typeof dryRun !== "boolean") throw new Error("dryRun must be a boolean");
  const key = path.resolve(repoDir);
  if (applying.has(key)) throw conflict("Update already in progress");
  applying.add(key);
  try {
    const { status, fromOid, toOid, git } = await inspect({ ...options, applying: true, fetchRemote: true, force: true });
    if (!status.canAutoUpdate) throw conflict(status.blockReason);
    const result = { ok: true, dryRun, updated: false, fromSha: status.currentSha, toSha: status.currentSha, restartRequired: false };
    if (!status.updateAvailable) return { ...result, message: "Already up to date" };
    result.toSha = status.latestSha;
    if (dryRun) return { ...result, message: "Fast-forward update available" };
    // Fetch can take seconds. Check the branch, HEAD and index again before merging the inspected commit.
    if (await git("symbolic-ref", "--quiet", "--short", "HEAD") !== status.branch ||
        await git("rev-parse", "HEAD") !== fromOid ||
        await git("status", "--porcelain=v1", "--untracked-files=no", "--ignore-submodules=untracked") !== "") throw conflict("Worktree changed during update");
    await git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", toOid);
    if (await git("rev-parse", "HEAD") !== toOid) throw conflict("Fast-forward merge refused");
    return { ...result, updated: true, restartRequired: true, message: "Updated. Restart Studio to load the new version." };
  } finally {
    applying.delete(key);
  }
}
