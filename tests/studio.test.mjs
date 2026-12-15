import test from "node:test";
import { configureLegacyDecisions } from "./legacy-decisions.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { buildStudioQuery, buildStudioUrls } from "../packages/core/storage.mjs";
import { checkCompliance, createProject, listProjects, loadProject, readProjectStyleGuides, updateProjectStyleGuides } from "../packages/core/projects.mjs";
import {
  archiveBundle,
  cleanupProjectBundles,
  importBundle,
  listArchivedBundles,
  listBundles,
  loadBundle,
  saveBundleDecision,
  setBundleLifecycle,
  unarchiveBundle,
} from "../packages/core/bundles.mjs";
import { listReels, updateReelStatus, upsertReel } from "../packages/core/reels.mjs";
import { addAnnotation, listAnnotations, resolveAnnotation } from "../packages/core/annotations.mjs";
import { cleanupResolvedTexts, listTexts, setTextLifecycle, upsertText } from "../packages/core/texts.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function makeTempProjectsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lestra-studio-test-"));
  fs.mkdirSync(path.join(dir, "_template"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "_template", "project.json"),
    JSON.stringify({ id: "tpl", name: "Template", brand: { palette: { primary: "#c66b3d" } }, compliance: { forbiddenTerms: [], forbiddenPairs: [] } })
  );
  return dir;
}

test("multi-project lifecycle, Compliance Gate, and taste rules", () => {
  const root = makeTempProjectsDir();
  const billing = createProject(
    {
      id: "acme-billing",
      name: "Acme Billing",
      forbiddenTerms: ["guaranteed results", "instant 10x"],
      forbiddenPairs: [["free trial", "lifetime access"]],
    },
    root
  );
  const design = createProject({ id: "northwind-design", name: "Northwind Design" }, root);
  assert.equal(listProjects(root).length, 2);
  assert.equal(billing.id, "acme-billing");
  assert.equal(design.id, "northwind-design");

  const bad1 = checkCompliance(billing, "Instant 10x growth with guaranteed results.");
  assert.equal(bad1.ok, false);
  assert.equal(bad1.violations.length, 2);

  const bad2 = checkCompliance(billing, "Start a free trial and get lifetime access.");
  assert.equal(bad2.ok, false);
  assert.equal(bad2.violations[0].type, "forbidden_pair");

  const good = checkCompliance(billing, "Choose a plan for your team.");
  assert.equal(good.ok, true);

  fs.rmSync(root, { recursive: true, force: true });
});

test("Compliance Gate checks submitted reels, bundle manifests, HTML previews and texts", t => {
  const root = makeTempProjectsDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = createProject({
    id: "acme-billing", name: "Acme Billing", forbiddenTerms: ["guaranteed results", "instant 10x"],
  }, root);
  const src = fs.mkdirSync(path.join(root, "source"), { recursive: true });
  for (const [copy, expected] of [["Guaranteed results", false], ["Instant 10x", false], ["Compare plans", true]]) {
    upsertReel(project.id, { id: "intro", title: "Intro", scenes: [{ headline: copy }] }, root);
    upsertText(project.id, { id: "plans", title: "Pricing", body: copy }, root);
    fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({
      id: "pricing", items: [{ id: "plans", title: copy, previewHtml: "plans.html" }],
    }));
    fs.writeFileSync(path.join(src, "plans.html"), `<button>${copy}</button>`);
    importBundle(project.id, src, {}, root);

    const [reel] = listReels(project.id, root);
    const [doc] = listTexts(project.id, root);
    const [bundle] = listBundles(project.id, root);
    assert.equal(reel.compliance.ok, expected);
    assert.equal(doc.compliance.ok, expected);
    for (const file of ["review-bundle.json", bundle.items[0].previewHtml]) {
      const content = fs.readFileSync(path.join(bundle.dir, file), "utf8");
      assert.equal(checkCompliance(project, content).ok, expected, file);
    }
  }
});

