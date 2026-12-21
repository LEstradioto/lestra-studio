import { bucketOf, filterByBucket, normalizeBucketFilter } from "./buckets.mjs";
import { textItemsForProject } from "../modules/texts/model.mjs";
// Deep links and per-project session restore: URL <-> ui state
import { queryLanguage } from "./i18n.mjs";
import { allQueueItems, designModel, filteredItems } from "../modules/design/model.mjs";
import { reelReview, syncReviewScope } from "../modules/reels/review-state.mjs";
import { currentProject, persistSessionStore, safeSet, sessionStore, ui } from "./context.mjs";

export function restoreProjectSession(proj, { includeGlobal = false } = {}) {
  if (!proj) return;
  const savedBundle = sessionStore.bundleByProject[proj.id];
  if (savedBundle && (proj.bundles || []).some((b) => b.id === savedBundle)) {
    ui.bundleId = savedBundle;
  } else {
    ui.bundleId = proj.bundles?.[0]?.id || "";
  }
  const bundle = (proj.bundles || []).find((b) => b.id === ui.bundleId) || proj.bundles?.[0] || null;
  if (bundle) {
    const savedItemId = sessionStore.itemByBundle[`${proj.id}::${bundle.id}`];
    if (savedItemId) {
      const items = filteredItems(bundle, proj);
      const idx = items.findIndex((it) => it.id === savedItemId);
      ui.designIdx = idx >= 0 ? idx : 0;
    } else {
      ui.designIdx = 0;
    }
  } else {
    ui.designIdx = 0;
  }
  const savedReel = sessionStore.reelByProject[proj.id];
  ui.reelId = savedReel && (proj.reels || []).some((r) => r.id === savedReel) ? savedReel : "";
  const savedText = sessionStore.textByProject[proj.id];
  ui.textKey = savedText || "";
  if (includeGlobal) {
    ui.drawerOpen = Boolean(sessionStore.drawerOpen);
    ui.reelTab = sessionStore.reelTab === "script" ? "script" : "notes";
  }
}

