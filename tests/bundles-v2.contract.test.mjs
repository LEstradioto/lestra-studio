import test from "node:test";
import { configureLegacyDecisions } from "./legacy-decisions.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createProject } from "../packages/core/projects.mjs";
import { importBundle, loadBundle, readBundleDecisions, saveBundleDecision } from "../packages/core/bundles.mjs";
import { settleProject } from "../packages/core/settle.mjs";
import { checkOssBoundary } from "../scripts/check-oss-boundary.mjs";

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v2-bundles-"));
  fs.mkdirSync(path.join(dir, "_template"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "_template", "project.json"),
    JSON.stringify({ id: "tpl", name: "Template", brand: { palette: { primary: "#2563eb" } }, compliance: { forbiddenTerms: [], forbiddenPairs: [] } })
  );
  return dir;
}

test("legacy decisions are opt-in for imports, writes and settlement", t => {
  configureLegacyDecisions(t, null);
  const root = makeTempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  createProject({ id: "demo" }, root);
  const src = fs.mkdirSync(path.join(root, "source"), { recursive: true });
  fs.writeFileSync(path.join(src, "review-bundle.json"), JSON.stringify({
    id: "home", source: "design-overhaul", mirrorLegacyDecisions: true, items: [{ id: "hero" }],
  }));
  const { dir } = importBundle("demo", src, {}, root);
  const sidecar = path.join(dir, "legacy-decisions.json");
  assert.equal(fs.existsSync(sidecar), false);
  const extra = JSON.stringify({ decisions: { hero: { status: "needs_changes", updatedAt: "2099-01-01" } } });
  fs.writeFileSync(sidecar, extra);
  saveBundleDecision("demo", "home", "hero", { status: "approved" }, root);
  assert.equal(fs.readFileSync(sidecar, "utf8"), extra);
  assert.equal(readBundleDecisions(dir).decisions.hero.status, "approved");
  assert.equal(settleProject("demo", { dryRun: true }, root).bundlesArchived, 1);
  process.env.STUDIO_LEGACY_DECISIONS_FILE = "legacy-decisions.json";
  assert.equal(settleProject("demo", {}, root).bundlesArchived, 0);
  assert.equal(readBundleDecisions(dir).decisions.hero.status, "needs_changes");
});

test("legacy decisions cannot alias bundle state or escape the bundle directory", t => {
  configureLegacyDecisions(t);
  for (const name of ["../other.json", "sub/file.json", "sub\\file.json", "x.txt", "decisions.json",
    "Decisions.json", "review-bundle.json", "_lifecycle.json", "_rounds.json", "_archived.json"]) {
    process.env.STUDIO_LEGACY_DECISIONS_FILE = name;
    assert.throws(() => readBundleDecisions("."), /Invalid STUDIO_LEGACY_DECISIONS_FILE/);
  }
});