test("Design Carousel bundle supports /design-overhaul contract and 120+ items", t => {
  configureLegacyDecisions(t);
  const root = makeTempProjectsDir();
  createProject({ id: "northwind-design", name: "Northwind Design" }, root);

  const srcBundle = fs.mkdtempSync(path.join(os.tmpdir(), "nw-120-"));
  fs.mkdirSync(path.join(srcBundle, "antes"));
  fs.mkdirSync(path.join(srcBundle, "depois"));
  fs.writeFileSync(path.join(srcBundle, "antes", "a.png"), Buffer.from("png-before"));
  fs.writeFileSync(path.join(srcBundle, "depois", "b.png"), Buffer.from("png-after"));

  const items = Array.from({ length: 120 }, (_, i) => ({
    id: `NW-${String(i + 1).padStart(3, "0")}`,
    surface: i % 3 === 0 ? "Editor 2D" : i % 3 === 1 ? "Painel de Projetos" : "Exportação PDF",
    priority: i < 20 ? "alta" : "media",
    title: `Melhoria UX #${i + 1}`,
    beforeImage: "antes/a.png",
    afterImage: "depois/b.png",
    variants: [
      { id: "A", afterImage: "depois/b.png" },
      { id: "B", afterImage: "depois/b.png" },
    ],
  }));
  fs.writeFileSync(
    path.join(srcBundle, "review-bundle.json"),
    JSON.stringify({
      id: "northwind-ux-120",
      title: "Northwind UX Overhaul (120 itens)",
      items,
      technicalPolish: [{ title: "overflow-x 0px", target: "app.css", effect: "sem scroll horizontal" }],
    })
  );

  const imported = importBundle("northwind-design", srcBundle, {}, root);
  assert.equal(imported.counts.total, 120);
  assert.equal(imported.surfaces.length, 3);
  assert.equal(listBundles("northwind-design", root).length, 1);

  saveBundleDecision("northwind-design", "northwind-ux-120", "NW-001", { status: "approved", variant: "B", comment: "Variante B mais limpa" }, root);
  saveBundleDecision("northwind-design", "northwind-ux-120", "__technical_polish__", { approved: true }, root);

  const reloaded = loadBundle("northwind-design", "northwind-ux-120", root);
  assert.equal(reloaded.counts.approved, 1);
  assert.equal(reloaded.counts.pending, 119);
  assert.equal(reloaded.technicalPolishApproved, true);
  assert.equal(reloaded.items[0].selectedVariant, "B");
  assert.equal(reloaded.items[0].comment, "Variante B mais limpa");

  // Confirm atomic legacy-decisions.json exists on disk
  const decFile = path.join(reloaded.dir, "legacy-decisions.json");
  assert.ok(fs.existsSync(decFile));

  fs.rmSync(srcBundle, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test("Reels, annotations with timestamps/pins, taste promotion, and HTTP API", async () => {
  const root = makeTempProjectsDir();
  createProject({ id: "acme-billing", name: "Acme Billing", forbiddenTerms: ["instant 10x"] }, root);

  const reel = upsertReel("acme-billing", { id: "r1", title: "Plan preview", script: "Compare plans for your team." }, root);
  assert.equal(reel.compliance.ok, true);
  updateReelStatus("acme-billing", "r1", { status: "approved_draft" }, root);
  assert.equal(listReels("acme-billing", root)[0].status, "approved_draft");

  const ann = addAnnotation(
    "acme-billing",
    { targetType: "reel", targetId: "r1", text: "Sempre cortar a intro para 3 segundos", source: "voice", timeSec: 4.5 },
    root
  );
  assert.equal(ann.timeSec, 4.5);
  resolveAnnotation("acme-billing", ann.id, { status: "resolved", promoteToTaste: true }, root);
  assert.ok(loadProject("acme-billing", root).tasteRules.some((r) => r.includes("cortar a intro")));
  assert.equal(listAnnotations("acme-billing", { status: "open" }, root).length, 0);

  // Spin up ephemeral HTTP server and verify /api/health, /api/state, inline state on POST, and live SSE snapshots
  const { server } = createStudioServer({ projectsDir: root, config: { port: 0, basePath: "/apps/lestra-studio", pollIntervalMs: 60 } });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  const sseCtrl = new AbortController();
  try {
    const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(h.ok, true);
    assert.ok(h.uiVersion && h.uiVersion.length >= 8);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/`);
    const html = await htmlRes.text();
    assert.match(html, /window\.__STUDIO_UI_VERSION__=/);

    const st = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/api/state`).then((r) => r.json());
    assert.equal(st.projects.length, 1);
    assert.equal(st.projects[0].reels[0].id, "r1");

    // Open SSE stream and collect live snapshot events
    const sseRes = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/api/events`, { signal: sseCtrl.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const snapshots = [];
    const waitForSnapshots = async (count) => {
      const deadline = Date.now() + 3000;
      while (snapshots.length < count && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (block.includes("event: snapshot")) {
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (line) snapshots.push(JSON.parse(line.slice(6)));
          }
        }
      }
      assert.ok(snapshots.length >= count, `Expected at least ${count} SSE snapshots, got ${snapshots.length}`);
    };

    // 1) Initial hello snapshot
    await waitForSnapshots(1);
    assert.equal(snapshots[0].revision, st.revision);

    // 2) HTTP POST /annotations returns fresh state AND pushes live SSE snapshot
    const postRes = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/api/projects/acme-billing/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetType: "reel", targetId: "r1", text: "Nota de voz ao vivo", source: "voice", timeSec: 2.25 }),
    }).then((r) => r.json());
    assert.equal(postRes.ok, true);
    assert.ok(postRes.state?.revision && postRes.state.revision !== st.revision);
    assert.ok(postRes.state.projects[0].annotations.some((a) => a.text === "Nota de voz ao vivo"));

    await waitForSnapshots(2);
    assert.equal(snapshots[1].revision, postRes.state.revision);
    assert.ok(snapshots[1].projects[0].annotations.some((a) => a.text === "Nota de voz ao vivo"));

    // 3) External disk edit triggers background poller SSE snapshot automatically
    upsertText("acme-billing", { title: "Editado fora do HTTP", body: "poller" }, root);
    await waitForSnapshots(3);
    assert.ok(snapshots[2].projects[0].texts.some((c) => c.title === "Editado fora do HTTP"));

    // 4) Textos + voice annotation anchored to quote with persisted audio + delete cleanup
    const txtRes = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/api/projects/acme-billing/texts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Artigo de teste",
        kind: "article",
        body: "Compare os planos disponíveis para sua equipe.",
      }),
    }).then((r) => r.json());
    assert.equal(txtRes.ok, true);
    assert.equal(txtRes.text.id, "artigo-de-teste");
    assert.equal(txtRes.state.projects[0].texts.length, 2);

    const metaB64 = Buffer.from(
      JSON.stringify({
        targetType: "text_doc",
        targetId: txtRes.text.id,
        durationMs: 1800,
        quote: {
          exact: "planos disponíveis",
          prefix: "Compare os ",
          suffix: " para sua equipe.",
          start: 11,
          end: 29,
        },
      })
    ).toString("base64");
    const voiceRes = await fetch(`http://127.0.0.1:${port}/apps/lestra-studio/api/projects/acme-billing/annotations/voice`, {
      method: "POST",
      headers: { "Content-Type": "audio/mp4", "X-Annotation-Meta": metaB64 },
      body: Buffer.from("fake-m4a-audio-bytes"),
    }).then((r) => r.json());
    assert.equal(voiceRes.ok, true);
    assert.equal(voiceRes.annotation.source, "voice");
    assert.equal(voiceRes.annotation.quote.exact, "planos disponíveis");
    assert.ok(voiceRes.annotation.audioFile.endsWith(".m4a"));

    const audioGet = await fetch(
      `http://127.0.0.1:${port}/apps/lestra-studio/media/acme-billing/annotations-audio/${voiceRes.annotation.audioFile}`
    );
    assert.equal(audioGet.status, 200);
    assert.equal(await audioGet.text(), "fake-m4a-audio-bytes");

    const delRes = await fetch(
      `http://127.0.0.1:${port}/apps/lestra-studio/api/projects/acme-billing/annotations/${voiceRes.annotation.id}`,
      { method: "DELETE", headers: { "Content-Type": "application/json" } }
    ).then((r) => r.json());
    assert.equal(delRes.ok, true);
    const audioAfterDel = await fetch(
      `http://127.0.0.1:${port}/apps/lestra-studio/media/acme-billing/annotations-audio/${voiceRes.annotation.audioFile}`
    );
    assert.equal(audioAfterDel.status, 404);
  } finally {
    sseCtrl.abort();
    await new Promise((res) => server.close(res));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Portable v2 decisions.json, bundle archive/unarchive lifecycle, and HTTP archive API", async t => {
  configureLegacyDecisions(t);
  const root = makeTempProjectsDir();
  createProject({ id: "zeta-app", name: "Zeta App" }, root);
  createProject({ id: "alpha-app", name: "Alpha App" }, root);
  // Generic alphabetical sort without hardcoded project IDs
  assert.deepEqual(
    listProjects(root).map((p) => p.id),
    ["alpha-app", "zeta-app"]
  );

  // v2 bundle defaults to open decisions.json
  const srcV2 = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v2-"));
  fs.mkdirSync(path.join(srcV2, "antes"));
  fs.mkdirSync(path.join(srcV2, "depois"));
  fs.writeFileSync(path.join(srcV2, "antes", "a.png"), Buffer.from("before"));
  fs.writeFileSync(path.join(srcV2, "depois", "b.png"), Buffer.from("after"));
  fs.writeFileSync(
    path.join(srcV2, "review-bundle.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: "hero-eval-v2",
      title: "Hero UX Eval v2",
      items: [{ id: "EV-01", title: "Hero Desktop", beforeImage: "antes/a.png", afterImage: "depois/b.png" }],
    })
  );

  const imported = importBundle("alpha-app", srcV2, {}, root);
  assert.equal(imported.id, "hero-eval-v2");
  assert.ok(fs.existsSync(path.join(imported.dir, "decisions.json")));
  assert.ok(!fs.existsSync(path.join(imported.dir, "legacy-decisions.json")));

  saveBundleDecision("alpha-app", "hero-eval-v2", "EV-01", { status: "approved", comment: "Clean" }, root);
  assert.equal(loadBundle("alpha-app", "hero-eval-v2", root).counts.approved, 1);

  // Archive + listArchived + unarchive via core
  const arch = archiveBundle("alpha-app", "hero-eval-v2", { reason: "100% aprovado" }, root);
  assert.equal(arch.id, "hero-eval-v2");
  assert.equal(listBundles("alpha-app", root).length, 0);
  const archivedList = listArchivedBundles("alpha-app", root);
  assert.equal(archivedList.length, 1);
  assert.equal(archivedList[0].approved, 1);
  assert.equal(archivedList[0].reason, "100% aprovado");

  const restored = unarchiveBundle("alpha-app", "hero-eval-v2", root);
  assert.equal(restored.counts.approved, 1);
  assert.equal(listBundles("alpha-app", root).length, 1);
  assert.equal(listArchivedBundles("alpha-app", root).length, 0);

  // Archive + unarchive via HTTP API
  const { server } = createStudioServer({ projectsDir: root, config: { port: 0, basePath: "" } });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  try {
    const aRes = await fetch(`http://127.0.0.1:${port}/api/projects/alpha-app/bundles/hero-eval-v2/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "archived via api" }),
    }).then((r) => r.json());
    assert.equal(aRes.ok, true);
    assert.equal(aRes.state.projects[0].bundles.length, 0);

    const listRes = await fetch(`http://127.0.0.1:${port}/api/projects/alpha-app/bundles/archived`).then((r) => r.json());
    assert.equal(listRes.ok, true);
    assert.equal(listRes.archived.length, 1);

    const uRes = await fetch(`http://127.0.0.1:${port}/api/projects/alpha-app/bundles/hero-eval-v2/unarchive`, {
      method: "POST", headers: { "Content-Type": "application/json" },
    }).then((r) => r.json());
    assert.equal(uRes.ok, true);
    assert.equal(uRes.state.projects[0].bundles.length, 1);
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(srcV2, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Deep-link URL builder generates exact Mac and public URLs and infers modes", () => {
  assert.equal(
    buildStudioQuery({ project: "acme", review: "wave-2", item: "W2-04", drawer: true }),
    "?project=acme&mode=design&review=wave-2&item=W2-04&drawer=1"
  );
  assert.equal(
    buildStudioQuery({ project: "acme", reel: "reel-1" }),
    "?project=acme&mode=reels&reel=reel-1"
  );
  assert.equal(
    buildStudioQuery({ project: "acme", text: "text:copy-1" }),
    "?project=acme&mode=texts&text=text%3Acopy-1"
  );

  const urls = buildStudioUrls(
    { project: "acme", mode: "design", review: "wave-2", item: "W2-04" },
    { host: "127.0.0.1", port: 4215, publicUrl: "https://studio.example.com/apps/lestra-studio/" }
  );
  assert.equal(urls.local, "http://127.0.0.1:4215/?project=acme&mode=design&review=wave-2&item=W2-04");
  assert.equal(urls.public, "https://studio.example.com/apps/lestra-studio/?project=acme&mode=design&review=wave-2&item=W2-04");

  const localOnly = buildStudioUrls({ project: "acme", mode: "brand" }, { host: "127.0.0.1", port: 4215, publicUrl: "" });
  assert.equal(localOnly.local, "http://127.0.0.1:4215/?project=acme&mode=guide");
  assert.equal("public" in localOnly, false);
});

test("hybrid style guides, lifecycle cleanup and legacy agent callback settings", async () => {
  const root = makeTempProjectsDir();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-repo-guides-"));
  fs.mkdirSync(path.join(repoDir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "docs", "voice.md"), "# Brand Voice\nDirect, calm, evidence-first.\n", "utf8");

  createProject({ id: "acme", name: "Acme", repoPath: repoDir, styleGuides: ["docs/voice.md"] }, root);
  const loaded = loadProject("acme", root);
  assert.equal(loaded.styleGuides.length, 1);
  assert.equal(loaded.styleGuides[0].exists, true);
  assert.equal(loaded.styleGuides[0].label, "voice.md");

  const fullGuides = readProjectStyleGuides("acme", root);
  assert.ok(fullGuides[0].content.includes("evidence-first"));

  // Create two bundles: one resolved (eligible for cleanup), one open (MUST stay untouched!)
  const makeSrc = (id) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `studio-lc-${id}-`));
    fs.mkdirSync(path.join(d, "antes"));
    fs.mkdirSync(path.join(d, "depois"));
    fs.writeFileSync(path.join(d, "antes", "1.png"), Buffer.alloc(4096, 1));
    fs.writeFileSync(path.join(d, "depois", "1.png"), Buffer.alloc(4096, 2));
    fs.writeFileSync(path.join(d, "review-bundle.json"), JSON.stringify({
      schemaVersion: 2,
      id,
      title: `Rev ${id}`,
      items: [{ id: "I-1", title: "Screen 1", beforeImage: "antes/1.png", afterImage: "depois/1.png" }],
    }));
    return d;
  };
  const srcOpen = makeSrc("rev-open");
  const srcDone = makeSrc("rev-done");

  importBundle("acme", srcOpen, { sourceThreadId: "thread-123" }, root);
  importBundle("acme", srcDone, { sourceThreadId: "thread-456" }, root);
  setBundleLifecycle("acme", "rev-done", { state: "resolved" }, root);

  // Two texts: one open, one resolved
  upsertText("acme", { id: "copy-open", title: "Copy Aberta", body: "Texto aberto", sourceThreadId: "thread-txt" }, root);
  upsertText("acme", { id: "copy-done", title: "Copy Resolvida", body: "Texto resolvido" }, root);
  setTextLifecycle("acme", "copy-done", { state: "resolved" }, root);

  // Dry-run cleanup reports rev-done + copy-done without mutating anything
  const dryB = cleanupProjectBundles("acme", { dryRun: true }, root);
  assert.equal(dryB.archivedBundles.length, 1);
  assert.equal(dryB.archivedBundles[0].id, "rev-done");
  assert.ok(dryB.freedBytes >= 8192);
  assert.equal(listBundles("acme", root).length, 2);

  // Apply cleanup: archives ONLY rev-done & purges its heavy media, preserves rev-open, taste-rules, project.json, styleGuides!
  const realB = cleanupProjectBundles("acme", { dryRun: false }, root);
  const realT = cleanupResolvedTexts("acme", { dryRun: false }, root);
  assert.equal(realB.archivedBundles.length, 1);
  assert.equal(realT.archivedTexts.length, 1);
  assert.deepEqual(listBundles("acme", root).map((b) => b.id), ["rev-open"]);
  assert.deepEqual(listTexts("acme", root).map((t) => t.id), ["copy-open"]);
  const archInfo = listArchivedBundles("acme", root).find((a) => a.id === "rev-done");
  assert.ok(archInfo);
  assert.equal(fs.existsSync(path.join(archInfo.dir, "antes")), false, "Heavy media dir purged in archive");
  assert.equal(fs.existsSync(path.join(archInfo.dir, "decisions.json")), true, "Audit decisions.json preserved");
  assert.equal(fs.existsSync(path.join(archInfo.dir, "_lifecycle.json")), true, "Audit _lifecycle.json preserved");
  assert.equal(fs.existsSync(path.join(root, "acme", "taste-rules.md")), true);
  assert.equal(fs.existsSync(path.join(root, "acme", "project.json")), true);

  // Opt-in notify-agent webhook + style-guides HTTP API
  const received = [];
  const webhookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ auth: req.headers.authorization || "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => webhookServer.listen(0, "127.0.0.1", r));
  const whPort = webhookServer.address().port;

  const { server } = createStudioServer({
    projectsDir: root,
    config: { port: 0, basePath: "", t3CallbackUrl: `http://127.0.0.1:${whPort}/hook`, t3CallbackToken: "secret-tok" },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const sgGet = await fetch(`http://127.0.0.1:${port}/api/projects/acme/style-guides`).then((r) => r.json());
    assert.equal(sgGet.ok, true);
    assert.equal(sgGet.styleGuides.length, 1);

    const sgPut = await fetch(`http://127.0.0.1:${port}/api/projects/acme/style-guides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ styleGuides: ["docs/voice.md", "docs/missing.md"] }),
    }).then((r) => r.json());
    assert.equal(sgPut.ok, true);
    assert.equal(sgPut.styleGuides.length, 2);

    const notifyRes = await fetch(`http://127.0.0.1:${port}/api/projects/acme/notify-agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "design", reviewId: "rev-open", targetId: "I-1" }),
    }).then((r) => r.json());
    assert.equal(notifyRes.ok, true);
    assert.equal(notifyRes.delivered, true);
    assert.equal(notifyRes.transport, "webhook");
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, "Bearer secret-tok");
    assert.equal(received[0].body.sourceThreadId, "thread-123");
    assert.ok(received[0].body.urls.local.includes("review=rev-open"));
    assert.equal(loadBundle("acme", "rev-open", root).lifecycle.state, "submitted");
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => webhookServer.close(r));
    fs.rmSync(srcOpen, { recursive: true, force: true });
    fs.rmSync(srcDone, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Interactive HTML preview (previewHtml/previewUrl) normalizes safely and serves bundle HTML", async () => {
  const root = makeTempProjectsDir();
  createProject({ id: "proto", name: "Proto" }, root);
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-proto-"));
  fs.mkdirSync(path.join(src, "previews"));
  fs.writeFileSync(path.join(src, "previews", "a.html"), "<!doctype html><button id='go'>Click A</button>", "utf8");
  fs.writeFileSync(path.join(src, "previews", "b.html"), "<!doctype html><button id='go'>Click B</button>", "utf8");
  fs.writeFileSync(
    path.join(src, "review-bundle.json"),
    JSON.stringify({
      schemaVersion: 2,
      id: "interactive-arena",
      title: "Interactive Arena",
      items: [
        {
          id: "P-1",
          title: "Drawer Flow",
          previewUrl: "javascript:alert(1)",
          variants: [
            { id: "A", label: "Tabs", previewHtml: "previews/a.html" },
            { id: "B", label: "Drawer", previewHtml: "previews/b.html" },
          ],
        },
      ],
    })
  );
  const imported = importBundle("proto", src, {}, root);
  assert.equal(imported.items[0].previewUrl, undefined, "Unsafe javascript: URL must be stripped");
  assert.equal(imported.items[0].variants[0].previewHtml, "previews/a.html");
  assert.equal(imported.items[0].variants[1].previewHtml, "previews/b.html");

  const { server } = createStudioServer({ projectsDir: root, config: { port: 0, basePath: "" } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/media/proto/bundles/interactive-arena/previews/a.html`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get("content-type").includes("text/html"));
    assert.ok((await htmlRes.text()).includes("Click A"));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Annotations live-note contract: idempotent client id POST and PATCH text without resolving", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lestra-live-notes-"));
  try {
    createProject({ id: "live-notes", name: "Live Notes" }, root);
    const a1 = addAnnotation("live-notes", { id: "ann-client-1", targetType: "reel", targetId: "r1", text: "Primeira versão", timeSec: 12.4 }, root);
    assert.equal(a1.id, "ann-client-1");
    assert.equal(a1.status, "open");
    // Repeated POST with same client id updates in place (zero duplicate rows)
    const a2 = addAnnotation("live-notes", { id: "ann-client-1", targetType: "reel", targetId: "r1", text: "Segunda versão", timeSec: 12.4 }, root);
    assert.equal(a2.id, "ann-client-1");
    assert.equal(a2.text, "Segunda versão");
    assert.equal(listAnnotations("live-notes", {}, root).length, 1);
    // PATCH with text edits text while keeping status open
    const edited = resolveAnnotation("live-notes", "ann-client-1", { text: "Terceira versão" }, root);
    assert.equal(edited.text, "Terceira versão");
    assert.equal(edited.status, "open");
    // PATCH without text still resolves as before
    const done = resolveAnnotation("live-notes", "ann-client-1", {}, root);
    assert.equal(done.status, "resolved");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
