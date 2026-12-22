import fs from "node:fs";
import path from "node:path";
import {
  PROJECTS_DIR,
  resolveConfinedFile,
  withProjectFileLock,
  assertSafeSegment,
  ensureDir,
  readJsonSafe,
  resolveInside,
  slugify,
  writeJsonAtomic,
} from "./storage.mjs";

export { withProjectFileLock };

export function projectDir(projectId, rootDir = PROJECTS_DIR) {
  const id = assertSafeSegment(projectId, "projectId");
  return resolveInside(rootDir, id);
}

function isDirectory(file) {
  return Boolean(file && fs.statSync(file, { throwIfNoEntry: false })?.isDirectory());
}

// Check existing symlink ancestors too, including when the destination is new.
function checkedPath(base, entry) {
  const full = resolveInside(base, entry);
  let ancestor = full;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false }) && ancestor !== path.resolve(base)) {
    ancestor = path.dirname(ancestor);
  }
  resolveInside(fs.realpathSync(base), fs.realpathSync(ancestor));
  return full;
}

function hasLocalProjectData(dir) {
  const bDir = path.join(dir, "bundles");
  if (isDirectory(bDir)) {
    const entries = fs.readdirSync(bDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === "_archive") {
        const archived = fs.readdirSync(path.join(bDir, "_archive"), { withFileTypes: true });
        if (archived.some((a) => a.isDirectory())) return true;
      } else if (!e.name.startsWith(".") && fs.existsSync(path.join(bDir, e.name, "review-bundle.json"))) {
        return true;
      }
    }
  }
  const reels = readJsonSafe(path.join(dir, "reels", "catalog.json"), null);
  if (Array.isArray(reels?.items) && reels.items.length > 0) return true;
  const texts = readJsonSafe(path.join(dir, "texts", "catalog.json"), null);
  if (Array.isArray(texts?.items) && texts.items.length > 0) return true;
  const anns = path.join(dir, "annotations.jsonl");
  if (fs.existsSync(anns) && fs.statSync(anns).size > 0) return true;
  const rDir = path.join(dir, "recordings");
  if (isDirectory(rDir)) {
    const archivedRecs = readJsonSafe(path.join(rDir, "archive.json"), null);
    if (Array.isArray(archivedRecs?.items) && archivedRecs.items.length > 0) return true;
    const entries = fs.readdirSync(rDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && fs.existsSync(path.join(rDir, e.name, "meta.json"))) {
        return true;
      }
    }
  }
  return false;
}

function resolveDataDir(raw, dir) {
  if (!isDirectory(raw?.repoPath) || raw.dataDir === "local") return dir;
  if (!raw.dataDir) {
    if (!isDirectory(path.join(raw.repoPath, ".studio"))) return dir;
    // Never silently hide existing local project data when .studio/ is created without explicit migration
    if (hasLocalProjectData(dir)) return dir;
  }
  const dataDir = checkedPath(raw.repoPath, raw.dataDir || ".studio");
  if (fs.existsSync(dataDir) && (!isDirectory(dataDir) || fs.realpathSync(dataDir) === fs.realpathSync(raw.repoPath))) {
    throw new Error("dataDir must be a directory inside repoPath");
  }
  return dataDir;
}

export function projectDataDir(projectId, rootDir = PROJECTS_DIR) {
  const dir = projectDir(projectId, rootDir);
  return resolveDataDir(readJsonSafe(path.join(dir, "project.json"), null), dir);
}

function readStore(dir, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name + ".json"), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

// The journal commits both snapshots together. Readers see the committed pair
// even if a process exits between renames. The next writer finishes the move.
export function readCatalogSnapshot(dir, name) {
  return readStore(dir, ".archive-pending")?.[name] ?? readStore(dir, name) ?? { items: [] };
}

function commitCatalogArchive(dir, transaction) {
  writeJsonAtomic(path.join(dir, ".archive-pending.json"), transaction);
  finishArchive(dir, transaction);
}

