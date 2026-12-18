export {
  ALLOWED_BROWSERS,
  loadVisualConfig,
  resolvePlaywright,
  readPngDimensions,
  captureScenarioEntry,
} from "./capture.mjs";

export { runVisualSuite } from "./runner.mjs";

export {
  validateWsEndpoint,
  validateDockerImage,
  validateDockerExtraArgs,
  normalizeCaptureRuntime,
  rewriteLoopbackUrl,
  resolvePlaywrightVersion,
  defaultDockerImageForPlaywright,
  checkDockerReady,
  startDockerPlaywrightServer,
  connectOrLaunchBrowser,
} from "./docker.mjs";

// Lazy async wrappers for engine primitives (png.mjs, compare.mjs, baselines.mjs).
// Using dynamic import keeps startup zero-bloat and lets the runner/CLI load cleanly
// regardless of which engine modules are installed.
export async function decodePng(buf) {
  const { decodePng: fn } = await import("./png.mjs");
  return fn(buf);
}

export async function encodePng(width, height, rgba) {
  const { encodePng: fn } = await import("./png.mjs");
  return fn(width, height, rgba);
}

export async function compareVisualPair(opts) {
  const { compareVisualPair: fn } = await import("./compare.mjs");
  return fn(opts);
}

export async function verifyChromeGroups(entries) {
  const { verifyChromeGroups: fn } = await import("./compare.mjs");
  return fn(entries);
}

export async function promoteApprovedBaselines(opts) {
  const { promoteApprovedBaselines: fn } = await import("./baselines.mjs");
  return fn(opts);
}

export async function revertBaselines(opts) {
  const { revertBaselines: fn } = await import("./baselines.mjs");
  return fn(opts);
}

export { computeSsim, computePerceptualHash, comparePerceptualHash, evaluateSmartPass } from "./metrics.mjs";

export async function importLegacyBaselines(opts) {
  const { importLegacyBaselines: fn } = await import("./baselines.mjs");
  return fn(opts);
}
