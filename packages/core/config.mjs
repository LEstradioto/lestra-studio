import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { ensureDir, readJsonSafe, withProjectFileLock } from "./files.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_ROOT = path.resolve(__dirname, "..", "..");
export const PROJECTS_DIR = process.env.STUDIO_DATA_DIR || process.env.EYEBALL_DATA_DIR || path.join(STUDIO_ROOT, "projects");

export const RECORDING_DEFAULTS = Object.freeze({
  recordingAgentVariant: "optimized",
  recordingAutoCleanRawOnSettle: true,
  recordingDefaultScope: "stage",
  recordingOptimizeVideo: true,
});

export function localConfigPath() {
  return process.env.STUDIO_LOCAL_CONFIG_PATH || path.join(STUDIO_ROOT, "studio.config.local.json");
}

export function recordingSettings(config) {
  return Object.fromEntries(Object.entries(RECORDING_DEFAULTS).map(([key, value]) => [key, config[key] ?? value]));
}

export function updateStudioLocalSettings(patch, configPath = localConfigPath()) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Expected settings object");
  for (const [key, value] of Object.entries(patch)) {
    if (key === "language" && ["en", "pt-BR"].includes(value)) continue;
    const valid = Object.hasOwn(RECORDING_DEFAULTS, key) && (
      key === "recordingAgentVariant" ? ["optimized", "raw"].includes(value) :
      key === "recordingDefaultScope" ? ["stage", "screen"].includes(value) : typeof value === "boolean"
    );
    if (!valid) throw new Error(`Invalid setting: ${key}`);
  }
  ensureDir(path.dirname(configPath));
  return withProjectFileLock(configPath + ".lock", () => {
    const previous = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
    if (!previous || typeof previous !== "object" || Array.isArray(previous)) throw new Error("Invalid local configuration");
    const tmp = configPath + "." + crypto.randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...previous, ...patch }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, configPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return recordingSettings(loadStudioConfig(configPath));
  });
}

export function loadStudioConfig(localCfgPath = localConfigPath()) {
  const defaults = {
    ...RECORDING_DEFAULTS,
    host: "127.0.0.1",
    port: 4215,
    basePath: "",
    publicUrl: "",
    portfolioPath: "",
    pullsReviewBaseUrl: "",
    updateChannel: "stable",
    language: "en",
    agentCallbackUrl: "",
    agentCallbackToken: "",
    agentCallbackCommand: "",
    agentCallbackTimeoutMs: 25000,
    reframeUrl: "",
    reframeCommand: "",
    reframeTimeoutMs: 25000,
    localSttUrl: "",
    localSttModel: "whisper-1",
    fluidVoiceUrl: "",
    ttsVoice: "",
    ttsRateWpm: 185,
    defaultProject: null,
  };
  const local = readJsonSafe(localCfgPath, {});
  const merged = { ...defaults, ...normalizeConfig(local || {}) };
  if (process.env.STUDIO_BASE_PATH !== undefined) merged.basePath = process.env.STUDIO_BASE_PATH;
  if (process.env.STUDIO_PUBLIC_URL !== undefined) merged.publicUrl = process.env.STUDIO_PUBLIC_URL;
  merged.agentCallbackUrl = String(process.env.STUDIO_AGENT_CALLBACK_URL ?? process.env.STUDIO_T3_CALLBACK_URL ?? merged.agentCallbackUrl ?? "").trim();
  merged.agentCallbackToken = String(process.env.STUDIO_AGENT_CALLBACK_TOKEN ?? process.env.STUDIO_T3_CALLBACK_TOKEN ?? merged.agentCallbackToken ?? "").trim();
  merged.agentCallbackCommand = String(process.env.STUDIO_AGENT_CALLBACK_COMMAND ?? process.env.STUDIO_T3_CALLBACK_COMMAND ?? merged.agentCallbackCommand ?? "").trim();
  if (process.env.STUDIO_AGENT_CALLBACK_TIMEOUT_MS !== undefined) {
    merged.agentCallbackTimeoutMs = clampCallbackTimeoutMs(process.env.STUDIO_AGENT_CALLBACK_TIMEOUT_MS);
  }
  if (process.env.STUDIO_REFRAME_URL !== undefined) merged.reframeUrl = process.env.STUDIO_REFRAME_URL;
  if (process.env.STUDIO_REFRAME_COMMAND !== undefined) merged.reframeCommand = process.env.STUDIO_REFRAME_COMMAND;
  if (process.env.STUDIO_REFRAME_TIMEOUT_MS !== undefined) merged.reframeTimeoutMs = Number(process.env.STUDIO_REFRAME_TIMEOUT_MS) || 25000;
  if (process.env.STUDIO_STT_URL !== undefined) merged.localSttUrl = process.env.STUDIO_STT_URL;
  if (process.env.STUDIO_FLUID_VOICE_URL !== undefined) merged.fluidVoiceUrl = process.env.STUDIO_FLUID_VOICE_URL;
  if (process.env.STUDIO_DEFAULT_PROJECT !== undefined) merged.defaultProject = process.env.STUDIO_DEFAULT_PROJECT;
  return merged;
}

export function clampCallbackTimeoutMs(value, fallback = 25000) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(120000, Math.max(50, Math.round(n)));
}

export function agentCallbackTransport(config) {
  if (String(config?.agentCallbackUrl || "").trim()) return "webhook";
  if (String(config?.agentCallbackCommand || "").trim()) return "command";
  return "pull";
}

export function isAgentCallbackConfigured(config) {
  return agentCallbackTransport(config) !== "pull";
}

export function normalizeConfig({ t3CallbackUrl, t3CallbackToken, t3CallbackCommand, ...config }) {
  return {
    ...config,
    language: config.language === "pt-BR" ? "pt-BR" : "en",
    agentCallbackUrl: String(config.agentCallbackUrl ?? t3CallbackUrl ?? "").trim(),
    agentCallbackToken: String(config.agentCallbackToken ?? t3CallbackToken ?? "").trim(),
    agentCallbackCommand: String(config.agentCallbackCommand ?? t3CallbackCommand ?? "").trim(),
    agentCallbackTimeoutMs: clampCallbackTimeoutMs(config.agentCallbackTimeoutMs),
  };
}