function finishArchive(dir, transaction) {
  writeJsonAtomic(path.join(dir, "archive.json"), transaction.archive);
  writeJsonAtomic(path.join(dir, "catalog.json"), transaction.catalog);
  fs.unlinkSync(path.join(dir, ".archive-pending.json"));
}

export function withCatalogWrite(dir, write) {
  ensureDir(dir);
  return withProjectFileLock(path.join(dir, ".catalog.lock"), () => {
    const pending = readStore(dir, ".archive-pending");
    if (pending) finishArchive(dir, pending);
    return write();
  });
}

export function archiveCatalogItems(dir, eligible, { dryRun, newestFirst = false }) {
  function archive() {
    const catalog = readCatalogSnapshot(dir, "catalog");
    const settled = [];
    const active = [];
    for (const item of catalog.items) {
      if (eligible(item)) settled.push(item);
      else active.push(item);
    }
    if (settled.length && !dryRun) {
      const previous = readCatalogSnapshot(dir, "archive");
      const now = new Date().toISOString();
      const moved = settled.map(item => ({ ...item, archivedAt: now }));
      const items = newestFirst ? [...moved, ...previous.items] : [...previous.items, ...moved];
      commitCatalogArchive(dir, {
        archive: { ...previous, updatedAt: now, items },
        catalog: { ...catalog, updatedAt: now, items: active },
      });
    }
    return settled.map(({ id, title }) => ({ id, title }));
  }
  if (dryRun || !fs.existsSync(dir)) return archive();
  return withCatalogWrite(dir, archive);
}

export function listProjects(rootDir = PROJECTS_DIR) {
  if (!fs.existsSync(rootDir)) return [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  const projects = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name.startsWith(".")) continue;
    const manifestPath = path.join(rootDir, e.name, "project.json");
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const proj = loadProject(e.name, rootDir);
      if (proj) projects.push(proj);
    } catch {
      // One misconfigured project (e.g. bad .studio symlink) must not break state for other projects.
    }
  }
  return projects.sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0;
    const bPinned = b.pinned ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    return a.name.localeCompare(b.name, "pt-BR");
  });
}

function brandLogo(manifest, dir) {
  const name = manifest.brand?.logoPath;
  if (typeof name !== "string" || !/\.(svg|png|webp|jpe?g)$/i.test(name)) return null;
  return resolveConfinedFile(manifest.repoPath || dir, name);
}

export function resolveBrandLogoFile(projectId, rootDir = PROJECTS_DIR) {
  const dir = projectDir(projectId, rootDir);
  return brandLogo(readJsonSafe(path.join(dir, "project.json"), {}), dir);
}

export function loadProject(projectId, rootDir = PROJECTS_DIR) {
  const dir = projectDir(projectId, rootDir);
  const manifestPath = path.join(dir, "project.json");
  const raw = readJsonSafe(manifestPath, null);
  if (!raw) return null;

  const dataDir = resolveDataDir(raw, dir);
  let tasteMarkdown = "";
  for (const base of new Set([dataDir, dir])) {
    try {
      const tastePath = checkedPath(base, "taste-rules.md");
      if (!fs.statSync(tastePath, { throwIfNoEntry: false })?.isFile()) continue;
      tasteMarkdown = fs.readFileSync(tastePath, "utf8");
      break;
    } catch {
      // The optional local rules may be unavailable while the repo is changing.
    }
  }
  const tasteRules = tasteMarkdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim());

  const { logoSvg, ...manifest } = raw;
  const hasBrandLogo = Boolean(brandLogo(raw, dir));

  const rawGuides = Array.isArray(raw.styleGuides) ? raw.styleGuides : [];
  const styleGuides = rawGuides
    .map((entry) => {
      const p = typeof entry === "string" ? entry.trim() : String(entry?.path || "").trim();
      if (!p) return null;
      const resolvedPath = resolveConfinedFile(raw.repoPath || dir, p);
      let exists = false;
      let bytes = 0;
      let updatedAt = null;
      try {
        const st = resolvedPath && fs.statSync(resolvedPath);
        if (st?.isFile()) {
          exists = true;
          bytes = st.size;
          updatedAt = st.mtime.toISOString();
        }
      } catch {}
      const label = (typeof entry === "object" && entry?.label ? String(entry.label).trim() : "") || path.basename(p);
      return { path: p, resolvedPath, label, exists, bytes, updatedAt };
    })
    .filter(Boolean);

  return {
    ...manifest,
    id: raw.id || projectId,
    dir,
    dataDir,
    isRepoFirst: dataDir !== dir,
    repoExists: isDirectory(raw.repoPath),
    hasBrandLogo,
    tasteRules,
    tasteMarkdown,
    styleGuides,
  };
}