export function applyDeepLinkToState(dl) {
  if (!dl?.hasAny || !ui.state) return false;
  if (dl.project) {
    const matchedProj = (ui.state.projects || []).find((p) => p.id === dl.project);
    if (matchedProj) ui.projectId = matchedProj.id;
  }
  const proj = currentProject();
  if (!proj) return false;

  restoreProjectSession(proj, { includeGlobal: true });

  if (dl.mode) {
    ui.mode = dl.mode;
    safeSet("ls_mode", ui.mode);
  }
  // A link that names one item without naming a lens opens that item, which is what Stage shows.
  if (dl.view) ui.view = dl.view;
  else if (dl.item || dl.reel || dl.text) ui.view = "stage";
  if (dl.filter) {
    const norm = normalizeBucketFilter(dl.filter);
    const targetMode = dl.mode || ui.mode || "design";
    if (ui.bucketFilter[targetMode] !== undefined) {
      ui.bucketFilter[targetMode] = norm;
    }
    if (targetMode === "design") {
      ui.filter = { surface: "all", status: norm, q: "" };
    }
  }
  if (dl.review) {
    const b = (proj.bundles || []).find((x) => x.id === dl.review);
    if (b) {
      ui.bundleId = b.id;
      ui.designIdx = 0;
    }
  }
  if (dl.item) {
    const b = (proj.bundles || []).find((x) => x.id === ui.bundleId) || proj.bundles?.[0] || null;
    if (b) {
      ui.bundleId = b.id;
      let items = filteredItems(b, proj);
      let idx = items.findIndex((it) => it.id === dl.item);
      if (idx < 0) {
        // Reveal item if it lives in "out" or outside active filter
        const all = allQueueItems(b);
        const allIdx = all.findIndex((it) => it.id === dl.item);
        if (allIdx >= 0) {
          ui.bucketFilter.design = "all";
          ui.filter = { surface: "all", status: "all", q: "" };
          items = filteredItems(b, proj);
          idx = items.findIndex((it) => it.id === dl.item);
        } else if (/^#?\d+$/.test(dl.item)) {
          const n = Number(dl.item.replace(/^#/, ""));
          if (n >= 1 && n <= items.length) idx = n - 1;
        }
      }
      if (idx >= 0) ui.designIdx = idx;
    }
  }
  if (dl.reel) {
    const r = (proj.reels || []).find((x) => x.id === dl.reel);
    if (r) {
      ui.reelId = r.id;
      const visible = filterByBucket("reels", proj.reels || [], ui.bucketFilter.reels, { proj });
      if (!visible.some((x) => x.id === r.id) || (bucketOf("reels", r, { proj }) === "out" && ui.bucketFilter.reels === "active")) {
        ui.bucketFilter.reels = "all";
      }
      // A time link (`&t=<seconds>`, optional `&rev=<version>`) reopens the reel paused on that frame.
      if (dl.time !== null && dl.time !== undefined) {
        syncReviewScope(proj.id, r.id);
        reelReview.seekOnLoad = dl.time;
        if (dl.rev) {
          reelReview.version = dl.rev;
          reelReview.versionFilter = dl.rev;
        }
      }
    }
  }
  if (dl.text) {
    const { all } = textItemsForProject(proj);
    const hit = all.find((x) => x.key === dl.text || x.targetId === dl.text || x.key === `text:${dl.text}` || x.key === `reel:${dl.text}`);
    if (hit) {
      ui.textKey = hit.key;
      const visible = filterByBucket("texts", all, ui.bucketFilter.texts, { proj });
      if (!visible.some((x) => x.key === hit.key) || (bucketOf("texts", hit, { proj }) === "out" && ui.bucketFilter.texts === "active")) {
        ui.bucketFilter.texts = "all";
      }
    }
  }
  if (dl.drawer !== null) {
    ui.drawerOpen = Boolean(dl.drawer);
  }
  return true;
}

export function syncUrlFromState() {
  if (typeof history === "undefined" || typeof history.replaceState !== "function") return;
  const proj = currentProject();
  if (!proj && ui.mode !== "hq") return;
  try {
    const u = new URL(location.href);
    const params = new URLSearchParams();
    const lang = queryLanguage();
    if (lang) params.set("lang", lang);
    if (ui.mode === "hq") {
      params.set("mode", "hq");
    } else {
      params.set("project", proj.id);
      params.set("mode", ui.mode);
      if (ui.view === "canvas") params.set("view", "canvas");
    }
    if (ui.mode === "design" && proj) {
      const m = designModel(proj);
      if (m.bundle?.id) params.set("review", m.bundle.id);
      if (m.item?.id) params.set("item", m.item.id);
      const df = ui.bucketFilter.design;
      if (df && df !== "active") params.set("filter", df);
      if (ui.drawerOpen && m.item && !m.item.isTechnicalPolish) params.set("drawer", "1");
    } else if (ui.mode === "reels") {
      if (ui.reelId) params.set("reel", ui.reelId);
      const rf = ui.bucketFilter.reels;
      if (rf && rf !== "active") params.set("filter", rf);
    } else if (ui.mode === "texts") {
      if (ui.textKey) params.set("text", ui.textKey);
      const tf = ui.bucketFilter.texts;
      if (tf && tf !== "active") params.set("filter", tf);
    }
    const nextSearch = `?${params.toString()}`;
    const nextHref = `${u.pathname}${nextSearch}`;
    if (`${location.pathname}${location.search}` !== nextHref || location.hash) {
      history.replaceState(null, "", nextHref);
    }
  } catch {}
}

export function saveSessionState() {
  const proj = currentProject();
  if (!proj) return;
  if (ui.bundleId) {
    sessionStore.bundleByProject[proj.id] = ui.bundleId;
    const bundle = (proj.bundles || []).find((b) => b.id === ui.bundleId);
    if (bundle) {
      const items = filteredItems(bundle, proj);
      const item = items[ui.designIdx];
      if (item?.id) sessionStore.itemByBundle[`${proj.id}::${bundle.id}`] = item.id;
    }
  }
  sessionStore.drawerOpen = Boolean(ui.drawerOpen);
  if (ui.reelId) sessionStore.reelByProject[proj.id] = ui.reelId;
  sessionStore.reelTab = ui.reelTab === "script" ? "script" : "notes";
  if (ui.textKey) sessionStore.textByProject[proj.id] = ui.textKey;
  persistSessionStore();
  syncUrlFromState();
}
