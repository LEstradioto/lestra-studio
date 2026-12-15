import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildStudioUrls } from "../packages/core/storage.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

const projectId = "acme-demo";
const host = "127.0.0.1";

async function checkDemo(origin) {
  async function get(route) {
    const response = await fetch(origin + route);
    assert.equal(response.status, 200, route);
    return response;
  }
  const health = await (await get("/api/health")).json();
  assert.equal(health.ok, true);
  assert.equal(health.projects, 1);
  const state = await (await get("/api/state")).json();
  assert.equal(state.defaultProject, projectId);
  const [project] = state.projects;
  assert.equal(project.id, projectId);
  assert.equal(state.language, "en");
  assert.equal(state.agentCallbackConfigured, false);
  assert.deepEqual(state.hq.companies.map(company => company.id), [projectId]);
  assert.equal((await (await get("/api/system/status")).json()).update.disabled, true);
  assert.equal(project.reels[0].draftReady, true);
  const video = await get(`/media/${projectId}/renders/${project.reels[0].draftVideo}`);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.equal(Buffer.from(await video.arrayBuffer()).toString("ascii", 4, 8), "ftyp");

  const { guideDocs } = await (await get(`/api/projects/${projectId}/guide-docs`)).json();
  assert.deepEqual(guideDocs.filter(doc => doc.content.trim()).map(doc => doc.relPath).sort(), ["DESIGN.md", "STORYBOARD.md", "VOICE.md"]);

  const [bundle] = project.bundles;
  assert.equal(bundle.schemaVersion, 2);
  const { items } = bundle;
  assert.deepEqual(items.map(item => [item.id, item.decision]), [["AC-01", "approved"], ["AC-02", "pending"], ["AC-03", "pending"]]);
  assert.equal(items[0].eval.status, "pass");
  assert.deepEqual(items[1].variants.map(v => v.id), ["A", "B"]);
  const media = `/media/${projectId}/bundles/${bundle.id}/`;
  for (const item of items) {
    const images = new Set([item.beforeImage, item.afterImage, ...(item.variants || []).map(v => v.afterImage)]);
    for (const file of images) {
      const image = await get(media + file);
      const bytes = Buffer.from(await image.arrayBuffer());
      assert.equal(image.headers.get("content-type"), "image/png");
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(bytes.length < 5000, file);
    }
  }
  const preview = await get(media + items[2].previewHtml);
  assert.match(preview.headers.get("content-type"), /^text\/html/);
  const html = await preview.text();
  assert.match(html, /Monthly/);
  assert.match(html, /Annual/);
  assert.deepEqual(project.reels.map(r => [r.id, r.status]), [["reel-launch-hook", "draft"], ["reel-changelog-04", "approved_draft"]]);
  assert.deepEqual(project.texts.map(doc => doc.id), ["landing-hero-copy", "onboarding-email-01"]);
  const [note] = project.annotations;
  const body = project.texts.find(doc => doc.id === note.targetId).body;
  assert.equal(body.slice(note.quote.start, note.quote.end), note.quote.exact);
  console.log("Acme demo PASS · 3 guides, 3 design items, variants A/B, billing preview, 2 reels, 2 texts, 1 anchored note, playable draft, isolated settings.");
}

async function main() {
  const { values } = parseArgs({ options: { check: { type: "boolean" }, port: { type: "string", default: "4216" } } });
  const port = values.check ? 0 : Number(values.port);
  if (!values.check && (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535 || port === 4215)) {
    throw new Error("Use a port between 0 and 65535, excluding the live Studio port 4215.");
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acme-studio-"));
  const projectsDir = path.join(root, "projects");
  let server;
  try {
    const demo = path.join(root, projectId);
    fs.cpSync(new URL("../fixtures/acme-demo/", import.meta.url), demo, { recursive: true });
    const projectDir = path.join(projectsDir, projectId);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "project.json"), JSON.stringify({
      id: projectId,
      name: "Acme Demo",
      repoPath: path.join(demo, "repo"),
      dataDir: ".studio",
      brand: { palette: { primary: "#145b47", ink: "#162c29", paper: "#f7f8f3" } },
      compliance: { forbiddenTerms: ["guaranteed results", "instant 10x"] },
    }, null, 2));

    const settingsPath = path.join(root, "settings.json");
    const config = {
      port, host, defaultProject: projectId, language: "en",
      portfolioPath: path.join(root, "portfolio.json"), disableUpdates: true,
    };
    ({ server } = createStudioServer({ projectsDir, settingsPath, config }));
    server.listen(port, host);
    await once(server, "listening");
    config.port = server.address().port;
    if (values.check) {
      await checkDemo(`http://${host}:${config.port}`);
    } else {
      const { local } = buildStudioUrls({ project: projectId, mode: "design", review: "onboarding-v2", item: "AC-02" }, config);
      const stopped = new Promise(resolve => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      console.log(`Acme Demo · ${local}\nCtrl+C to close and discard this session.`);
      await stopped;
    }
  } finally {
    if (server?.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