export function readProjectStyleGuides(projectId, rootDir = PROJECTS_DIR, { maxBytesPerFile = 32000 } = {}) {
  const proj = loadProject(projectId, rootDir);
  if (!proj) throw new Error(`Project not found: ${projectId}`);
  return (proj.styleGuides || []).map((g) => {
    if (g.resolvedPath) {
      try { return { ...g, ...readGuideFile(g.resolvedPath, maxBytesPerFile) }; } catch {}
    }
    return { ...g, exists: false, content: "", truncated: false };
  });
}

const CANONICAL_GUIDES = [
  ["DESIGN.md", "design"],
  ["VOICE.md", "voice"],
  ["BRAND.md", "voice"],
  ["docs/brand-voice.md", "voice"],
  ["STORYBOARD.md", "storyboard"],
  ["docs/storyboard.md", "storyboard"],
];

function readGuideFile(file, maxBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const st = fs.fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(st.size, maxBytes));
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const truncated = st.size > n;
    return {
      exists: true,
      content: new TextDecoder().decode(bytes.subarray(0, n), { stream: truncated }),
      truncated,
      updatedAt: st.mtime.toISOString(),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readProjectGuideDocs(projectId, rootDir = PROJECTS_DIR, { maxBytesPerFile = 48000 } = {}) {
  const dir = projectDir(projectId, rootDir);
  const raw = readJsonSafe(path.join(dir, "project.json"), null);
  if (!raw) throw new Error(`Project not found: ${projectId}`);
  if (!Number.isSafeInteger(maxBytesPerFile) || maxBytesPerFile < 0) throw new Error("Invalid guide byte limit");
  const repo = isDirectory(raw.repoPath) ? path.resolve(raw.repoPath) : null;
  const roots = repo ? [repo, dir] : [dir];
  const seen = new Set();
  const docs = [];

  function add(entry, category, bases, explicit = false) {
    const name = typeof entry === "string" ? entry.trim() : String(entry?.path || "").trim();
    if (!name) return;
    let missing;
    for (const base of new Set(bases)) {
      const full = path.resolve(base, name);
      const inRepo = repo && (full === repo || full.startsWith(repo + path.sep));
      const root = inRepo ? repo : dir;
      const source = inRepo ? "repo" : "project";
      const relPath = path.relative(root, full);
      const label = entry.label || path.basename(name);
      const doc = { id: `${source}/${relPath}`, label, category, path: full, relPath, source };
      missing ??= doc;
      try {
        checkedPath(root, full);
        if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) continue;
        const real = fs.realpathSync(full);
        if (seen.has(real)) return;
        docs.push({ ...doc, ...readGuideFile(real, maxBytesPerFile) });
        seen.add(real);
        return;
      } catch {
        // Continue to the local fallback for a missing or inaccessible guide.
      }
    }
    if (explicit && !seen.has(missing.path)) {
      docs.push({ ...missing, exists: false, content: "", truncated: false, updatedAt: null });
      seen.add(missing.path);
    }
  }

  if (repo) {
    for (const [name, category] of CANONICAL_GUIDES) add(name, category, [repo]);
  }
  for (const entry of Array.isArray(raw.styleGuides) ? raw.styleGuides : []) {
    const name = typeof entry === "string" ? entry : entry?.path;
    if (resolveConfinedFile(raw.repoPath || dir, name, { allowMissing: true })) add(entry, "voice", [raw.repoPath || dir], true);
  }
  for (const entry of Array.isArray(raw.docs) ? raw.docs : []) add(entry, "doc", roots, true);
  const dataDir = resolveDataDir(raw, dir);
  add("taste-rules.md", "taste", [dataDir, dir]);
  add("video-rules.md", "voice", [dataDir, dir]);
  return docs;
}

