import { loadStudioConfig } from "./config.mjs";

export * from "./config.mjs";
export * from "./files.mjs";

export function buildStudioQuery({ project, company, mode, review, bundle, item, reel, text, filter, drawer } = {}) {
  const params = new URLSearchParams();
  if (project || company) params.set("project", String(project || company));
  const resolvedReview = review || bundle || "";
  let resolvedMode = mode === "brand" ? "guide" : mode || "";
  if (!resolvedMode) {
    if (resolvedReview || item) resolvedMode = "design";
    else if (reel) resolvedMode = "reels";
    else if (text) resolvedMode = "texts";
  }
  if (resolvedMode) params.set("mode", String(resolvedMode));
  if (resolvedReview) params.set("review", String(resolvedReview));
  if (item) params.set("item", String(item));
  if (reel) params.set("reel", String(reel));
  if (text) params.set("text", String(text));
  if (filter && filter !== "all" && filter !== "active") params.set("filter", String(filter));
  if (drawer === true || drawer === "1" || drawer === "true") params.set("drawer", "1");
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function buildStudioUrls(target = {}, cfgOverride = null) {
  const cfg = cfgOverride || loadStudioConfig();
  const qs = buildStudioQuery(target);
  const host = cfg.host || "127.0.0.1";
  const port = cfg.port || 4215;
  const local = `http://${host}:${port}/${qs}`;
  const pubBase = String(cfg.publicUrl || "").trim().replace(/\/+$/, "");
  const urls = { local };
  if (pubBase) urls.public = `${pubBase}/${qs}`;
  return urls;
}
