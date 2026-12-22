#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { STUDIO_ROOT, assertSafeSegment, buildStudioUrls, ensureDir, loadStudioConfig, resolveInside } from "../packages/core/storage.mjs";
import { createProject, listProjects, loadProject, projectDataDir, updateProjectStyleGuides, updateProjectThread } from "../packages/core/projects.mjs";
import { resolveProjectThread } from "../packages/core/portfolio.mjs";
import { copyRenderVideo, listReels, resolveRenderFile, safeRenderRel, upsertReel, withReelRenderNote } from "../packages/core/reels.mjs";
import {
  archiveBundle,
  cleanupProjectBundles,
  importBundle,
  listArchivedBundles,
  listBundles,
  setBundleLifecycle,
  unarchiveBundle,
} from "../packages/core/bundles.mjs";
import { mergeAgentAssessment } from "../packages/core/bundles-schema.mjs";
import { getProjectHistory } from "../packages/core/history.mjs";
import { listAnnotations, resolveAnnotation, resolveAnnotationFrameFile } from "../packages/core/annotations.mjs";
import { readFeedbackTurns } from "../packages/core/feedback-turns.mjs";
import { commitGlobalFeedbackTurn } from "../packages/server/feedback-ready.mjs";
import { batchDecisions, feedbackRevision } from "../packages/core/feedback.mjs";
import { recordingFeedback } from "../packages/core/recordings.mjs";
import { settleProject } from "../packages/core/settle.mjs";
import { cleanupResolvedTexts, listTexts, setTextLifecycle } from "../packages/core/texts.mjs";

const journeyUsage = 'lestra-studio e2e import --project <id> --trace <trace.zip|dir> [--baseline <prev.zip|dir>] [--baselines <dir>] [--id <bundleId>] [--note "<what changed>"] [--json]';
const videoDiffUsage = "lestra-studio video-diff --project <id> --reel <reelId> [--before <mp4>] [--after <mp4>] [--fps <n>] [--json]";