export function updateProjectStyleGuides(projectId, guides, rootDir = PROJECTS_DIR) {
  const dir = projectDir(projectId, rootDir);
  const manifestPath = path.join(dir, "project.json");
  return withProjectFileLock(manifestPath + ".lock", () => {
    const raw = readJsonSafe(manifestPath, null);
    if (!raw) throw new Error(`Project not found: ${projectId}`);
    const seen = new Set();
    const normalized = [];
    for (const item of Array.isArray(guides) ? guides : []) {
      const p = typeof item === "string" ? item.trim() : String(item?.path || "").trim();
      if (!p || seen.has(p)) continue;
      if (!resolveConfinedFile(raw.repoPath || dir, p, { allowMissing: true })) {
        throw Object.assign(new Error("Invalid style guide path"), { statusCode: 400 });
      }
      seen.add(p);
      normalized.push(p);
    }
    const next = { ...raw, styleGuides: normalized };
    writeJsonAtomic(manifestPath, next);
    return loadProject(projectId, rootDir);
  });
}

const SAFE_THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,255}$/;

function normalizeThreadId(value) {
  if (typeof value !== "string") throw Object.assign(new Error("Invalid t3ThreadId"), { statusCode: 400 });
  const clean = value.trim();
  if (!clean) return "";
  if (!SAFE_THREAD_ID_RE.test(clean)) {
    throw Object.assign(new Error("Invalid t3ThreadId (use alphanumeric, ':', '.', '_' or '-', without leading '-')"), { statusCode: 400 });
  }
  return clean;
}

function normalizeThreadUrl(value) {
  if (typeof value !== "string") throw Object.assign(new Error("Invalid t3ThreadUrl"), { statusCode: 400 });
  const clean = value.trim();
  if (!clean) return "";
  let parsed;
  try { parsed = new URL(clean); } catch { parsed = null; }
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Object.assign(new Error("Invalid t3ThreadUrl"), { statusCode: 400 });
  }
  return parsed.href;
}

export function updateProjectThread(projectId, { t3ThreadId, t3ThreadUrl } = {}, rootDir = PROJECTS_DIR) {
  const dir = projectDir(projectId, rootDir);
  const manifestPath = path.join(dir, "project.json");
  return withProjectFileLock(manifestPath + ".lock", () => {
    const raw = readJsonSafe(manifestPath, null);
    if (!raw) throw Object.assign(new Error(`Project not found: ${projectId}`), { statusCode: 404 });
    const next = { ...raw };
    const previousId = typeof raw.t3ThreadId === "string" ? raw.t3ThreadId.trim() : "";
    if (t3ThreadId !== undefined) {
      const cleanId = normalizeThreadId(t3ThreadId);
      if (cleanId) next.t3ThreadId = cleanId;
      else delete next.t3ThreadId;
      if (t3ThreadUrl === undefined && cleanId !== previousId) delete next.t3ThreadUrl;
    }
    if (t3ThreadUrl !== undefined) {
      const cleanUrl = normalizeThreadUrl(t3ThreadUrl);
      if (cleanUrl) next.t3ThreadUrl = cleanUrl;
      else delete next.t3ThreadUrl;
    }
    writeJsonAtomic(manifestPath, next);
    return loadProject(projectId, rootDir);
  });
}

