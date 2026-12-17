#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const ENGINE_IMPORT_BOUNDARY = [
  "packages/core",
  "packages/band-align",
  "packages/inspector",
  "packages/server",
  "packages/web",
  "packages/visual-engine",
  "packages/e2e-engine",
  "bin",
];

export const DEFAULT_OSS_SCAN_DIRS = [
  ...ENGINE_IMPORT_BOUNDARY, "packages/video-engine", "scripts", "fixtures", "assets",
  "docs", "projects/_template", "tests", "skills", ".github",
];

const DEFAULT_SCAN_PATHS = [
  ...DEFAULT_OSS_SCAN_DIRS, "package.json", "package-lock.json",
  "README.md", "CHANGELOG.md", "ARCHITECTURE.md", "SECURITY.md", "CONTRIBUTING.md", "AGENTS.md", "LICENSE", ".gitignore",
];

const RULES = [
  {
    id: "hardcoded-personal-path",
    regex: /(?:\/Volumes\/|\/(?:Users|home)\/[a-zA-Z0-9._-]+|[A-Z]:[\\/]+Users[\\/]+)/i,
    message: "Hardcoded personal filesystem path detected",
  },
  {
    id: "private-tailscale-domain",
    regex: /\.ts\.net\b/i,
    message: "Private Tailscale domain detected",
  },
  {
    id: "possible-secret",
    regex: /\b(?:sk-|ghp_|AIza|xox[baprs]-)[A-Za-z0-9_-]{12,}/,
    message: "Possible API token detected",
  },
];

function readDenyTerms() {
  const file = process.env.STUDIO_OSS_DENY_FILE || path.join(os.homedir(), ".config", "pstack-safety", "deny.txt");
  try {
    return fs.readFileSync(file, "utf8").split(/\r?\n/)
      .map(line => line.trim().toLowerCase())
      .filter(term => term && !term.startsWith("#"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".git") walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function syntheticFixture(file, line) {
  return /^tests\/.*\.test\.mjs$/.test(file)
    && /["']\s*\+\s*["']/.test(line)
    && /\/\/ oss-boundary-ignore\s*$/.test(line);
}

function stripJsCommentsPreserveLines(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let quote = null;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < n) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function checkOssBoundary({ rootDir = REPO_ROOT, scanDirs = DEFAULT_SCAN_PATHS } = {}) {
  const violations = [];
  const denyTerms = readDenyTerms();
  let filesScanned = 0;

  for (const relPath of scanDirs) {
    const scanPath = path.join(rootDir, relPath);
    if (!fs.existsSync(scanPath)) continue;
    const files = fs.statSync(scanPath).isDirectory() ? walkFiles(scanPath) : [scanPath];
    for (const file of files) {
      filesScanned++;
      const relFile = path.relative(rootDir, file).split(path.sep).join("/");
      const content = /\.(mp4|png)$/i.test(file) ? "" : fs.readFileSync(file, "utf8");
      if (ENGINE_IMPORT_BOUNDARY.some(dir => relFile.startsWith(dir + "/")) && /\.[cm]?[jt]sx?$/.test(file)) {
        const codeOnly = stripJsCommentsPreserveLines(content);
        const multiImportRe = /^[ \t]*import\s*(?:[^;"'`()]*?\bfrom\s*)?["'][^"']*video-engine\//gm;
        let multiMatch;
        while ((multiMatch = multiImportRe.exec(codeOnly)) !== null) {
          const lineNum = codeOnly.slice(0, multiMatch.index).split(/\r?\n/).length;
          violations.push({
            file: relFile,
            line: lineNum,
            rule: "static-private-video-engine-import",
            message: "Load optional video-engine modules dynamically",
          });
        }
      }
      const lines = content.split(/\r?\n/);
      for (let i = -1; i < lines.length; i++) {
        const line = i < 0 ? relFile : lines[i];
        if (syntheticFixture(relFile, line)) continue;
        for (const rule of RULES) {
          if (rule.regex.test(line)) {
            violations.push({ file: relFile, line: i + 1, rule: rule.id, message: rule.message });
          }
        }
        const lower = line.toLowerCase();
        if (denyTerms.some(term => lower.includes(term))) {
          violations.push({ file: relFile, line: i + 1, rule: "private-term", message: "External deny-list term detected" });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    filesScanned,
    violations,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = checkOssBoundary();
  if (!result.ok) {
    console.error(`OSS boundary check FAILED (${result.violations.length} violation(s) across ${result.filesScanned} file(s)):`);
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`OSS boundary check PASSED (${result.filesScanned} files scanned, 0 violations).`);
}
