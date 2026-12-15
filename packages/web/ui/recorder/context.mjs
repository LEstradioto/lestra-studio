import { t as tr } from "../../core/i18n.mjs";
// Recorder context registry. Views register a provider at module load, so this stays a leaf (imports only core/context).
import { currentProject, ui } from "../../core/context.mjs";

const contextProviders = new Map();

export function registerRecContextProvider(mode, fn) {
  if (mode && typeof fn === "function") contextProviders.set(mode, fn);
}

export function getActiveRecContext() {
  const proj = currentProject();
  const provider = contextProviders.get(ui.mode);
  if (proj && typeof provider === "function") {
    try {
      const provided = provider(proj);
      if (provided) {
        return {
          ...provided,
          projectId: provided.projectId || proj.id,
          projectName: provided.projectName || proj.name || proj.id,
        };
      }
    } catch {}
  }
  const fallbackProj = proj || (ui.state?.projects || [])[0] || null;
  if (!fallbackProj) return null;
  const isGuide = ui.mode === "guide";
  const isHq = ui.mode === "hq";
  return {
    mode: ui.mode || "hq",
    projectId: fallbackProj.id,
    projectName: fallbackProj.name || fallbackProj.id,
    targetType: isGuide ? "guide" : "project",
    targetId: isGuide ? (ui.guidePath || "guide") : (isHq ? "hq" : fallbackProj.id),
    itemId: isGuide ? (ui.guidePath || "guide") : (isHq ? "hq" : fallbackProj.id),
    bundleId: "",
    title: isHq ? tr("globalSessionPortfolioHq") : (isGuide ? tr("guideContext", { value: fallbackProj.name || fallbackProj.id }) : (fallbackProj.name || fallbackProj.id)),
    assetType: isGuide ? "guide" : "project",
    assetPath: isGuide ? (ui.guidePath || "") : "",
    stageEl: document.getElementById("main"),
  };
}