function printComparison(payload, summary) {
  if (flags.json) return console.log(JSON.stringify(payload, null, 2));
  console.log(summary);
  console.log("Local:  " + payload.urls.local);
  if (payload.urls.public) console.log("Public: " + payload.urls.public);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function assessmentFlags() {
  const file = flags["assessment-file"], summary = flags.assessment;
  if (file === undefined && summary === undefined) return;
  if (file === true || summary === true) throw new Error("Expected assessment text or a JSON file path");
  const assessment = file ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  if (!assessment || typeof assessment !== "object" || Array.isArray(assessment)) throw new Error("Invalid assessment file");
  if (summary !== undefined) assessment.summary = summary;
  return mergeAgentAssessment(null, assessment);
}

function submitBundle() {
  const projectId = flags.project;
  const dir = flags.dir || pos[1];
  if (!projectId || !dir) throw new Error(`Usage: lestra-studio ${cmd} --project <id> --dir <directory> [--id <bundleId>]`);
  const bundle = importBundle(projectId, dir, {
    kind: flags.kind,
    agentAssessment: assessmentFlags(),
    bundleId: flags.id,
    note: typeof flags.note === "string" ? flags.note : "",
    sourceThreadId: flags.thread || "",
    callbackUrl: flags.callback || "",
    contextDigest: flags.context || "",
  });
  const firstItem = bundle.items?.[0]?.id || "";
  console.log(JSON.stringify({
    ok: true,
    projectId,
    bundleId: bundle.id,
    items: bundle.counts.total,
    lifecycle: bundle.lifecycle,
    urls: buildStudioUrls({ project: projectId, mode: "design", review: bundle.id, item: firstItem }),
  }, null, 2));
}

function bundleFeedback(bundle) {
  const { id, title, kind, runId, run, counts, technicalPolishApproved } = bundle;
  const decided = bundle.items.filter(i => i.decision !== "pending" || i.comment || i.staleDecision ||
    (i.arena && (i.arena.eliminated.length || i.arena.favorite || i.arena.noneChosen))).map(i => {
    const decisionValid = !i.staleDecision && i.decision !== "pending" && i.decisionHash === i.pairHash;
    const baselinePromotionEligible = kind === "regression" && i.decision === "approved" && decisionValid && !i.unread &&
      !["capture_error", "missing"].includes(i.baselineState) && run?.axis !== "cross_browser";
    return {
      id: i.id, title: i.title, decision: i.decision, variant: i.selectedVariant, comment: i.comment,
      pairHash: i.pairHash, round: i.round, decisionHash: i.decisionHash, decisionValid,
      staleDecision: i.staleDecision, baselineState: i.baselineState, unread: i.unread,
      ...(i.arena && { arena: i.arena }),
      beforeImage: i.beforeImage ?? null, afterImage: i.afterImage ?? null, baselinePromotionEligible,
    };
  });
  return {
    id, title, kind, runId, run, counts, technicalPolishApproved, decided,
    batchDecisions: batchDecisions(bundle), agentAssessment: bundle.agentAssessment,
    verifiedGroups: bundle.chromeGroups.filter(g => g.verified === true)
      .map(({ id, label, viewport, browser, itemIds }) => ({ id, label, viewport, browser, itemIds, verified: true })),
    eligibleBaselinePromotions: decided.filter(i => i.baselinePromotionEligible),
  };
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos[0] || "help";

try {
  if (cmd === "list") {
    const projects = listProjects();
    for (const p of projects) {
      const reels = listReels(p.id);
      const bundles = listBundles(p.id);
      const openAnn = listAnnotations(p.id, { status: "open" });
      console.log(`${p.id} (${p.name}) · reels=${reels.length} · bundles=${bundles.length} · open_notes=${openAnn.length}`);
    }
  } else if (cmd === "init-project") {
    if (flags.thread === true || flags["thread-url"] === true) {
      throw new Error('Usage: lestra-studio init-project --id <slug> --name "<name>" --repo <path> [--thread <threadId>] [--thread-url <url>]');
    }
    const proj = createProject({
      id: flags.id,
      name: flags.name || pos[1],
      tagline: flags.tagline || "",
      repoPath: flags.repo || "",
      primaryColor: flags.color || "",
      t3ThreadId: typeof flags.thread === "string" ? flags.thread : "",
      t3ThreadUrl: typeof flags["thread-url"] === "string" ? flags["thread-url"] : "",
    });
    console.log(JSON.stringify({ ok: true, id: proj.id, dir: proj.dir, t3ThreadId: proj.t3ThreadId || null, urls: buildStudioUrls({ project: proj.id, mode: "guide" }) }, null, 2));
  } else if (cmd === "set-thread") {
    const projectId = flags.project || pos[1];
    const clearing = flags.clear === true;
    const threadVal = flags.thread;
    const urlVal = flags["thread-url"];
    if (!projectId || projectId === true || threadVal === true || urlVal === true ||
        (clearing && (threadVal !== undefined || urlVal !== undefined)) ||
        (!clearing && typeof threadVal !== "string" && typeof urlVal !== "string")) {
      throw new Error("Usage: lestra-studio set-thread --project <id> (--thread <threadId> [--thread-url <url>] | --thread-url <url> | --clear) [--json]");
    }
    if (!clearing && threadVal !== undefined && !String(threadVal).trim()) {
      throw new Error("Flag --thread cannot be empty (use --clear to remove the default thread).");
    }
    if (!clearing && urlVal !== undefined && !String(urlVal).trim()) {
      throw new Error("Flag --thread-url cannot be empty (use --clear to remove thread settings).");
    }
    const patch = clearing
      ? { t3ThreadId: "", t3ThreadUrl: "" }
      : {
          ...(threadVal !== undefined ? { t3ThreadId: String(threadVal) } : {}),
          ...(urlVal !== undefined ? { t3ThreadUrl: String(urlVal) } : {}),
        };
    const proj = updateProjectThread(projectId, patch);
    const effective = resolveProjectThread(proj, loadStudioConfig());
    if (flags.json) {
      console.log(JSON.stringify({
        ok: true, projectId: proj.id,
        t3ThreadId: proj.t3ThreadId || null, t3ThreadUrl: proj.t3ThreadUrl || null,
        effectiveThreadId: effective.threadId, portfolioOverride: effective.portfolioOverride,
      }, null, 2));
    } else {
      const overrideNote = effective.portfolioOverride ? ` (overridden by portfolio.json -> ${effective.threadId})` : "";
      console.log(`${proj.id} · t3ThreadId=${proj.t3ThreadId || "(none)"}${proj.t3ThreadUrl ? ` · t3ThreadUrl=${proj.t3ThreadUrl}` : ""}${overrideNote}`);
    }
  } else if (cmd === "import-bundle") {
    submitBundle();
  } else if (cmd === "e2e") {
    const projectId = flags.project;
    if (pos[1] !== "import" || !projectId || !flags.trace ||
        ["project", "trace", "baseline", "baselines", "id", "note"].some(key => flags[key] === true)) {
      throw new Error("Usage: " + journeyUsage);
    }
    if (!loadProject(projectId)) throw new Error(`Project not found: ${projectId}`);
    const { runE2eJourneyCompare } = await import("../packages/e2e-engine/src/index.mjs");
    const { bundle, counts, urls, outDir, firstDivergentItemId } = await runE2eJourneyCompare({
      projectId, tracePath: flags.trace, baselineTracePath: flags.baseline, baselinesDir: flags.baselines,
      bundleId: flags.id, note: flags.note, importToStudio: true,
    });
    printComparison({
      ok: true, projectId, bundleId: bundle.id, axis: bundle.run.axis, run: bundle.run,
      firstDivergentItemId, counts, outDir, urls,
    }, `Journey ${projectId}/${bundle.id} · steps=${bundle.run.stepCount} · first divergence=${firstDivergentItemId ?? "none"}`);
  } else if (cmd === "video-diff") {
    const projectId = flags.project;
    if (!projectId || !flags.reel || ["project", "reel", "before", "after", "fps"].some(key => flags[key] === true)) {
      throw new Error("Usage: " + videoDiffUsage);
    }
    const reelId = assertSafeSegment(flags.reel, "reelId");
    const current = listReels(projectId).find(r => r.id === reelId);
    if (!current) throw new Error(`Reel not found: ${reelId}`);
    const renders = path.join(projectDataDir(projectId), "renders");
    const relPrefix = "video-diffs/" + reelId;
    const previousRoundVideo = flags.before
      ? `prev-rounds/${reelId}-before${path.extname(flags.before) || ".mp4"}` : current.previousRoundVideo;
    const beforeVideoPath = flags.before || resolveRenderFile(projectId, previousRoundVideo);
    const afterVideoPath = flags.after || resolveRenderFile(projectId, current.draftVideo);
    if (!beforeVideoPath || !afterVideoPath) throw new Error("Missing video. Supply --before and --after or push two drafts.");
    if (!safeRenderRel(relPrefix + "/strip-0.jpg", renders) || !safeRenderRel(previousRoundVideo, renders) ||
        !fs.lstatSync(beforeVideoPath).isFile() || !fs.lstatSync(afterVideoPath).isFile()) throw new Error("Unsafe video path");
    const { computeVideoDiff } = await import("../packages/video-engine/video-diff.mjs");
    const videoDiff = computeVideoDiff({
      beforeVideoPath, afterVideoPath, relPrefix, outDir: resolveInside(renders, relPrefix),
      sampleFps: Number(flags.fps ?? 4),
    });
    if (flags.before) copyRenderVideo(beforeVideoPath, renders, previousRoundVideo);
    const reel = upsertReel(projectId, { id: reelId, previousRoundVideo, videoDiff });
    const urls = buildStudioUrls({ project: projectId, mode: "reels", reel: reelId });
    printComparison({ ok: true, projectId, reelId, reel, videoDiff: reel.videoDiff, urls },
      `Video ${projectId}/${reelId} · max=${videoDiff.maxDiff} · peaks=${videoDiff.peaks.length}`);
  } else if (cmd === "vrt") {
    const subcmd = pos[1];
    if (subcmd === "import-baselines") {
      if (!["from", "config", "baselines"].every(key => typeof flags[key] === "string" && flags[key].trim())) {
        throw new Error("Usage: lestra-studio vrt import-baselines --from <dir> --config <file> --baselines <dir> [--dry-run] [--overwrite] [--json]");
      }
      const engine = await import("../packages/visual-engine/src/index.mjs");
      const result = await engine.importLegacyBaselines({
        fromDir: flags.from, configPath: flags.config, baselinesDir: flags.baselines,
        dryRun: Boolean(flags["dry-run"]), overwrite: Boolean(flags.overwrite),
      });
      console.log(flags.json ? JSON.stringify(result, null, 2) :
        `${result.dryRun ? "Dry run" : "Import"} · matched=${result.matchedCount} skipped=${result.skippedCount} unmatched=${result.unmatchedCount}${result.ambiguous?.length ? ` ambiguous=${result.ambiguous.length}` : ""}`);
    } else if (subcmd === "test") {
      const projectId = flags.project;
      const configPath = flags.config;
      const valueFlags = [
        "project", "config", "base-url", "id", "baselines", "out", "note", "scenario",
        "playwright-path", "docker-image", "docker-platform", "ws-endpoint", "expose-network",
        "host-alias", "concurrency",
      ];
      if (!projectId || !configPath || valueFlags.some((key) => flags[key] === true)) {
        throw new Error(
          'Usage: lestra-studio vrt test --project <id> --config <visual.config.json> [--base-url <url>] [--id <bundleId>] [--baselines <dir>] [--cross-browser] [--docker] [--docker-image <image>] [--ws-endpoint <ws://...>] [--concurrency <n>] [--note "..."] [--json]'
        );
      }
      if (flags.docker !== undefined && flags.docker !== true) {
        throw new Error("Flag --docker does not take a value (use --docker-image <image> or --local).");
      }
      if (flags.local !== undefined && flags.local !== true) {
        throw new Error("Flag --local does not take a value.");
      }
      if (flags.local && (flags.docker || flags["docker-image"] || flags["ws-endpoint"])) {
        throw new Error("Cannot combine --local with --docker, --docker-image, or --ws-endpoint.");
      }
      const proj = loadProject(projectId);
      if (!proj) throw new Error(`Project not found: ${projectId}`);
      const engine = await import("../packages/visual-engine/src/index.mjs");
      const resolvedConfig = path.resolve(String(configPath));
      const result = await engine.runVisualSuite({
        configPath: resolvedConfig,
        agentAssessment: assessmentFlags(),
        baseUrl: typeof flags["base-url"] === "string" ? flags["base-url"] : null,
        productDir: proj.repoPath || path.dirname(resolvedConfig),
        baselinesDir: typeof flags.baselines === "string" ? flags.baselines : undefined,
        outDir: typeof flags.out === "string" ? path.resolve(flags.out) : undefined,
        projectId,
        bundleId: typeof flags.id === "string" ? flags.id : undefined,
        crossBrowser: Boolean(flags["cross-browser"]),
        importToStudio: true,
        note: typeof flags.note === "string" ? flags.note : "",
        scenarioFilter: typeof flags.scenario === "string" ? flags.scenario : null,
        playwrightPath: typeof flags["playwright-path"] === "string" ? flags["playwright-path"] : null,
        docker: flags.local ? false : (flags.docker === true ? true : undefined),
        dockerImage: typeof flags["docker-image"] === "string" ? flags["docker-image"] : null,
        dockerPlatform: typeof flags["docker-platform"] === "string" ? flags["docker-platform"] : null,
        wsEndpoint: typeof flags["ws-endpoint"] === "string" ? flags["ws-endpoint"] : null,
        exposeNetwork: typeof flags["expose-network"] === "string" ? flags["expose-network"] : undefined,
        hostAlias: typeof flags["host-alias"] === "string" ? flags["host-alias"] : null,
        concurrency: typeof flags.concurrency === "string" ? Number(flags.concurrency) : undefined,
      });
      const payload = {
        ok: true,
        projectId,
        bundleId: result.bundle.id,
        axis: result.bundle.run?.axis || (flags["cross-browser"] ? "cross_browser" : "baseline"),
        capture: result.capture,
        counts: result.counts,
        diagnostics: result.diagnostics,
        outDir: result.outDir,
        urls: result.urls,
      };
      if (flags.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        const c = result.counts || {};
        const d = result.diagnostics || {};
        const capLabel = result.capture?.mode ? `, mode=${result.capture.mode}` : "";
        console.log(
          `VRT ${projectId}/${payload.bundleId} (${payload.axis}${capLabel}) · total=${c.total ?? 0}, pending=${c.pending ?? 0}, unchanged=${c.unchanged ?? 0}, errors=${c.captureError ?? 0}${d.smartPassCount ? `, smartPass=${d.smartPassCount}` : ""}${d.suspectedNoiseCount ? `, noise=${d.suspectedNoiseCount}` : ""}`
        );
        if (result.urls?.local) console.log(`Local:  ${result.urls.local}`);
        if (result.urls?.public) console.log(`Public: ${result.urls.public}`);
      }
    } else if (subcmd === "promote") {
      const projectId = flags.project;
      const bundleId = flags.bundle || flags.review;
      const baselinesDir = flags.baselines;
      if (!projectId || !bundleId || !baselinesDir) {
        throw new Error(
          "Usage: lestra-studio vrt promote --project <id> --bundle <bundleId> --baselines <dir> [--dry-run] [--json]"
        );
      }
      const proj = loadProject(projectId);
      if (!proj) throw new Error(`Project not found: ${projectId}`);
      const baseForRel = proj.repoPath || process.cwd();
      const resolvedBaselines = path.isAbsolute(String(baselinesDir))
        ? String(baselinesDir)
        : path.resolve(baseForRel, String(baselinesDir));
      const engine = await import("../packages/visual-engine/src/index.mjs");
      const dryRun = Boolean(flags["dry-run"]);
      const result = await engine.promoteApprovedBaselines({
        projectId,
        bundleId,
        baselinesDir: resolvedBaselines,
        dryRun,
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const promotedCount = Array.isArray(result?.promoted) ? result.promoted.length : result?.promotedCount ?? 0;
        const skippedCount = Array.isArray(result?.skipped) ? result.skipped.length : result?.skippedCount ?? 0;
        console.log(
          `${dryRun ? "[dry-run] " : ""}VRT promote ${projectId}/${bundleId}: ${promotedCount} baseline(s) promoted, ${skippedCount} skipped${result?.rollbackId ? ` · rollback=${result.rollbackId}` : ""}`
        );
      }
    } else if (subcmd === "revert") {
      const baselinesDir = flags.baselines;
      const rollbackId = flags.rollback;
      if (!baselinesDir || !rollbackId) {
        throw new Error(
          "Usage: lestra-studio vrt revert [--project <id>] --baselines <dir> --rollback <rollbackId> [--dry-run] [--json]"
        );
      }
      const proj = flags.project ? loadProject(flags.project) : null;
      if (flags.project && !proj) throw new Error(`Project not found: ${flags.project}`);
      const baseForRel = proj?.repoPath || process.cwd();
      const resolvedBaselines = path.isAbsolute(String(baselinesDir))
        ? String(baselinesDir)
        : path.resolve(baseForRel, String(baselinesDir));
      const engine = await import("../packages/visual-engine/src/index.mjs");
      const dryRun = Boolean(flags["dry-run"]);
      const result = await engine.revertBaselines({
        baselinesDir: resolvedBaselines,
        rollbackId: String(rollbackId),
        dryRun,
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const restoredCount = Array.isArray(result?.restored) ? result.restored.length : result?.restoredCount ?? 0;
        const removedCount = Array.isArray(result?.removed) ? result.removed.length : result?.removedCount ?? 0;
        console.log(
          `${dryRun ? "[dry-run] " : ""}VRT revert ${rollbackId}: ${restoredCount} baseline(s) restored, ${removedCount} removed`
        );
      }
    } else {
      throw new Error(
        'Usage: lestra-studio vrt <test|promote|revert|import-baselines> (try: lestra-studio vrt test --project <id> --config <visual.config.json>)'
      );
    }
  } else if (cmd === "set-lifecycle") {
    const projectId = flags.project;
    const state = flags.state || pos[1];
    if (!projectId || !state || (!flags.bundle && !flags.review && !flags.text)) {
      throw new Error("Usage: lestra-studio set-lifecycle --project <id> (--review <id> | --text <id>) --state <open|submitted|resolved>");
    }
    if (flags.text) {
      const text = setTextLifecycle(projectId, flags.text, { state });
      console.log(JSON.stringify({ ok: true, projectId, textId: text.id, lifecycleState: text.lifecycleState }, null, 2));
    } else {
      const bId = flags.review || flags.bundle;
      const bundle = setBundleLifecycle(projectId, bId, { state });
      console.log(JSON.stringify({ ok: true, projectId, bundleId: bundle.id, lifecycle: bundle.lifecycle }, null, 2));
    }
  } else if (cmd === "settle") {
    const id = pos[1] || flags.project;
    if (!id) throw new Error("Usage: lestra-studio settle <project> [--dry-run] [--json]");
    const result = settleProject(id, { dryRun: Boolean(flags["dry-run"]) });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const open = result.remainingOpen;
      console.log(`${result.dryRun ? "[dry-run] " : ""}${id} · Archived: ${result.bundlesArchived} reviews, ${result.textsArchived} texts, ${result.reelsArchived} reels, ${result.recordingsArchived} recordings · ${result.rawCleanedBytes} raw media bytes cleaned.`);
      console.log(`In queue: ${open.bundles} reviews, ${open.texts} texts, ${open.reels} reels, ${open.recordings || 0} recordings, ${open.openAnnotations} open notes.`);
    }
  } else if (cmd === "cleanup") {
    const targets = flags.all ? listProjects().map((p) => p.id) : [flags.project || pos[1]].filter(Boolean);
    if (!targets.length) throw new Error("Usage: lestra-studio cleanup (--project <id> | --all) [--dry-run] [--keep-media] [--json]");
    const dryRun = Boolean(flags["dry-run"]);
    const keepMedia = Boolean(flags["keep-media"]);
    const results = targets.map((pid) => {
      const bRes = cleanupProjectBundles(pid, { dryRun, keepMedia });
      const tRes = cleanupResolvedTexts(pid, { dryRun });
      return { projectId: pid, ...bRes, ...tRes };
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, dryRun, keepMedia, results }, null, 2));
    } else {
      for (const r of results) {
        const kb = Math.round((r.freedBytes || 0) / 1024);
        console.log(`${dryRun ? "[dry-run] " : ""}cleanup ${r.projectId}: ${r.archivedBundles.length} reviews archived, ${r.archivedTexts.length} texts archived, ${kb} KB freed (${r.skippedBundles.length} active retained)`);
      }
    }
  } else if (cmd === "style-guides") {
    const projectId = flags.project || pos[1];
    if (!projectId) throw new Error("Usage: lestra-studio style-guides --project <id> [--add <path>] [--remove <path>] [--json]");
    let proj = loadProject(projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);
    if (flags.add || flags.remove) {
      let current = (proj.styleGuides || []).map((g) => g.path);
      if (flags.add) current = [...current, String(flags.add)];
      if (flags.remove) current = current.filter((p) => p !== String(flags.remove));
      proj = updateProjectStyleGuides(projectId, current);
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, projectId, styleGuides: proj.styleGuides }, null, 2));
    } else {
      console.log(`# styleGuides · ${proj.name} (${(proj.styleGuides || []).length})`);
      for (const g of proj.styleGuides || []) {
        console.log(`- [${g.exists ? "ok" : "missing"}] ${g.label} (${g.path})`);
      }
    }
  } else if (cmd === "archive-bundle") {
    const projectId = flags.project;
    const bundleId = flags.bundle || pos[1];
    if (!projectId || !bundleId) throw new Error("Usage: lestra-studio archive-bundle --project <id> --bundle <bundleId> [--reason \"...\"]");
    const out = archiveBundle(projectId, bundleId, { reason: flags.reason || "" });
    console.log(JSON.stringify({ ok: true, archived: { id: out.id, projectId: out.projectId, archivedAt: out.archivedAt, reason: out.reason } }, null, 2));
  } else if (cmd === "unarchive-bundle") {
    const projectId = flags.project;
    const bundleId = flags.bundle || pos[1];
    if (!projectId || !bundleId) throw new Error("Usage: lestra-studio unarchive-bundle --project <id> --bundle <bundleId>");
    const bundle = unarchiveBundle(projectId, bundleId);
    console.log(JSON.stringify({
      ok: true,
      projectId,
      bundleId: bundle.id,
      items: bundle.counts.total,
      urls: buildStudioUrls({ project: projectId, mode: "design", review: bundle.id, item: bundle.items?.[0]?.id || "" }),
    }, null, 2));
  } else if (cmd === "archived-bundles") {
    const projectId = flags.project || pos[1];
    if (!projectId) throw new Error("Usage: lestra-studio archived-bundles --project <id> [--json]");
    const archived = listArchivedBundles(projectId).map(({ dir, ...rest }) => rest);
    if (flags.json) {
      console.log(JSON.stringify({ project: projectId, archived }, null, 2));
    } else {
      console.log(`# Archived bundles · ${projectId} (${archived.length})`);
      for (const b of archived) console.log(`- ${b.id} (${b.approved}/${b.total} approved · ${b.archivedAt || "?"}${b.reason ? ` · ${b.reason}` : ""})`);
    }
  } else if (cmd === "push-reel") {
    const projectId = flags.project;
    if (!projectId) throw new Error('Usage: lestra-studio push-reel --project <id> --file <reel.json> [--render] [--note "<what changed>"]');
    const spec = JSON.parse(fs.readFileSync(path.resolve(flags.file), "utf8"));
    const agentNote = typeof flags.note === "string" ? flags.note : spec.agentNote;
    const reel = upsertReel(projectId, {
      ...spec,
      agentNote,
      ...(flags.thread ? { sourceThreadId: flags.thread } : {}),
      ...(flags.callback ? { callbackUrl: flags.callback } : {}),
    });
    const urls = buildStudioUrls({ project: projectId, mode: "reels", reel: reel.id });
    if (flags.render) {
      const { renderReelDraft } = await import("../packages/video-engine/render-draft.mjs");
      const rendered = await withReelRenderNote(agentNote, () => renderReelDraft(projectId, reel.id));
      console.log(JSON.stringify({ ...rendered, urls }, null, 2));
    } else {
      console.log(JSON.stringify({ ok: true, reel, urls }, null, 2));
    }
  } else if (cmd === "link") {
    if (flags.mode && !["hq", "design", "reels", "texts", "guide", "brand"].includes(flags.mode)) {
      throw new Error(`Invalid link mode: ${flags.mode}`);
    }
    const urls = buildStudioUrls({
      project: flags.project || pos[1] || "",
      mode: flags.mode || "",
      review: flags.review || flags.bundle || "",
      item: flags.item || "",
      reel: flags.reel || "",
      text: flags.text || "",
      filter: flags.filter || "",
      drawer: flags.drawer === true || flags.drawer === "1" || flags.drawer === "true",
    });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, urls }, null, 2));
    } else {
      console.log(`Local:  ${urls.local}`);
      if (urls.public) console.log(`Public: ${urls.public}`);
    }
  } else if (cmd === "render-draft") {
    const projectId = flags.project || pos[1];
    const reelId = flags.reel || pos[2];
    const all = flags.all || reelId === "--all";
    if (!projectId || projectId === true || flags.reel === true || (flags.all && reelId)) {
      throw new Error("Usage: lestra-studio render-draft --project <id> [--reel <reelId> | --all]");
    }
    const ids = all || !reelId ? listReels(projectId).map((r) => r.id) : [reelId];
    const { renderReelDraft } = await import("../packages/video-engine/render-draft.mjs");
    for (const id of ids) {
      const r = await renderReelDraft(projectId, id);
      console.log(`Rendered ${projectId}/${id}: ${r.durationSec}s (${r.scenesCount} scenes)`);
    }
  } else if (cmd === "recordings") {
    const projectId = flags.project || pos[1];
    if (!projectId) throw new Error("Usage: lestra-studio recordings <project> [--json]");
    const recordings = recordingFeedback(projectId);
    if (flags.json) console.log(JSON.stringify({ project: projectId, recordings }, null, 2));
    else for (const r of recordings) console.log(`${r.id} · ${r.status} · ${r.title} · ${r.preferredAgentPath}`);
  } else if (cmd === "history") {
    const projectId = flags.project || pos[1];
    if (!projectId) throw new Error("Usage: lestra-studio history <project> [--json]");
    const history = getProjectHistory(projectId);
    if (flags.json) console.log(JSON.stringify(history, null, 2));
    else {
      console.log(`# History · ${projectId}`);
      for (const [kind, items] of Object.entries(history.archived)) {
        console.log(`\n${kind} (${items.length})`);
        for (const item of items) console.log(`- ${item.id} · ${item.title || ""}${item.canRestore === false ? " · unavailable" : ""}`);
      }
      console.log("\nActivity");
      for (const row of history.activity) console.log(`- ${row.ts} · ${row.label} · ${row.targetId || ""}`);
    }
  } else if (cmd === "feedback-ready") {
    if (pos.length > 1 || Object.keys(flags).some(key => !["project", "dry-run", "note", "json"].includes(key))) {
      throw new Error('Usage: lestra-studio feedback-ready [--project <id>] [--dry-run] [--note "..."] [--json]');
    }
    const result = await commitGlobalFeedbackTurn({
      projectIds: flags.project === undefined ? undefined : [flags.project], dryRun: flags["dry-run"], note: flags.note,
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.preview.messageText || "No pending feedback.");
      for (const r of result.results || []) console.log(r.projectId, r.error || (r.delivered ? "Sent" : "Saved for pull"));
    }
    if (!result.ok) process.exitCode = 1;
  } else if (cmd === "feedback") {
    const projectId = flags.project || pos[1];
    if (!projectId) throw new Error("Usage: lestra-studio feedback --project <id> [--ready] [--turn <turnId>] [--all] [--json]");
    const proj = loadProject(projectId);
    if (!proj) throw new Error(`Project not found: ${projectId}`);
    const { turns } = readFeedbackTurns(projectId);
    const latest = turns.at(-1);
    const turn = turns.find(t => t.turnId === flags.turn);
    if (flags.turn !== undefined && !turn) throw new Error("Feedback turn not found");
    const revision = feedbackRevision(projectId);
    const feedbackTurn = {
      latestTurnId: latest?.turnId || null, committedAt: latest?.committedAt || null,
      readyRevision: latest?.feedbackRevision || 0, hasUncommittedChanges: revision > (latest?.feedbackRevision || 0),
      routes: latest?.routes || [],
    };
    const ready = flags.ready ? { ready: Boolean(latest), turnId: feedbackTurn.latestTurnId,
      committedAt: feedbackTurn.committedAt, readyRevision: feedbackTurn.readyRevision } : {};
    if (flags.ready && !latest) {
      const empty = { project: projectId, feedbackRevision: revision, feedbackTurn, ...ready,
        openAnnotations: [], reels: [], bundles: [], batchDecisions: [], texts: [], recordings: [] };
      console.log(flags.json ? JSON.stringify(empty, null, 2) : "No feedback turn yet.");
      process.exit(0);
    }
    const annotations = listAnnotations(projectId, flags.all ? {} : { status: "open" });
    if (flags.json) {
      for (const a of annotations) {
        if (a.frameFile) a.frameImagePath = resolveAnnotationFrameFile(projectId, a.frameFile);
      }
    }
    const bundles = listBundles(projectId).map(bundleFeedback);
    const reels = listReels(projectId).map((r) => ({
      id: r.id,
      title: r.title,
      version: r.version,
      status: r.status, round: r.round, unread: r.unread, staleDecision: r.staleDecision ?? null,
      complianceOk: r.compliance.ok,
      discardReason: r.discardReason,
    }));
    const texts = listTexts(projectId).map((t) => ({
      id: t.id,
      title: t.title,
      kind: t.kind,
      style: t.style,
      decision: t.decision || "pending",
      decisionUpdatedAt: t.decisionUpdatedAt || null,
      lifecycleState: t.lifecycleState || "open",
      round: t.round || 1, unread: t.unread, staleDecision: t.staleDecision ?? null,
    }));
    const recordings = recordingFeedback(projectId, { status: "open" });
    const payload = { project: projectId, feedbackRevision: revision, feedbackTurn, ...ready, turn, openAnnotations: annotations, reels, bundles, batchDecisions: bundles.flatMap(b => b.batchDecisions), texts, recordings };
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      if (turn || flags.ready) {
        const selected = turn || latest;
        console.log(selected.turnId + "\n" + (selected.messageText || [selected.summary, selected.note].filter(Boolean).join("\n")));
      }
      console.log(`# Feedback · ${proj.name} (${projectId})`);
      for (const r of recordings) console.log(`Recording · ${r.title} · ${r.preferredAgentPath}`);
      console.log(`Open annotations: ${annotations.length}`);
      for (const a of annotations) {
        const where = a.timeSec !== null ? `@${a.timeSec}s` : a.pin ? `pin(${a.pin.x},${a.pin.y})` : "";
        console.log(`- [${a.id}] (${a.targetType}:${a.targetId} ${where} · ${a.source}) ${a.text}`);
      }
      console.log(`\nReels (${reels.length}):`);
      for (const r of reels) console.log(`- ${r.id} v${r.version}: ${r.status}${r.discardReason ? ` (${r.discardReason})` : ""}`);
      console.log(`\nDesign bundles (${bundles.length}):`);
      for (const b of bundles) console.log(`- ${b.id}: ${b.counts.approved} approved, ${b.counts.needsChanges} need changes, ${b.counts.rejected} rejected, ${b.counts.pending} pending`);
    }
  } else if (cmd === "resolve") {
    const projectId = flags.project;
    const annId = flags.annotation || pos[1];
    if (!projectId || !annId) throw new Error("Usage: lestra-studio resolve --project <id> --annotation <annId> [--promote]");
    const out = resolveAnnotation(projectId, annId, { status: "resolved", promoteToTaste: Boolean(flags.promote) });
    console.log(JSON.stringify({ ok: true, annotation: out }, null, 2));
  } else if (cmd === "export-share") {
    const projectId = flags.project;
    const proj = loadProject(projectId);
    if (!proj) throw new Error("Usage: lestra-studio export-share --project <id>");
    const outDir = ensureDir(path.join(STUDIO_ROOT, "exports"));
    const outFile = path.join(outDir, `${projectId}-snapshot-${Date.now()}.json`);
    const snapshot = {
      exportedAt: new Date().toISOString(),
      project: { id: proj.id, name: proj.name, tagline: proj.tagline },
      reels: listReels(projectId),
      bundles: listBundles(projectId).map(({ dir, ...rest }) => rest),
      openAnnotations: listAnnotations(projectId, { status: "open" }),
    };
    fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2) + "\n", "utf8");
    console.log(JSON.stringify({ ok: true, file: outFile }, null, 2));
  } else {
    if (cmd !== "help") throw new Error(`Unknown command: ${cmd}. Run lestra-studio help for available commands.`);
    console.log(`lestra-studio CLI (from a checkout: node bin/studio.mjs <command>):
  lestra-studio list
  lestra-studio init-project --id <slug> --name "<name>" --repo <path> [--thread <threadId>] [--thread-url <url>]
  lestra-studio set-thread --project <id> (--thread <threadId> | --clear) [--thread-url <url>] [--json]
  lestra-studio import-bundle --project <id> --dir <bundle-dir> [--kind <design|regression|arena>] [--id <bundleId>] [--thread <id>] [--callback <url>] [--note "<what changed>"] [--assessment "<summary>"] [--assessment-file <json>]
  ${journeyUsage}
  ${videoDiffUsage}
  lestra-studio vrt test --project <id> --config <visual.config.json> [--base-url <url>] [--id <bundleId>] [--baselines <dir>] [--cross-browser] [--docker | --local] [--docker-image <image>] [--docker-platform <platform>] [--ws-endpoint <ws://...>] [--expose-network <rules|none>] [--host-alias <host>] [--concurrency <n>] [--note "<what changed>"] [--json] [--assessment "<summary>"] [--assessment-file <json>]
  lestra-studio vrt import-baselines --from <dir> --config <file> --baselines <dir> [--dry-run] [--overwrite] [--json]
  lestra-studio vrt promote --project <id> --bundle <bundleId> --baselines <dir> [--dry-run] [--json]
  lestra-studio vrt revert [--project <id>] --baselines <dir> --rollback <rollbackId> [--dry-run] [--json]
  lestra-studio set-lifecycle --project <id> (--review <id> | --text <id>) --state <open|submitted|resolved>
  lestra-studio settle <project> [--dry-run] [--json]
  lestra-studio cleanup (--project <id> | --all) [--dry-run] [--keep-media] [--json]
  lestra-studio style-guides --project <id> [--add <path>] [--remove <path>] [--json]
  lestra-studio archive-bundle --project <id> --bundle <bundleId> [--reason "..."]
  lestra-studio unarchive-bundle --project <id> --bundle <bundleId>
  lestra-studio archived-bundles --project <id> [--json]
  lestra-studio push-reel --project <id> --file <reel.json> [--render] [--note "<what changed>"]
  lestra-studio link --project <id> [--mode design|reels|texts|guide] [--review <id>] [--item <id>] [--reel <id>] [--text <id>] [--drawer] [--json]
  lestra-studio render-draft --project <id> [--reel <reelId> | --all]
  lestra-studio recordings <project> [--json]
  lestra-studio history <project> [--json]
  lestra-studio feedback-ready [--project <id>] [--dry-run] [--note "..."] [--json]
  lestra-studio feedback --project <id> [--ready] [--turn <turnId>] [--all] [--json]
  lestra-studio resolve --project <id> --annotation <annId> [--promote]
  lestra-studio export-share --project <id>`);
  }
} catch (err) {
  console.error("ERROR:", err.message);
  process.exit(1);
}
