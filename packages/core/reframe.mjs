import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import {
  PROJECTS_DIR,
  ensureDir,
  loadStudioConfig,
  newId,
  readJsonLines,
  readJsonSafe,
  writeJsonAtomic,
  writeJsonLinesAtomic,
} from "./storage.mjs";
import { checkCompliance, loadProject, projectDataDir, readProjectStyleGuides } from "./projects.mjs";
import { listTexts, upsertText } from "./texts.mjs";
import { listReels, updateReelStatus } from "./reels.mjs";

const MAX_HISTORY_ENTRIES = 200;
const MAX_UNDO_ENTRIES = 50;
const EDITABLE_SOURCE_EXTS = new Set([".md", ".markdown", ".mdx", ".txt", ".text", ".rst", ".adoc"]);

export function hashText(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function makeConflictError(message, code = "REFRAME_CONFLICT") {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = code;
  return err;
}

function commonSuffixLen(a, b) {
  let c = 0;
  let ia = a.length - 1;
  let ib = b.length - 1;
  while (ia >= 0 && ib >= 0 && a[ia] === b[ib]) {
    c += 1;
    ia -= 1;
    ib -= 1;
  }
  return c;
}

function commonPrefixLen(a, b) {
  let c = 0;
  const m = Math.min(a.length, b.length);
  while (c < m && a[c] === b[c]) c += 1;
  return c;
}

function buildParagraphFlattenedMap(raw) {
  const chars = [];
  const flatToRaw = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\n" && raw[i + 1] === "\n") {
      while (i < raw.length && raw[i] === "\n") i += 1;
      continue;
    }
    chars.push(raw[i]);
    flatToRaw.push(i);
    i += 1;
  }
  return { flat: chars.join(""), flatToRaw };
}

function scoreCandidate(text, idx, exactLen, prefix, suffix, hintStart) {
  const rawBefore = text.slice(Math.max(0, idx - Math.max(prefix.length * 2, 48)), idx);
  const rawAfter = text.slice(idx + exactLen, Math.min(text.length, idx + exactLen + Math.max(suffix.length * 2, 48)));
  const flatBefore = rawBefore.replace(/\n{2,}/g, "");
  const flatAfter = rawAfter.replace(/\n{2,}/g, "");
  const preScore = Math.max(
    commonSuffixLen(rawBefore, prefix),
    commonSuffixLen(flatBefore, prefix)
  );
  const sufScore = Math.max(
    commonPrefixLen(rawAfter, suffix),
    commonPrefixLen(flatAfter, suffix)
  );
  const distPenalty = typeof hintStart === "number" ? Math.abs(idx - hintStart) / Math.max(1, text.length) : 0;
  return {
    preScore,
    sufScore,
    total: (preScore + sufScore) * 10 - distPenalty,
  };
}

/**
 * Locates a quote `{ exact, prefix?, suffix?, start?, end? }` inside `fullText`.
 * Supports both direct matches and selections spanning `\n\n` paragraph breaks rendered as `<p>`.
 * Returns `{ start, end, matchedText }` or `null` when not found cleanly.
 */
export function resolveQuoteRange(fullText, quote) {
  const text = String(fullText ?? "");
  const exact = String(quote?.exact ?? "");
  if (!exact) return null;
  const prefix = String(quote?.prefix ?? "");
  const suffix = String(quote?.suffix ?? "");
  const hintStart = typeof quote?.start === "number" ? quote.start : null;

  // 1. Direct exact occurrences in raw text
  const cands = [];
  let pos = 0;
  while (pos <= text.length - exact.length) {
    const found = text.indexOf(exact, pos);
    if (found === -1) break;
    cands.push(found);
    pos = found + 1;
  }

  if (cands.length === 1) {
    const idx = cands[0];
    return { start: idx, end: idx + exact.length, matchedText: text.slice(idx, idx + exact.length) };
  }

  if (cands.length > 1) {
    const scored = cands
      .map((idx) => ({ idx, ...scoreCandidate(text, idx, exact.length, prefix, suffix, hintStart) }))
      .sort((a, b) => b.total - a.total);
    // Require prefix/suffix or hint disambiguation when duplicates exist
    if (scored[0].total > scored[1].total) {
      const idx = scored[0].idx;
      return { start: idx, end: idx + exact.length, matchedText: text.slice(idx, idx + exact.length) };
    }
    return null;
  }

  // 2. Fallback for selections spanning paragraph breaks (`\n\n` stripped in DOM `<p>` concatenation)
  const { flat, flatToRaw } = buildParagraphFlattenedMap(text);
  const flatExact = exact.replace(/\n{2,}/g, "");
  if (!flatExact) return null;
  const flatCands = [];
  pos = 0;
  while (pos <= flat.length - flatExact.length) {
    const found = flat.indexOf(flatExact, pos);
    if (found === -1) break;
    flatCands.push(found);
    pos = found + 1;
  }
  if (!flatCands.length) return null;
  let chosen = flatCands[0];
  if (flatCands.length > 1) {
    const scored = flatCands
      .map((idx) => ({ idx, ...scoreCandidate(flat, idx, flatExact.length, prefix, suffix, hintStart) }))
      .sort((a, b) => b.total - a.total);
    if (scored[0].total <= scored[1].total) return null;
    chosen = scored[0].idx;
  }
  const rawStart = flatToRaw[chosen];
  const rawEnd = flatToRaw[chosen + flatExact.length - 1] + 1;
  return { start: rawStart, end: rawEnd, matchedText: text.slice(rawStart, rawEnd) };
}