test("ReviewBundleV2 preserves 100% v1 compatibility and defaults", t => {
  configureLegacyDecisions(t);
  const root = makeTempRoot();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v1-src-"));
  try {
    createProject({ id: "demo-app", name: "Demo App" }, root);
    fs.mkdirSync(path.join(src, "antes"));
    fs.mkdirSync(path.join(src, "depois"));
    fs.writeFileSync(path.join(src, "antes", "home.png"), Buffer.from("before-v1"));
    fs.writeFileSync(path.join(src, "depois", "home.png"), Buffer.from("after-v1"));
    fs.writeFileSync(
      path.join(src, "review-bundle.json"),
      JSON.stringify({
        id: "legacy-overhaul",
        title: "Legacy Overhaul",
        items: [
          {
            id: "L-01",
            title: "Home",
            category: "Landing",
            beforeImage: "antes/home.png",
            afterImage: "depois/home.png",
          },
        ],
      })
    );

    const imported = importBundle("demo-app", src, {}, root);
    assert.equal(imported.schemaVersion, 1);
    assert.deepEqual(imported.chromeGroups, []);
    assert.equal(imported.items[0].surface, "Landing");
    assert.equal(imported.items[0].decision, "pending");
    // Open contract decisions.json + legacy mirror legacy-decisions.json are both kept synced on v1
    assert.ok(fs.existsSync(path.join(imported.dir, "legacy-decisions.json")));
    assert.ok(fs.existsSync(path.join(imported.dir, "decisions.json")));

    // Saving on v1 bundle keeps both legacy-decisions.json and decisions.json synced
    saveBundleDecision("demo-app", "legacy-overhaul", "L-01", { status: "approved", comment: "v1 ok" }, root);
    const reloaded = loadBundle("demo-app", "legacy-overhaul", root);
    assert.equal(reloaded.counts.approved, 1);
    assert.equal(reloaded.items[0].comment, "v1 ok");

    const legacyRaw = JSON.parse(fs.readFileSync(path.join(reloaded.dir, "legacy-decisions.json"), "utf8"));
    const openRaw = JSON.parse(fs.readFileSync(path.join(reloaded.dir, "decisions.json"), "utf8"));
    assert.equal(legacyRaw.decisions["L-01"].status, "approved");
    assert.equal(openRaw.decisions["L-01"].status, "approved");
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ReviewBundleV2 normalizes all v2 bundle-level and item-level fields", () => {
  const root = makeTempRoot();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v2-src-"));
  try {
    createProject({ id: "acme-ui", name: "Acme UI" }, root);
    fs.mkdirSync(path.join(src, "antes"));
    fs.mkdirSync(path.join(src, "depois"));
    fs.writeFileSync(path.join(src, "antes", "pricing.png"), Buffer.from("b"));
    fs.writeFileSync(path.join(src, "depois", "pricing-a.png"), Buffer.from("a"));
    fs.writeFileSync(path.join(src, "depois", "pricing-b.png"), Buffer.from("b2"));

    fs.writeFileSync(
      path.join(src, "review-bundle.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "ux-eval-v2",
        title: "Pricing & Flow Eval",
        source: "ux-evals",
        chromeGroups: [
          {
            id: "hdr-nav-1",
            label: "Global Header (+1 link)",
            landmarks: ["header"],
            itemIds: ["IT-01"],
          },
        ],
        evalSummary: {
          compositeScore: 0.91,
          verdict: "warn",
          smartPassCount: 10,
          blockerCount: 1,
        },
        viewports: [
          { label: "desktop", w: 1440, h: 900, dpr: 2 },
          { label: "mobile", w: 390, h: 844, dpr: 3 },
        ],
        items: [
          {
            id: "IT-01",
            title: "Pricing Page",
            surface: "Marketing",
            beforeImage: "antes/pricing.png",
            afterImage: "depois/pricing-a.png",
            dimensions: {
              before: { width: 1440, height: 4000 },
              after: { w: 1440, h: 4048, dpr: 2 },
            },
            chromeGroupId: "hdr-nav-1",
            triagePriority: "critical",
            eval: {
              diffPct: 1.42,
              status: "warn",
              summary: "Banner added +48px above pricing cards",
              rubrics: [{ name: "hierarchy", score: 0.95 }],
              boxes: [{ x: 0, y: 800, w: 1440, h: 48, label: "+48px banner" }],
              provider: "deterministic+vlm",
            },
            bands: {
              version: 1,
              heightA: 4000,
              heightB: 4048,
              totalDeltaY: 48,
              matchedRatio: 0.988,
              bands: [{ type: "matched", yA: 0, hA: 800, yB: 0, hB: 800, dy: 0, score: 1 }],
              markers: [{ yA: 800, yB: 800, deltaY: 48, label: "+48px" }],
            },
            videoDiff: {
              alignStrategy: "dtw-luma",
              sampleFps: 15,
              maxDeltaScore: 0.08,
              keyframes: [{ index: 0, beforeTimeMs: 0, afterTimeMs: 0, deltaScore: 0.01 }],
            },
            variants: [
              {
                id: "A",
                label: "Editorial",
                afterImage: "depois/pricing-a.png",
                dimensions: { w: 1440, h: 4048 },
                eval: { diffPct: 1.42, status: "warn", summary: "Variant A", rubrics: [], boxes: [], provider: "local" },
                bands: { version: 1, heightA: 4000, heightB: 4048, totalDeltaY: 48, matchedRatio: 0.988, bands: [], markers: [] },
              },
              {
                id: "B",
                label: "Compact",
                afterImage: "depois/pricing-b.png",
                dimensions: { width: 1440, height: 3980 },
              },
            ],
          },
        ],
      })
    );

    const bundle = importBundle("acme-ui", src, {}, root);
    assert.equal(bundle.schemaVersion, 2);
    assert.equal(bundle.chromeGroups.length, 1);
    assert.equal(bundle.chromeGroups[0].id, "hdr-nav-1");
    assert.equal(bundle.evalSummary.compositeScore, 0.91);
    assert.equal(bundle.viewports.length, 2);

    const item = bundle.items[0];
    assert.deepEqual(item.dimensions, {
      before: { w: 1440, h: 4000 },
      after: { w: 1440, h: 4048, dpr: 2 },
    });
    assert.equal(item.chromeGroupId, "hdr-nav-1");
    assert.equal(item.triagePriority, "critical");
    assert.equal(item.eval.diffPct, 1.42);
    assert.equal(item.eval.status, "warn");
    assert.equal(item.eval.summary, "Banner added +48px above pricing cards");
    assert.equal(item.eval.rubrics.length, 1);
    assert.equal(item.eval.boxes.length, 1);
    assert.equal(item.eval.provider, "deterministic+vlm");
    assert.equal(item.bands.totalDeltaY, 48);
    assert.equal(item.bands.markers[0].label, "+48px");
    assert.equal(item.videoDiff.alignStrategy, "dtw-luma");
    assert.equal(item.variants.length, 2);
    assert.equal(item.variants[0].label, "Editorial");
    assert.deepEqual(item.variants[0].dimensions, { w: 1440, h: 4048 });
    assert.equal(item.variants[0].eval.provider, "local");
    assert.equal(item.variants[0].bands.totalDeltaY, 48);
    assert.deepEqual(item.variants[1].dimensions, { w: 1440, h: 3980 });
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Dual decision mirror writes decisions.json on v2 and mirrors to legacy-decisions.json only when present", t => {
  configureLegacyDecisions(t);
  const root = makeTempRoot();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-dual-"));
  try {
    createProject({ id: "dual-app", name: "Dual App" }, root);
    fs.writeFileSync(
      path.join(src, "review-bundle.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "dual-check",
        title: "Dual Check",
        items: [
          { id: "D-1", title: "Screen 1" },
          { id: "D-2", title: "Screen 2" },
        ],
      })
    );

    const b = importBundle("dual-app", src, {}, root);
    const openPath = path.join(b.dir, "decisions.json");
    const legacyPath = path.join(b.dir, "legacy-decisions.json");

    // Initially v2 has only decisions.json
    assert.ok(fs.existsSync(openPath));
    assert.ok(!fs.existsSync(legacyPath));

    saveBundleDecision("dual-app", "dual-check", "D-1", { status: "approved", comment: "open only" }, root);
    assert.ok(fs.existsSync(openPath));
    assert.ok(!fs.existsSync(legacyPath), "Must NOT create legacy file when absent on v2");

    // Simulate a pre-existing legacy file on disk (e.g. mixed legacy workflow) with a fresher D-2 decision
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        updatedAt: "2099-01-01T00:00:00.000Z",
        technicalPolishApproved: false,
        decisions: {
          "D-1": { status: "pending", variant: "A", comment: "stale", updatedAt: "2020-01-01T00:00:00.000Z" },
          "D-2": { status: "needs_changes", variant: "A", comment: "from legacy", updatedAt: "2099-01-01T00:00:00.000Z" },
        },
      })
    );

    // Merged read chooses fresher timestamp per item
    const merged = readBundleDecisions(b.dir);
    assert.equal(merged.decisions["D-1"].status, "approved");
    assert.equal(merged.decisions["D-2"].status, "needs_changes");
    assert.equal(merged.decisions["D-2"].comment, "from legacy");

    // Subsequent save writes decisions.json AND mirrors to existing legacy file
    saveBundleDecision("dual-app", "dual-check", "D-2", { status: "approved", comment: "fixed" }, root);
    const openAfter = JSON.parse(fs.readFileSync(openPath, "utf8"));
    const legacyAfter = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    assert.equal(openAfter.decisions["D-2"].status, "approved");
    assert.equal(legacyAfter.decisions["D-2"].status, "approved");
    assert.equal(legacyAfter.decisions["D-1"].status, "approved");
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("loadBundle v2 performance on 120 rich items stays well under 50ms", () => {
  const root = makeTempRoot();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-perf-120-"));
  try {
    createProject({ id: "perf-app", name: "Perf App" }, root);
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: `ITEM-${String(i + 1).padStart(3, "0")}`,
      title: `Screen #${i + 1}`,
      surface: i % 4 === 0 ? "Home" : i % 4 === 1 ? "Catalog" : i % 4 === 2 ? "Editor" : "Export",
      priority: i < 15 ? "alta" : "media",
      beforeImage: `antes/s-${i}.png`,
      afterImage: `depois/s-${i}-a.png`,
      dimensions: { before: { w: 1440, h: 4000 }, after: { w: 1440, h: 4048 } },
      chromeGroupId: i % 5 === 0 ? "hdr-1" : undefined,
      triagePriority: i < 10 ? "critical" : i < 40 ? "review" : "auto_pass",
      eval: {
        diffPct: Number(((i % 10) * 0.25).toFixed(2)),
        status: i < 10 ? "fail" : i < 40 ? "warn" : "pass",
        summary: `Eval summary #${i + 1}`,
        rubrics: [{ name: "spacing", score: 0.92 }],
        boxes: [{ x: 0, y: 400, w: 1440, h: 48 }],
        provider: "deterministic",
      },
      bands: {
        version: 1,
        heightA: 4000,
        heightB: 4048,
        totalDeltaY: 48,
        matchedRatio: 0.988,
        bands: [
          { type: "matched", yA: 0, hA: 800, yB: 0, hB: 800, dy: 0, score: 1 },
          { type: "inserted", yA: 800, hA: 0, yB: 800, hB: 48, dy: 0, score: 0 },
          { type: "matched", yA: 800, hA: 3200, yB: 848, hB: 3200, dy: 48, score: 1 },
        ],
        markers: [{ yA: 800, yB: 800, deltaY: 48, label: "+48px" }],
      },
      variants: [
        { id: "A", label: "Baseline", afterImage: `depois/s-${i}-a.png`, dimensions: { w: 1440, h: 4048 } },
        { id: "B", label: "Dense", afterImage: `depois/s-${i}-b.png`, dimensions: { w: 1440, h: 3960 } },
      ],
    }));

    fs.writeFileSync(
      path.join(src, "review-bundle.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "scale-120",
        title: "120-item v2 benchmark",
        chromeGroups: [{ id: "hdr-1", label: "Global Header", itemIds: ["ITEM-001"] }],
        evalSummary: { compositeScore: 0.93, verdict: "pass", smartPassCount: 80, blockerCount: 10 },
        items,
      })
    );

    importBundle("perf-app", src, {}, root);

    // Warm up once, then measure average over 5 hot loads
    loadBundle("perf-app", "scale-120", root);
    const runs = 5;
    const t0 = performance.now();
    let loaded = null;
    for (let r = 0; r < runs; r++) {
      loaded = loadBundle("perf-app", "scale-120", root);
    }
    const avgMs = (performance.now() - t0) / runs;
    console.log(`[bench] loadBundle(120 v2 items): ${avgMs.toFixed(2)} ms avg (${runs} runs)`);

    assert.equal(loaded.counts.total, 120);
    assert.equal(loaded.schemaVersion, 2);
    assert.equal(loaded.surfaces.length, 4);
    assert.ok(avgMs < 50, `Expected loadBundle(120 items) < 50ms, got ${avgMs.toFixed(2)}ms`);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("OSS packages load video-engine dynamically while tests and the engine can import it directly", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oss-guard-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const code = [
    '// import "../video-engine/comment.mjs";',
    'const renderer = await import("../video-engine/render.mjs");',
    'import {\n  render,\n} from "../video-engine/render.mjs";',
    'import\n  "../video-engine/side-effect.mjs";',
  ].join("\n");
  for (const dir of ["packages/core", "packages/video-engine", "tests"]) {
    fs.mkdirSync(path.join(tmp, dir), { recursive: true });
    fs.writeFileSync(path.join(tmp, dir, "example.mjs"), code);
  }
  const result = checkOssBoundary({ rootDir: tmp });
  assert.deepEqual(result.violations.map(v => [v.file, v.line, v.rule]), [
    ["packages/core/example.mjs", 3, "static-private-video-engine-import"],
    ["packages/core/example.mjs", 6, "static-private-video-engine-import"],
  ]);
});