export function createProject(input, rootDir = PROJECTS_DIR) {
  const id = assertSafeSegment(input.id ? slugify(input.id) : slugify(input.name), "projectId");
  const dir = resolveInside(rootDir, id);
  if (fs.existsSync(path.join(dir, "project.json"))) {
    throw new Error(`Project already exists: ${id}`);
  }

  const template = readJsonSafe(path.join(rootDir, "_template", "project.json"), {});
  const cleanThreadId = input.t3ThreadId !== undefined && input.t3ThreadId !== null && input.t3ThreadId !== ""
    ? normalizeThreadId(String(input.t3ThreadId)) : "";
  const cleanThreadUrl = input.t3ThreadUrl !== undefined && input.t3ThreadUrl !== null && input.t3ThreadUrl !== ""
    ? normalizeThreadUrl(String(input.t3ThreadUrl)) : "";
  const manifest = {
    ...template,
    id,
    name: String(input.name || id).trim(),
    ...(cleanThreadId && { t3ThreadId: cleanThreadId }),
    ...(cleanThreadUrl && { t3ThreadUrl: cleanThreadUrl }),
    ...(input.dataDir ? { dataDir: input.dataDir } : {}),
    ...(Array.isArray(input.docs) ? { docs: input.docs } : {}),
    tagline: String(input.tagline || "").trim(),
    repoPath: String(input.repoPath || "").trim(),
    brand: {
      ...(template.brand || {}),
      logoPath: String(input.logoPath || template.brand?.logoPath || "").trim(),
      palette: {
        ...(template.brand?.palette || {}),
        ...(input.primaryColor ? { primary: input.primaryColor } : {}),
      },
    },
    compliance: {
      forbiddenTerms: Array.isArray(input.forbiddenTerms) ? input.forbiddenTerms : [],
      forbiddenPairs: Array.isArray(input.forbiddenPairs) ? input.forbiddenPairs : [],
      rulesRef: String(input.rulesRef || "").trim(),
    },
    styleGuides: Array.isArray(input.styleGuides) ? input.styleGuides.filter(entry => typeof entry === "string" ? entry.trim() : entry?.path) : [],
  };
  const dataDir = resolveDataDir(manifest, dir);
  for (const folder of ["bundles", "reels", "renders"]) ensureDir(path.join(dataDir, folder));
  writeJsonAtomic(path.join(dir, "project.json"), manifest);
  const tastePath = checkedPath(dataDir, "taste-rules.md");
  if (!fs.existsSync(tastePath)) {
    fs.writeFileSync(
      tastePath,
      `# Review and compliance rules · ${manifest.name}\n\n- Record lasting review decisions here.\n`,
      "utf8"
    );
  }
  return loadProject(id, rootDir);
}

export function appendTasteRule(projectId, ruleText, rootDir = PROJECTS_DIR) {
  const clean = String(ruleText || "").replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("Rule text is empty");
  const project = loadProject(projectId, rootDir);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const dataDir = ensureDir(project.dataDir);
  const tastePath = checkedPath(dataDir, "taste-rules.md");
  const prev = project.tasteMarkdown || `# Review rules · ${projectId}\n\n`;
  if (prev.toLowerCase().includes(clean.toLowerCase())) {
    return loadProject(projectId, rootDir);
  }
  const next = prev.replace(/\s*$/, "\n") + `- ${clean}\n`;
  fs.writeFileSync(tastePath, next, "utf8");
  return loadProject(projectId, rootDir);
}

function normalizeForCheck(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function checkCompliance(project, text) {
  const hay = normalizeForCheck(text);
  const violations = [];
  const terms = project?.compliance?.forbiddenTerms || [];
  for (const term of terms) {
    if (!term) continue;
    if (hay.includes(normalizeForCheck(term))) {
      violations.push({ type: "forbidden_term", term, message: `Forbidden term detected: "${term}"` });
    }
  }
  const pairs = project?.compliance?.forbiddenPairs || [];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    if (pair.every((p) => hay.includes(normalizeForCheck(p)))) {
      violations.push({
        type: "forbidden_pair",
        pair,
        message: `Forbidden combination: "${pair.join('" + "')}"`,
      });
    }
  }
  return {
    ok: violations.length === 0,
    violations,
  };
}