export function tokenizeCommand(cmdStr) {
  const input = String(cmdStr || "").trim();
  if (!input) return [];
  const tokens = [];
  let cur = "";
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      cur += input[i + 1];
      i += 1;
      hasToken = true;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error("Invalid reframeCommand: unclosed quote");
  if (hasToken) tokens.push(cur);
  return tokens;
}

export function extractJsonObject(rawText) {
  const s = String(rawText || "").trim();
  if (!s) throw new Error("Empty response from the Reframe provider");
  try {
    return JSON.parse(s);
  } catch {}
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {}
  }
  const firstBrace = s.indexOf("{");
  const lastBrace = s.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const slice = s.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(slice);
    } catch {}
  }
  throw new Error("The Reframe provider returned invalid JSON");
}

function trimSurroundingDoc(fullText, quote, maxChars = 2400) {
  const text = String(fullText || "");
  if (text.length <= maxChars) return text;
  const hit = resolveQuoteRange(text, quote);
  if (!hit) return text.slice(0, maxChars);
  const half = Math.floor((maxChars - (hit.end - hit.start)) / 2);
  const start = Math.max(0, hit.start - Math.max(200, half));
  const end = Math.min(text.length, hit.end + Math.max(200, half));
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function buildReframePrompt({
  projectName = "",
  targetType = "text_doc",
  title = "",
  quote = {},
  surroundingDoc = "",
  contextDigest = "",
  tasteRules = [],
  styleGuides = [],
  compliance = {},
  answers = [],
  forceVariants = false,
}) {
  const exact = String(quote?.exact || "").trim();
  const prefix = String(quote?.prefix || "");
  const suffix = String(quote?.suffix || "");
  const docSlice = trimSurroundingDoc(surroundingDoc, quote, 2400);
  const guidesText = (styleGuides || [])
    .filter((g) => g.content)
    .map((g) => `### Guia: ${g.label}\n${String(g.content).slice(0, 1800)}`)
    .join("\n\n")
    .slice(0, 4200);
  const allTasteRules = tasteRules || [];
  if (allTasteRules.length > 20) {
    console.warn(`[reframe] tasteRules truncated: keeping latest 20 of ${allTasteRules.length}`);
  }
  const tasteText = allTasteRules.slice(-20).map((r) => `- ${r}`).join("\n");
  const forbiddenTerms = (compliance?.forbiddenTerms || []).filter(Boolean);
  const forbiddenPairs = (compliance?.forbiddenPairs || []).filter((p) => Array.isArray(p) && p.length >= 2);
  const answersText = (answers || [])
    .filter((a) => a && a.answer)
    .map((a) => `- ${a.prompt || a.id || "Preferência"}: ${a.answer}`)
    .join("\n");

  const allowClarify = !forceVariants && (!answers || answers.length === 0);

  return [
    "Você é um editor de copy/texto cirúrgico integrado a um estúdio criativo.",
    "Sua tarefa: reescrever apenas o trecho selecionado abaixo para que ele encaixe perfeitamente no lugar do trecho original dentro do parágrafo, mantendo o mesmo idioma do original.",
    "",
    "Regras:",
    "1. Responda apenas com um objeto JSON válido (sem markdown, sem explicação fora do JSON).",
    "2. Não use nenhum termo vetado ou mistura vetada de Compliance.",
    "3. Cada variação deve ser uma substituição direta (drop-in) do trecho selecionado — não repita o prefixo/sufixo que já está fora da seleção, e não adicione aspas extras que não existiam.",
    allowClarify
      ? [
          "4. Modo automático (baixa vs alta ambiguidade):",
          '   - Se a intenção de melhoria for clara pelo contexto (baixa ambiguidade — maioria dos casos), responda diretamente com {"mode":"variants","variants":[...3 variações contrastantes...]}.',
          '   - Se o trecho for muito aberto/ambíguo e precisar de calibragem rápida (ex.: direção de tom, público ou objetivo muito incertos), responda com {"mode":"clarify","reason":"1 frase curta","questions":[...2 a 3 perguntas curtas com 3 opções curtas cada...]}.',
        ].join("\n")
      : '4. Responda no modo "variants" com exatamente 3 variações bem contrastantes entre si.',
    "",
    "ESQUEMA JSON:",
    'Modo variants: {"mode":"variants","variants":[{"id":"v1","label":"Rótulo curto (1-2 palavras)","text":"substituição exata","rationale":"1 frase curta do porquê"},{"id":"v2",...},{"id":"v3",...}]}',
    allowClarify
      ? 'Modo clarify:  {"mode":"clarify","reason":"frase curta","questions":[{"id":"q1","prompt":"Pergunta curta?","options":["Opção A","Opção B","Opção C"]},{"id":"q2","prompt":"...","options":["...","...","..."]}]}'
      : "",
    "",
    `PROJETO: ${projectName || "Studio"} · SUPERFÍCIE: ${targetType}${title ? ` · TÍTULO: ${title}` : ""}`,
    contextDigest ? `CONTEXTO / BRIEF:\n${contextDigest}` : "",
    forbiddenTerms.length ? `Termos vetados (não usar): ${forbiddenTerms.join(" | ")}` : "",
    forbiddenPairs.length ? `MISTURAS VETADAS: ${forbiddenPairs.map((p) => p.join(" + ")).join(" ; ")}` : "",
    tasteText ? `REGRAS DE GOSTO DO PROJETO:\n${tasteText}` : "",
    guidesText ? `GUIAS DE ESTILO:\n${guidesText}` : "",
    answersText ? `CALIBRAGEM DO USUÁRIO:\n${answersText}` : "",
    `TEXTO AO REDOR:\n${docSlice}`,
    prefix || suffix ? `COSTURA IMEDIATA: "${prefix}" [<<< TRECHO SELECIONADO >>>] "${suffix}"` : "",
    `TRECHO SELECIONADO PARA REFRAME:\n${exact}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function runCommandProvider(cmdStr, prompt, timeoutMs = 25000) {
  const argv = tokenizeCommand(cmdStr);
  if (!argv.length) throw new Error("reframeCommand is empty");
  const [bin, ...args] = argv;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGTERM"); } catch {}
      reject(new Error(`Reframe timed out (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Could not run the Reframe provider (${bin}): ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString("utf8").trim();
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code !== 0 && !stdout) {
        reject(new Error(`Reframe provider failed (${code}): ${stderr.slice(0, 200) || "no details"}`));
        return;
      }
      resolve({ rawText: stdout || stderr, provider: `cli:${path.basename(bin)}` });
    });
    child.stdin.end(prompt, "utf8");
  });
}

