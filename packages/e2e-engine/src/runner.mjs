import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importBundle } from "../../core/bundles.mjs";
import { PROJECTS_DIR, assertSafeSegment, buildStudioUrls, newId, writeJsonAtomic } from "../../core/storage.mjs";
import { compareAriaSnapshots, compareDomSnapshots, compareVisualPair } from "../../visual-engine/src/compare.mjs";
import { directoryReader, readPlaywrightTrace } from "./trace-reader.mjs";

function baselineLookup(trace, dir) {
  if (trace) {
    const steps = new Map(readPlaywrightTrace(trace).steps.map(step => [step.id, step]));
    return id => steps.get(id);
  }
  if (!dir) return () => null;
  const read = directoryReader(dir);
  return id => {
    const imageBuffer = read(id + ".png");
    if (!imageBuffer) return null;
    return {
      id, imageBuffer, imageExt: ".png",
      ariaSnapshot: JSON.parse(read(id + ".aria.json") ?? "null"),
      domSnapshot: JSON.parse(read(id + ".dom.json") ?? "null"),
    };
  };
}

function writeCapture(dir, side, step) {
  if (!step?.imageBuffer?.length) return null;
  const base = side + "/" + step.id;
  const file = base + step.imageExt;
  fs.writeFileSync(path.join(dir, file), step.imageBuffer, { flag: "wx" });
  if (step.ariaSnapshot != null) writeJsonAtomic(path.join(dir, base + ".aria.json"), step.ariaSnapshot);
  if (step.domSnapshot != null) writeJsonAtomic(path.join(dir, base + ".dom.json"), step.domSnapshot);
  return file;
}

function compareStep(dir, before, after) {
  const beforeImage = writeCapture(dir, "antes", before);
  const afterImage = writeCapture(dir, "depois", after);
  const evaluation = { diffPct: null, ariaFindings: [], domFindings: [], captureStatus: "stable" };
  const item = {
    id: after.id, title: after.title, url: after.url, beforeImage, afterImage,
    baselineState: beforeImage ? "existing" : "new", eval: evaluation,
  };
  let byteChanged = false;
  if (!afterImage || (before && !beforeImage)) {
    item.baselineState = "capture_error";
    evaluation.captureStatus = "capture_error";
    evaluation.summary = "Missing journey screenshot";
  } else if (beforeImage) {
    const beforeAria = before.ariaSnapshot, afterAria = after.ariaSnapshot;
    const beforeDom = before.domSnapshot, afterDom = after.domSnapshot;
    if (before.imageExt === ".png" && after.imageExt === ".png") {
      try {
        const cmp = compareVisualPair({
          beforePng: before.imageBuffer, afterPng: after.imageBuffer, beforeAria, afterAria, beforeDom, afterDom,
        });
        evaluation.diffPct = cmp.rawDiffPct;
        evaluation.ariaFindings = cmp.ariaFindings;
        evaluation.domFindings = cmp.domFindings;
        if (cmp.bands) item.bands = cmp.bands;
        if (cmp.diffPngBuffer) {
          item.diffImage = `diffs/${after.id}.png`;
          fs.writeFileSync(path.join(dir, item.diffImage), cmp.diffPngBuffer, { flag: "wx" });
        }
      } catch (error) {
        if (!error.message.startsWith("Invalid PNG")) throw error;
        item.baselineState = "capture_error";
        evaluation.captureStatus = "corrupt_png";
        evaluation.summary = error.message;
      }
    } else {
      // Non-PNG frames remain reviewable without inventing a pixel percentage.
      if (before.imageBuffer.equals(after.imageBuffer)) evaluation.diffPct = 0;
      else byteChanged = true;
      evaluation.ariaFindings = compareAriaSnapshots(beforeAria, afterAria);
      evaluation.domFindings = compareDomSnapshots(beforeDom, afterDom);
    }
  }
  if (after.error) {
    evaluation.summary = after.error;
    if (evaluation.captureStatus === "stable") evaluation.captureStatus = "step_error";
  }
  if (after.error || item.baselineState === "capture_error") evaluation.status = "error";
  return { item, byteChanged };
}

export async function runE2eJourneyCompare({
  tracePath, baselineTracePath = null, baselinesDir = null, projectId = null, bundleId = null,
  importToStudio = false, note = "", outDir = null, rootDir = PROJECTS_DIR,
}) {
  const { flowId, flowTitle, steps } = readPlaywrightTrace(tracePath);
  const baseline = baselineLookup(baselineTracePath, baselinesDir);
  const runId = newId("journey");
  const id = assertSafeSegment(bundleId || runId, "bundleId");
  const dir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), "studio-e2e-"));
  let keep = false;
  try {
    for (const name of ["antes", "depois", "diffs"]) {
      const folder = path.join(dir, name);
      fs.mkdirSync(folder, { recursive: true });
      if (!fs.lstatSync(folder).isDirectory()) throw new Error("Unsafe journey output path");
    }
    let firstDivergentItemId = null;
    const stepCount = steps.length;
    const items = steps.map(step => {
      const { item, byteChanged } = compareStep(dir, baseline(step.id), step);
      const { diffPct, ariaFindings, domFindings } = item.eval;
      const divergent = Boolean(step.error || item.baselineState !== "existing" || byteChanged || diffPct > 0 ||
        [...ariaFindings, ...domFindings].some(f => f.severity !== "low"));
      if (divergent) firstDivergentItemId ??= item.id;
      item.unchanged = !divergent && diffPct === 0;
      item.journey = {
        flowId, flowTitle, stepIndex: step.stepIndex, stepCount, action: step.action,
        stepError: step.error, firstDivergent: firstDivergentItemId === item.id,
      };
      return item;
    });
    const run = { runId, producer: "e2e-engine", producerVersion: "0.1.0", axis: "journey", flowId, stepCount, firstDivergentItemId };
    const bundle = {
      schemaVersion: 2, id, title: flowTitle, source: run.producer, kind: "regression",
      createdAt: new Date().toISOString(), runId, run, items,
    };
    writeJsonAtomic(path.join(dir, "review-bundle.json"), bundle);
    if (importToStudio && projectId) {
      const imported = importBundle(projectId, dir, { bundleId: id, note, kind: bundle.kind }, rootDir);
      const urls = buildStudioUrls({ project: projectId, mode: "design", review: id, item: firstDivergentItemId || items[0].id });
      return {
        ok: true, bundle: { ...imported, run }, counts: imported.counts, firstDivergentItemId,
        outDir: outDir ? dir : imported.dir, urls,
      };
    }
    keep = true;
    return { ok: true, bundle, firstDivergentItemId, outDir: dir, urls: null };
  } finally {
    if (!outDir && !keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}
