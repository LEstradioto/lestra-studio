import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createProject, loadProject, projectDataDir, readProjectGuideDocs } from "../packages/core/projects.mjs";
import { archiveSettledReels, listArchivedReels, listReels, upsertReel } from "../packages/core/reels.mjs";
import { listArchivedTexts, listTexts, upsertText } from "../packages/core/texts.mjs";
import { importBundle, listArchivedBundles, saveBundleDecision } from "../packages/core/bundles.mjs";
import { addAnnotation } from "../packages/core/annotations.mjs";
import { applyReframe } from "../packages/core/reframe.mjs";
import { settleProject } from "../packages/core/settle.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-repo-first-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "projects");
  const repo = path.join(tmp, "product");
  fs.mkdirSync(repo);
  const cli = (...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL("../bin/studio.mjs", import.meta.url)), ...args,
  ], { env: { ...process.env, STUDIO_DATA_DIR: root }, encoding: "utf8" });
  return { tmp, root, repo, cli };
}

test("repo-first keeps the pointer local and selects explicit, automatic and local stores", t => {
  const { root, repo, tmp } = fixture(t);
  const project = createProject({ id: "p", repoPath: repo }, root);
  const manifest = path.join(project.dir, "project.json");
  const raw = JSON.parse(fs.readFileSync(manifest));
  const configure = (extra) => fs.writeFileSync(manifest, JSON.stringify({ ...raw, ...extra }));
  assert.equal(projectDataDir("p", root), project.dir);
  fs.mkdirSync(path.join(repo, ".studio"));
  assert.equal(projectDataDir("p", root), path.join(repo, ".studio"));
  configure({ dataDir: "local" });
  assert.equal(loadProject("p", root).isRepoFirst, false);
  configure({ dataDir: "docs/studio" });
  const dir = path.join(repo, "docs/studio");
  assert.equal(projectDataDir("p", root), dir);
  const doc = upsertText("p", { title: "Intro", body: "Uma frase." }, root);
  applyReframe("p", { targetType: "text_doc", targetId: doc.id, quote: "Uma", replacement: "Outra" }, root);
  addAnnotation("p", { targetId: doc.id, targetType: "text_doc", text: "Nota" }, root);
  for (const file of ["texts/catalog.json", "reframe/undo.json", "annotations.jsonl"]) {
    assert.ok(fs.existsSync(path.join(dir, file)));
    assert.equal(fs.existsSync(path.join(project.dir, file)), false);
  }
  configure({ repoPath: path.join(tmp, "absent"), dataDir: ".studio" });
  assert.equal(projectDataDir("p", root), project.dir);
  configure({ dataDir: "../outside" });
  assert.throws(() => projectDataDir("p", root), /escapes/);
  fs.symlinkSync(tmp, path.join(repo, "outside"));
  configure({ dataDir: "outside/new" });
  assert.throws(() => projectDataDir("p", root), /escapes/);
});

test("Guide reads live Markdown, deduplicates symlinks, bounds UTF-8 and flags broken references", t => {
  const { repo, root, tmp } = fixture(t);
  fs.mkdirSync(path.join(repo, "docs"));
  const p = createProject({
    id: "p", repoPath: repo, dataDir: ".studio", styleGuides: ["docs/alias.md", "missing.md"],
    docs: [{ path: "local.md", label: "Local guide" }, "outside.md"],
  }, root);
  for (const name of ["DESIGN.md", "VOICE.md", "BRAND.md", "docs/brand-voice.md", "STORYBOARD.md", "docs/storyboard.md"]) {
    fs.writeFileSync(path.join(repo, name), "áéí");
  }
  fs.writeFileSync(path.join(p.dir, "local.md"), "local");
  fs.writeFileSync(path.join(p.dataDir, "video-rules.md"), "video");
  fs.symlinkSync(path.join(repo, "VOICE.md"), path.join(repo, "docs/alias.md"));
  fs.writeFileSync(path.join(tmp, "outside.md"), "private");
  fs.symlinkSync(path.join(tmp, "outside.md"), path.join(repo, "outside.md"));
  const docs = readProjectGuideDocs("p", root, { maxBytesPerFile: 3 });
  assert.deepEqual(docs.map(d => d.category), ["design", "voice", "voice", "voice", "storyboard", "storyboard", "voice", "doc", "doc", "taste", "voice"]);
  assert.equal(new Set(docs.map(d => d.id)).size, docs.length);
  assert.equal(docs[0].content, "á");
  assert.ok(docs[0].truncated && docs[0].updatedAt);
  assert.equal(docs.find(d => d.label === "Local guide").source, "project");
  for (const name of ["missing.md", "outside.md"]) {
    const doc = docs.find(d => d.label === name);
    assert.equal(doc.exists, false);
    assert.equal(doc.content, "");
  }
  fs.writeFileSync(path.join(repo, "DESIGN.md"), "edited");
  assert.equal(readProjectGuideDocs("p", root)[0].content, "edited");
});