test("ReviewBundleV2 enforces variant validation, design-overhaul mirroring, independent technicalPolishUpdatedAt, and status sanitization", t => {
  configureLegacyDecisions(t);
  const root = makeTempRoot();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "studio-v2-guard-"));
  try {
    createProject({ id: "guard-app", name: "Guard App" }, root);
    fs.writeFileSync(
      path.join(src, "review-bundle.json"),
      JSON.stringify({
        schemaVersion: 2,
        id: "overhaul-v2",
        title: "Overhaul v2",
        source: "design-overhaul",
        items: [
          {
            id: "H-01",
            title: "Home",
            beforeImage: "a.png",
            variants: [
              { id: "A", afterImage: "a1.png" },
              { id: "C", afterImage: "c1.png" },
            ],
          },
          { id: "H-02", title: "Account", beforeImage: "a.png", afterImage: "b.png" },
        ],
      })
    );
    const imported = importBundle("guard-app", src, {}, root);
    // v2 with source=design-overhaul must mirror both decisions.json and legacy-decisions.json
    assert.ok(fs.existsSync(path.join(imported.dir, "decisions.json")));
    assert.ok(fs.existsSync(path.join(imported.dir, "legacy-decisions.json")));

    // Reject nonexistent variant B and reject 'before', and on item without variants reject 'Z'
    assert.throws(() => saveBundleDecision("guard-app", "overhaul-v2", "H-01", { status: "approved", variant: "B" }, root), /Invalid variant/);
    assert.throws(() => saveBundleDecision("guard-app", "overhaul-v2", "H-01", { status: "approved", variant: "before" }, root), /non-variant/);
    assert.throws(() => saveBundleDecision("guard-app", "overhaul-v2", "H-02", { status: "approved", variant: "Z" }, root), /Invalid variant/);

    // Approve valid variant C
    saveBundleDecision("guard-app", "overhaul-v2", "H-01", { status: "approved", variant: "C" }, root);
    assert.equal(loadBundle("guard-app", "overhaul-v2", root).items[0].selectedVariant, "C");

    // Approve technicalPolish in legacy file, then edit H-02 in open file -> technicalPolish must NOT roll back!
    const legacyPath = path.join(imported.dir, "legacy-decisions.json");
    const openPath = path.join(imported.dir, "decisions.json");
    const leg = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    leg.technicalPolishApproved = true;
    leg.technicalPolishUpdatedAt = "2026-12-08T01:00:00.000Z";
    leg.updatedAt = "2026-12-08T01:00:00.000Z";
    fs.writeFileSync(legacyPath, JSON.stringify(leg));

    const opn = JSON.parse(fs.readFileSync(openPath, "utf8"));
    delete opn.technicalPolishUpdatedAt; // simulate old decisions.json without explicit polish timestamp
    opn.updatedAt = "2026-12-08T02:00:00.000Z";
    opn.decisions["H-02"] = { status: "<img onerror=alert(1)>", variant: "A", comment: "", updatedAt: "2026-12-08T02:00:00.000Z" };
    fs.writeFileSync(openPath, JSON.stringify(opn));

    const merged = loadBundle("guard-app", "overhaul-v2", root);
    assert.equal(merged.technicalPolishApproved, true);
    assert.equal(merged.items[1].decision, "pending"); // Invalid disk status sanitized
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