async function runHttpProvider(urlStr, payload, timeoutMs = 25000) {
  const u = new URL(urlStr);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("reframeUrl must use http:// or https://");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(u.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 180)}`);
    return { rawText: text, provider: `http:${u.host}` };
  } finally {
    clearTimeout(timer);
  }
}

function reframeDir(projectId, rootDir = PROJECTS_DIR) {
  return path.join(projectDataDir(projectId, rootDir), "reframe");
}

function historyPath(projectId, rootDir = PROJECTS_DIR) {
  return path.join(reframeDir(projectId, rootDir), "history.jsonl");
}

function undoPath(projectId, rootDir = PROJECTS_DIR) {
  return path.join(reframeDir(projectId, rootDir), "undo.json");
}

function appendHistory(projectId, entry, rootDir = PROJECTS_DIR) {
  const filePath = historyPath(projectId, rootDir);
  ensureDir(path.dirname(filePath));
  const rows = readJsonLines(filePath);
  rows.push(entry);
  const trimmed = rows.length > MAX_HISTORY_ENTRIES ? rows.slice(rows.length - MAX_HISTORY_ENTRIES) : rows;
  writeJsonLinesAtomic(filePath, trimmed);
}

export function listReframeHistory(projectId, rootDir = PROJECTS_DIR) {
  return readJsonLines(historyPath(projectId, rootDir));
}

function loadTargetContext(projectId, targetType, targetId, rootDir = PROJECTS_DIR) {
  if (targetType === "text_doc") {
    const doc = listTexts(projectId, rootDir).find((d) => d.id === targetId);
    if (!doc) throw new Error(`Text not found: ${targetId}`);
    return {
      targetType: "text_doc",
      targetId: doc.id,
      field: "body",
      title: doc.title,
      body: doc.body || "",
      contextDigest: doc.contextDigest || "",
      sourceRef: doc.sourceRef || "",
      sourceThreadId: doc.sourceThreadId || "",
      callbackUrl: doc.callbackUrl || "",
      doc,
    };
  }
  if (targetType === "reel") {
    const reel = listReels(projectId, rootDir).find((r) => r.id === targetId);
    if (!reel) throw new Error(`Reel not found: ${targetId}`);
    return {
      targetType: "reel",
      targetId: reel.id,
      field: "script",
      title: reel.title,
      body: reel.script || "",
      contextDigest: reel.hook ? `Gancho: ${reel.hook} · Público: ${reel.audience || "Geral"}` : "",
      sourceRef: "",
      sourceThreadId: reel.sourceThreadId || "",
      callbackUrl: reel.callbackUrl || "",
      reel,
    };
  }
  throw new Error(`Unsupported Reframe target: ${targetType}`);
}

function resolveExistingSourceFile(proj, sourceRef) {
  const ref = String(sourceRef || "").trim();
  if (!ref || ref.includes("\0")) return null;
  if (!proj?.repoPath || !fs.existsSync(proj.repoPath)) return null;
  const ext = path.extname(ref).toLowerCase();
  if (!EDITABLE_SOURCE_EXTS.has(ext)) return null;
  let realRepo;
  try {
    realRepo = fs.realpathSync(proj.repoPath);
  } catch {
    return null;
  }
  const candidate = path.isAbsolute(ref) ? path.resolve(ref) : path.resolve(realRepo, ref);
  if (candidate !== realRepo && !candidate.startsWith(realRepo + path.sep)) return null;
  try {
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRepo && !realTarget.startsWith(realRepo + path.sep)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

function verifySeamIfProvided(text, hit, quote) {
  const prefix = String(quote?.prefix || "");
  const suffix = String(quote?.suffix || "");
  if (!prefix && !suffix) return true;
  const rawBefore = text.slice(Math.max(0, hit.start - Math.max(prefix.length * 2, 48)), hit.start);
  const rawAfter = text.slice(hit.end, Math.min(text.length, hit.end + Math.max(suffix.length * 2, 48)));
  const flatBefore = rawBefore.replace(/\n{2,}/g, "");
  const flatAfter = rawAfter.replace(/\n{2,}/g, "");
  const minPre = Math.min(prefix.length, 6);
  const minSuf = Math.min(suffix.length, 6);
  const preOk = !minPre || Math.max(commonSuffixLen(rawBefore, prefix), commonSuffixLen(flatBefore, prefix)) >= minPre;
  const sufOk = !minSuf || Math.max(commonPrefixLen(rawAfter, suffix), commonPrefixLen(flatAfter, suffix)) >= minSuf;
  return preOk && sufOk;
}

function writeTextFileAtomic(filePath, content) {
  let mode = null;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {}
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, mode !== null ? { encoding: "utf8", mode } : "utf8");
  fs.renameSync(tmp, filePath);
}

function normalizeProviderResponse(raw, proj, { forceVariants, hasAnswers }) {
  const data = typeof raw === "string" ? extractJsonObject(raw) : raw;
  if (!data || typeof data !== "object") {
    throw new Error("Invalid response from the Reframe provider");
  }
  const allowClarify = !forceVariants && !hasAnswers;
  if (data.mode === "clarify" && allowClarify && Array.isArray(data.questions) && data.questions.length > 0) {
    const questions = data.questions
      .slice(0, 3)
      .map((q, idx) => ({
        id: String(q?.id || `q${idx + 1}`).trim(),
        prompt: String(q?.prompt || q?.question || "").trim(),
        options: (Array.isArray(q?.options) ? q.options : [])
          .map((o) => String(o || "").trim())
          .filter(Boolean)
          .slice(0, 4),
      }))
      .filter((q) => q.prompt && q.options.length >= 2);
    if (questions.length > 0) {
      return {
        mode: "clarify",
        reason: String(data.reason || "").trim(),
        questions,
      };
    }
  }

  const rawVariants = Array.isArray(data.variants) ? data.variants : [];
  const seen = new Set();
  const variants = [];
  for (let i = 0; i < rawVariants.length && variants.length < 3; i += 1) {
    const v = rawVariants[i];
    const text = String(typeof v === "string" ? v : v?.text ?? "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const label = String(v?.label || "").trim().slice(0, 32);
    const rationale = String(v?.rationale || "").trim().slice(0, 180);
    variants.push({
      id: String(v?.id || `v${variants.length + 1}`).trim(),
      label,
      text,
      rationale,
      compliance: checkCompliance(proj, text),
    });
  }
  if (!variants.length) {
    throw new Error("The Reframe provider returned no valid variants");
  }
  return { mode: "variants", variants };
}

export async function generateReframe(
  projectId,
  input = {},
  { config = loadStudioConfig(), provider = null, rootDir = PROJECTS_DIR } = {}
) {
  const proj = loadProject(projectId, rootDir);
  if (!proj) throw new Error(`Project not found: ${projectId}`);

  const targetType = String(input.targetType || "text_doc");
  const targetId = String(input.targetId || "").trim();
  if (!["text_doc", "reel"].includes(targetType)) throw new Error(`Unsupported Reframe target: ${targetType}`);
  const ctx = targetId ? loadTargetContext(projectId, targetType, targetId, rootDir) : {
    targetType,
    targetId: "",
    field: "body",
    title: String(input.title || ""),
    body: String(input.surroundingDoc || ""),
    contextDigest: String(input.contextDigest || ""),
    sourceRef: "",
    sourceThreadId: "",
    callbackUrl: "",
  };

  const quote = input.quote && typeof input.quote === "object"
    ? {
        exact: String(input.quote.exact || ""),
        prefix: String(input.quote.prefix || ""),
        suffix: String(input.quote.suffix || ""),
        ...(typeof input.quote.start === "number" ? { start: input.quote.start } : {}),
        ...(typeof input.quote.end === "number" ? { end: input.quote.end } : {}),
      }
    : { exact: String(input.quote || "") };

  if (!quote.exact.trim()) throw new Error("Select some text to reframe");

  const surroundingDoc = String(input.surroundingDoc || ctx.body || quote.exact);
  const bodyHash = hashText(ctx.body || surroundingDoc);
  const contextDigest = String(input.contextDigest || ctx.contextDigest || "").trim();
  const answers = Array.isArray(input.answers) ? input.answers : [];
  const forceVariants = Boolean(input.forceVariants);
  const styleGuides = readProjectStyleGuides(projectId, rootDir, { maxBytesPerFile: 8000 });

  const prompt = buildReframePrompt({
    projectName: proj.name,
    targetType: ctx.targetType,
    title: ctx.title,
    quote,
    surroundingDoc,
    contextDigest,
    tasteRules: proj.tasteRules || [],
    styleGuides,
    compliance: proj.compliance || {},
    answers,
    forceVariants,
  });

  const startedAt = Date.now();
  const timeoutMs = Number(config.reframeTimeoutMs || 25000);
  let rawOut;
  let providerName = "custom";

  if (typeof provider === "function") {
    const res = await provider({
      projectId,
      targetType: ctx.targetType,
      targetId: ctx.targetId,
      quote,
      surroundingDoc,
      contextDigest,
      tasteRules: proj.tasteRules || [],
      styleGuides,
      compliance: proj.compliance || {},
      answers,
      forceVariants,
      prompt,
    });
    rawOut = res;
    providerName = "injected";
  } else if (String(config.reframeUrl || "").trim()) {
    const res = await runHttpProvider(
      String(config.reframeUrl).trim(),
      {
        projectId,
        targetType: ctx.targetType,
        targetId: ctx.targetId,
        quote,
        surroundingDoc,
        contextDigest,
        tasteRules: proj.tasteRules || [],
        styleGuides: styleGuides.map((g) => ({ label: g.label, content: g.content })),
        compliance: proj.compliance || {},
        answers,
        forceVariants,
        prompt,
      },
      timeoutMs
    );
    rawOut = res.rawText;
    providerName = res.provider;
  } else if (String(config.reframeCommand || "").trim()) {
    const res = await runCommandProvider(String(config.reframeCommand).trim(), prompt, timeoutMs);
    rawOut = res.rawText;
    providerName = res.provider;
  } else {
    const err = new Error("Configure reframeUrl or reframeCommand in studio.config.local.json.");
    err.statusCode = 503;
    throw err;
  }

  const normalized = normalizeProviderResponse(rawOut, proj, {
    forceVariants,
    hasAnswers: answers.length > 0,
  });
  const latencyMs = Date.now() - startedAt;
  const runId = newId("rfm");

  appendHistory(
    projectId,
    {
      runId,
      targetType: ctx.targetType,
      targetId: ctx.targetId,
      field: ctx.field,
      mode: normalized.mode,
      quoteExact: quote.exact.slice(0, 240),
      answers,
      variantCount: normalized.variants?.length || 0,
      questionCount: normalized.questions?.length || 0,
      provider: providerName,
      latencyMs,
      createdAt: new Date().toISOString(),
    },
    rootDir
  );

  return {
    ok: true,
    runId,
    provider: providerName,
    latencyMs,
    bodyHash,
    field: ctx.field,
    sourceThreadId: ctx.sourceThreadId,
    callbackUrl: ctx.callbackUrl,
    ...normalized,
  };
}

export function applyReframe(projectId, input = {}, rootDir = PROJECTS_DIR) {
  const proj = loadProject(projectId, rootDir);
  if (!proj) throw new Error(`Project not found: ${projectId}`);

  const targetType = String(input.targetType || "text_doc");
  const targetId = String(input.targetId || "").trim();
  const replacement = String(input.replacement ?? "");
  if (!targetId) throw new Error("targetId is required");
  if (!replacement.trim()) throw new Error("Replacement text is empty");

  const quote = input.quote && typeof input.quote === "object"
    ? input.quote
    : { exact: String(input.quote || "") };
  if (!String(quote.exact || "").trim()) throw new Error("quote.exact is required");

  const ctx = loadTargetContext(projectId, targetType, targetId, rootDir);
  const currentText = ctx.body;
  const currentHash = hashText(currentText);
  if (input.expectedBodyHash && input.expectedBodyHash !== currentHash) {
    throw makeConflictError("The text changed since Reframe started. Reload and try again.");
  }

  const hit = resolveQuoteRange(currentText, quote);
  if (!hit) {
    throw makeConflictError("The selected passage is missing from the current text.");
  }

  const afterTextRaw = currentText.slice(0, hit.start) + replacement + currentText.slice(hit.end);

  // Check real sourceRef file BEFORE mutating anything (zero metadata appended, surgical span only)
  let sourceFilePath = null;
  let sourceFileSpan = null;
  let sourceFileAfter = null;
  let sourceFileAfterHash = null;
  if (targetType === "text_doc" && ctx.sourceRef && !input.skipSourceFile) {
    const resolved = resolveExistingSourceFile(proj, ctx.sourceRef);
    if (resolved) {
      const diskContent = fs.readFileSync(resolved, "utf8");
      const diskHit = resolveQuoteRange(diskContent, quote);
      if (!diskHit || !verifySeamIfProvided(diskContent, diskHit, quote)) {
        throw makeConflictError(
          "The source file changed and no longer contains the selected passage.",
          "REFRAME_SOURCE_CONFLICT"
        );
      }
      sourceFilePath = resolved;
      sourceFileSpan = {
        start: diskHit.start,
        beforeSpan: diskHit.matchedText,
        afterSpan: replacement,
      };
      sourceFileAfter = diskContent.slice(0, diskHit.start) + replacement + diskContent.slice(diskHit.end);
      sourceFileAfterHash = hashText(sourceFileAfter);
    }
  }

  // Persist surgical replace to real source file first (atomic, preserving file mode)
  if (sourceFilePath && sourceFileAfter !== null) {
    writeTextFileAtomic(sourceFilePath, sourceFileAfter);
  }

  // Persist surgical replace to Studio catalog and read back normalized text for exact hash
  let persistedText = afterTextRaw;
  if (targetType === "text_doc") {
    const saved = upsertText(projectId, { ...ctx.doc, body: afterTextRaw }, rootDir, { humanEdit: true });
    persistedText = saved.body;
  } else if (targetType === "reel") {
    const saved = updateReelStatus(projectId, targetId, { script: afterTextRaw }, rootDir);
    persistedText = saved.script;
  }
  const afterHash = hashText(persistedText);

  // Store ONLY surgical span metadata in sidecar undo.json (never copy full product files or absolute repo paths)
  const undoId = newId("undo");
  const uPath = undoPath(projectId, rootDir);
  const store = readJsonSafe(uPath, { entries: [] });
  const entries = Array.isArray(store.entries) ? [...store.entries] : [];
  entries.unshift({
    undoId,
    runId: String(input.runId || "").trim() || null,
    targetType,
    targetId,
    field: ctx.field,
    variantLabel: String(input.variantLabel || "").trim(),
    beforeText: currentText,
    afterHash,
    sourceRef: sourceFilePath ? ctx.sourceRef : null,
    sourceFileSpan,
    sourceFileAfterHash,
    appliedAt: new Date().toISOString(),
  });
  writeJsonAtomic(uPath, { updatedAt: new Date().toISOString(), entries: entries.slice(0, MAX_UNDO_ENTRIES) });

  return {
    ok: true,
    undoId,
    targetType,
    targetId,
    field: ctx.field,
    updatedText: persistedText,
    bodyHash: afterHash,
    appliedToSourceFile: Boolean(sourceFilePath),
    compliance: checkCompliance(proj, persistedText),
  };
}

export function undoReframe(projectId, undoId, rootDir = PROJECTS_DIR) {
  const proj = loadProject(projectId, rootDir);
  if (!proj) throw new Error(`Project not found: ${projectId}`);
  const id = String(undoId || "").trim();
  if (!id) throw new Error("undoId is required");

  const uPath = undoPath(projectId, rootDir);
  const store = readJsonSafe(uPath, { entries: [] });
  const entries = Array.isArray(store.entries) ? [...store.entries] : [];
  const idx = entries.findIndex((e) => e.undoId === id);
  if (idx < 0) throw new Error(`Undo record not found: ${id}`);
  const entry = entries[idx];

  const ctx = loadTargetContext(projectId, entry.targetType, entry.targetId, rootDir);
  if (hashText(ctx.body) !== entry.afterHash) {
    throw makeConflictError("The text changed after Reframe. Automatic undo is unsafe.");
  }

  let restoredSourceFile = false;
  if (entry.sourceRef && entry.sourceFileSpan && entry.sourceFileAfterHash) {
    const resolved = resolveExistingSourceFile(proj, entry.sourceRef);
    if (!resolved) {
      throw makeConflictError("The source file is missing from the project repository.");
    }
    const diskNow = fs.readFileSync(resolved, "utf8");
    if (hashText(diskNow) !== entry.sourceFileAfterHash) {
      throw makeConflictError("The source file changed after Reframe.");
    }
    const { start, beforeSpan, afterSpan } = entry.sourceFileSpan;
    if (diskNow.slice(start, start + afterSpan.length) !== afterSpan) {
      throw makeConflictError("The source passage no longer matches the applied edit.");
    }
    const restoredDisk = diskNow.slice(0, start) + beforeSpan + diskNow.slice(start + afterSpan.length);
    writeTextFileAtomic(resolved, restoredDisk);
    restoredSourceFile = true;
  }

  if (entry.targetType === "text_doc") {
    upsertText(projectId, { ...ctx.doc, body: entry.beforeText }, rootDir, { humanEdit: true });
  } else if (entry.targetType === "reel") {
    updateReelStatus(projectId, entry.targetId, { script: entry.beforeText }, rootDir);
  }

  entries.splice(idx, 1);
  writeJsonAtomic(uPath, { updatedAt: new Date().toISOString(), entries });

  return {
    ok: true,
    undone: id,
    targetType: entry.targetType,
    targetId: entry.targetId,
    restoredText: entry.beforeText,
    restoredSourceFile,
  };
}