test("settle via CLI and HTTP preserves unfinished work, media and legacy archives", async t => {
  const { root, repo, cli } = fixture(t);
  const p = createProject({ id: "p", repoPath: repo, dataDir: ".studio" }, root);
  fs.writeFileSync(path.join(repo, "DESIGN.md"), "# Design");
  assert.deepEqual(fs.readdirSync(p.dir), ["project.json"]);
  for (const [id, decision, lifecycle, polish] of [
    ["resolved", "pending", "resolved"], ["archived", "pending", "archived"],
    ["approved", "approved"], ["rejected", "rejected"], ["needs", "needs_changes"],
    ["empty"], ["pending", "pending"], ["polish-open", "approved", "open", true],
    ["polish-done", "approved", "open", true],
  ]) {
    const dir = path.join(p.dataDir, "bundles", id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "review-bundle.json"), JSON.stringify({
      id, items: decision ? [{ id: "i" }] : [], lifecycleState: lifecycle, technicalPolish: polish ? ["contrast"] : [],
    }));
    if (decision) saveBundleDecision("p", id, "i", { status: decision }, root);
  }
  saveBundleDecision("p", "polish-done", "__technical_polish__", { approved: true }, root);
  for (const status of ["draft", "final", "ready_for_final", "discarded"]) {
    upsertReel("p", { id: status, status, draftVideo: "draft.mp4" }, root);
  }
  fs.writeFileSync(path.join(p.dataDir, "renders/draft.mp4"), "video");
  for (const state of ["open", "submitted", "resolved"]) {
    upsertText("p", { title: state, body: "text", lifecycleState: state }, root);
  }
  fs.writeFileSync(path.join(p.dataDir, "texts/_archive.json"), JSON.stringify({ items: [{ id: "legacy" }] }));
  const restricted = settleProject("p", { dryRun: true, includeAllDecidedBundles: false, includeSettledReels: false, includeResolvedTexts: false }, root);
  assert.deepEqual(restricted.remainingOpen, { openAnnotations: 0, bundles: 7, texts: 3, reels: 4 });
  assert.equal(archiveSettledReels("p", { dryRun: true, includeDiscarded: false }, root).archivedReels.length, 1);
  const projected = JSON.parse(cli("settle", "p", "--dry-run", "--json"));
  const remaining = { openAnnotations: 0, bundles: 4, texts: 2, reels: 2 };
  assert.deepEqual(projected.remainingOpen, remaining);
  for (const mode of ["brand", "guide"]) assert.match(cli("link", "p", "--mode", mode), /mode=guide/);

  const { server } = createStudioServer({ projectsDir: root, config: {} });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (opts, headers) => fetch(base + "/api/projects/p/settle", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(opts),
  });
  assert.equal((await post({}, { Origin: "https://other.example" })).status, 403);
  assert.equal((await post({}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(base + "/media/p/renders/draft.mp4")).status, 200);
  const docs = await fetch(base + "/api/projects/p/guide-docs").then(r => r.json());
  const stream = new AbortController();
  const events = await fetch(base + "/api/events", { signal: AbortSignal.any([stream.signal, AbortSignal.timeout(5000)]) });
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function nextSnapshot() {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += chunk.value;
        continue;
      }
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.startsWith("event: snapshot\n")) return JSON.parse(frame.split("\n")[1].slice(6));
    }
  }
  await nextSnapshot();
  const dry = await post({ dryRun: true }).then(r => r.json());
  assert.deepEqual(dry.state.projects[0].guideDocs, docs.guideDocs);
  assert.equal(docs.guideDocs[0].content, "# Design");
  assert.deepEqual(dry.state.projects[0].archivedCounts, { bundles: 0, reels: 0, texts: 1 });
  assert.equal(dry.state.projects[0].reels.length, 4);

  const result = await post({ reason: "validated" }).then(r => r.json());
  try {
    assert.equal((await nextSnapshot()).revision, result.state.revision);
  } finally {
    stream.abort();
  }
  assert.deepEqual(result.remainingOpen, remaining);
  assert.deepEqual([result.bundlesArchived, result.textsArchived, result.reelsArchived], [5, 1, 2]);
  assert.deepEqual(result.state.projects[0].archivedCounts, { bundles: 5, texts: 2, reels: 2 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(p.dataDir, "bundles/_archive/approved/_archived.json"))).reason, "validated");
  assert.deepEqual(listArchivedTexts("p", root).map(x => x.id), ["resolved", "legacy"]);
  assert.deepEqual(listArchivedReels("p", root).map(x => x.id), ["final", "discarded"]);
  assert.ok(listArchivedReels("p", root).every(x => x.archivedAt));
  assert.ok(fs.existsSync(path.join(p.dataDir, "renders/draft.mp4")));
  assert.deepEqual(listReels("p", root).map(x => x.id), ["draft", "ready_for_final"]);
  assert.match(cli("settle", "p"), /Archived: 0 reviews, 0 texts, 0 reels/);
});

test("reel archive recovers an interrupted catalog rename on the next write", t => {
  const { root } = fixture(t);
  const p = createProject({ id: "p" }, root);
  upsertReel("p", { title: "done", status: "final" }, root);
  const catalog = path.join(p.dataDir, "reels/catalog.json");
  const rename = fs.renameSync;
  fs.renameSync = (src, dest) => {
    if (dest === catalog) throw new Error("interrupted");
    return rename(src, dest);
  };
  try {
    assert.throws(() => archiveSettledReels("p", {}, root), /interrupted/);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual(listReels("p", root), []);
  assert.deepEqual(listArchivedReels("p", root).map(r => r.id), ["done"]);
  upsertReel("p", { title: "new" }, root);
  assert.deepEqual(listArchivedReels("p", root).map(r => r.id), ["done"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalog)).items.map(r => r.id), ["new"]);
});

test("settle handles repeated bundle ids without failing or blocking texts/reels (B1)", t => {
  const { root } = fixture(t);
  createProject({ id: "p" }, root);
  const src = path.join(root, "_src-b1");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({
    version: 2,
    id: "round-1",
    title: "Round 1",
    items: [{ id: "A1", title: "Tela", beforeImage: "a.png", afterImage: "b.png" }],
  }));
  fs.writeFileSync(path.join(src, "a.png"), "x");
  fs.writeFileSync(path.join(src, "b.png"), "x");

  // First round: import, approve, settle
  importBundle("p", src, { id: "round-1" }, root);
  saveBundleDecision("p", "round-1", "A1", { status: "approved" }, root);
  const r1 = settleProject("p", {}, root);
  assert.equal(r1.ok, true);
  assert.equal(r1.bundlesArchived, 1);

  // Second round with SAME bundle id + a resolved text: settle must suffix archive & also settle the text
  importBundle("p", src, { id: "round-1" }, root);
  saveBundleDecision("p", "round-1", "A1", { status: "approved" }, root);
  upsertText("p", { id: "tx-1", title: "Copy", body: "Texto", lifecycleState: "resolved" }, root);
  const r2 = settleProject("p", {}, root);
  assert.equal(r2.ok, true);
  assert.equal(r2.bundlesArchived, 1);
  assert.equal(r2.textsArchived, 1);
  assert.equal(listArchivedBundles("p", root).length, 2);
});

test("creating repo/.studio does not silently hide existing local project data (B2)", t => {
  const { root, repo } = fixture(t);
  createProject({ id: "legacy", repoPath: repo }, root);
  upsertReel("legacy", { id: "r1", title: "Reel Local" }, root);
  upsertText("legacy", { id: "t1", title: "Texto Local", body: "Conteúdo" }, root);
  assert.equal(loadProject("legacy", root).isRepoFirst, false);

  // Agent creates .studio/ inside repo without migrating or setting dataDir
  fs.mkdirSync(path.join(repo, ".studio"), { recursive: true });
  assert.equal(loadProject("legacy", root).isRepoFirst, false);
  assert.equal(listReels("legacy", root).length, 1);
  assert.equal(listTexts("legacy", root).length, 1);
});
