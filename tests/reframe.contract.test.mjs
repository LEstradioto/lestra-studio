import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProject, appendTasteRule, updateProjectStyleGuides } from "../packages/core/projects.mjs";
import { upsertText, listTexts } from "../packages/core/texts.mjs";
import { upsertReel, listReels } from "../packages/core/reels.mjs";
import {
  applyReframe,
  extractJsonObject,
  generateReframe,
  listReframeHistory,
  resolveQuoteRange,
  tokenizeCommand,
  undoReframe,
} from "../packages/core/reframe.mjs";
import { createStudioServer } from "../packages/server/server.mjs";

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "lestra-reframe-test-"));
}

test("resolveQuoteRange, tokenizeCommand, and extractJsonObject handle edge cases cleanly", () => {
  // Duplicate disambiguation by prefix/suffix
  const dupText = "Alpha beta gamma. Alpha beta delta.";
  const hit = resolveQuoteRange(dupText, { exact: "Alpha beta", prefix: "gamma. ", suffix: " delta." });
  assert.ok(hit);
  assert.equal(dupText.slice(hit.start, hit.end), "Alpha beta");
  assert.equal(hit.start, 18);

  // Cross-paragraph selection where DOM omits \n\n
  const multiPara = "Primeiro parágrafo aqui.\n\nSegundo parágrafo ali.";
  const cross = resolveQuoteRange(multiPara, { exact: "aqui.Segundo", prefix: "parágrafo ", suffix: " parágrafo" });
  assert.ok(cross);
  assert.equal(multiPara.slice(cross.start, cross.end), "aqui.\n\nSegundo");

  // Missing quote returns null
  assert.equal(resolveQuoteRange(multiPara, { exact: "trecho inexistente" }), null);

  // Command tokenizer keeps empty quoted flags like --tools ""
  assert.deepEqual(
    tokenizeCommand('/usr/local/bin/cli -p --model haiku --tools "" --setting-sources ""'),
    ["/usr/local/bin/cli", "-p", "--model", "haiku", "--tools", "", "--setting-sources", ""]
  );

  // JSON extraction from fenced or noisy output
  const parsed = extractJsonObject('Warning: something\n```json\n{"mode":"variants","variants":[{"label":"A","text":"ok"}]}\n```');
  assert.equal(parsed.mode, "variants");
  assert.equal(parsed.variants[0].text, "ok");
});

test("Reframe core: clarify -> variants, Compliance Gate, surgical sourceRef replace (zero metadata pollution), 409 conflict, and Undo", async () => {
  const rootDir = mkTmp();
  const repoDir = mkTmp();
  const guidePath = path.join(repoDir, "brand-voice.md");
  const copyFile = path.join(repoDir, "landing-copy.md");
  fs.writeFileSync(guidePath, "Tom: objetivo, simples e sem exageros.\n", "utf8");
  const initialCopy = "Organize os projetos da equipe em um só lugar.\n\nSem promessas mágicas na operação.";
  fs.writeFileSync(copyFile, initialCopy, "utf8");

  createProject(
    {
      id: "demo-rf",
      name: "Demo Reframe",
      repoPath: repoDir,
      forbiddenTerms: ["guaranteed results", "instant 10x"],
    },
    rootDir
  );
  appendTasteRule("demo-rf", "Prefira frases curtas e concretas", rootDir);
  updateProjectStyleGuides("demo-rf", ["brand-voice.md"], rootDir);

  const doc = upsertText(
    "demo-rf",
    {
      id: "landing-hero",
      title: "Hero Landing",
      body: initialCopy,
      sourceRef: "landing-copy.md",
      sourceThreadId: "thread-abc-123",
      contextDigest: "Headline para gestores de projetos.",
    },
    rootDir
  );

  let seenPayload = null;
  const mockProvider = async (payload) => {
    seenPayload = payload;
    if (!payload.forceVariants && (!payload.answers || payload.answers.length === 0)) {
      return {
        mode: "clarify",
        reason: "Escolha o foco principal da headline.",
        questions: [
          { id: "q1", prompt: "Qual ângulo priorizar?", options: ["Mais direto", "Mais empático", "Mais técnico"] },
        ],
      };
    }
    return {
      mode: "variants",
      variants: [
        { id: "v1", label: "Direto", text: "Reúna os projetos da equipe em um painel.", rationale: "Mais curto e assertivo." },
        { id: "v2", label: "Com alerta", text: "Get guaranteed results for your team.", rationale: "Deve disparar Compliance Gate." },
        { id: "v3", label: "Executivo", text: "Acompanhe os prazos de cada projeto.", rationale: "Foco em gestão." },
      ],
    };
  };

  // 1. High ambiguity -> clarify mode
  const quote = { exact: "Organize os projetos da equipe em um só lugar.", prefix: "", suffix: "\n\nSem promessas" };
  const clarifyRes = await generateReframe(
    "demo-rf",
    { targetType: "text_doc", targetId: doc.id, quote },
    { provider: mockProvider, rootDir }
  );
  assert.equal(clarifyRes.mode, "clarify");
  assert.equal(clarifyRes.questions.length, 1);
  assert.equal(clarifyRes.sourceThreadId, "thread-abc-123");
  assert.ok(seenPayload.styleGuides.some((g) => g.content.includes("objetivo, simples")));
  assert.ok(seenPayload.tasteRules.some((r) => r.includes("frases curtas")));
  assert.ok(seenPayload.prompt.includes("Headline para gestores"));

  // Real user file MUST remain completely untouched during clarify/preview!
  assert.equal(fs.readFileSync(copyFile, "utf8"), initialCopy);

  // 2. After clarify answer -> 3 contrasting variants + Compliance Gate check
  const varRes = await generateReframe(
    "demo-rf",
    {
      targetType: "text_doc",
      targetId: doc.id,
      quote,
      answers: [{ id: "q1", prompt: "Qual ângulo?", answer: "Mais direto" }],
      forceVariants: true,
    },
    { provider: mockProvider, rootDir }
  );
  assert.equal(varRes.mode, "variants");
  assert.equal(varRes.variants.length, 3);
  assert.equal(varRes.variants[0].compliance.ok, true);
  assert.equal(varRes.variants[1].compliance.ok, false);
  assert.match(varRes.variants[1].compliance.violations[0].term, /guaranteed results/i);

  // Sidecar history recorded without touching sourceRef file
  const hist = listReframeHistory("demo-rf", rootDir);
  assert.equal(hist.length, 2);
  assert.equal(fs.readFileSync(copyFile, "utf8"), initialCopy);

  // 3. Apply surgical replace -> updates Studio text AND real sourceRef file (zero metadata appended!)
  const applied = applyReframe(
    "demo-rf",
    {
      targetType: "text_doc",
      targetId: doc.id,
      quote,
      replacement: varRes.variants[0].text,
      variantLabel: varRes.variants[0].label,
      runId: varRes.runId,
      expectedBodyHash: varRes.bodyHash,
    },
    rootDir
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.appliedToSourceFile, true);
  const expectedAfter = "Reúna os projetos da equipe em um painel.\n\nSem promessas mágicas na operação.";
  assert.equal(listTexts("demo-rf", rootDir)[0].body, expectedAfter);
  assert.equal(fs.readFileSync(copyFile, "utf8"), expectedAfter);

  // Sidecar undo.json MUST NOT copy unrelated product file lines or absolute repo paths (OSS / zero-duplication)
  const undoRaw = fs.readFileSync(path.join(rootDir, "demo-rf", "reframe", "undo.json"), "utf8");
  assert.equal(undoRaw.includes(repoDir), false);
  assert.equal(undoRaw.includes("sourceFileBefore"), false);

  // 4. Stale expectedBodyHash -> 409 Conflict
  assert.throws(
    () =>
      applyReframe(
        "demo-rf",
        {
          targetType: "text_doc",
          targetId: doc.id,
          quote: { exact: "Sem promessas" },
          replacement: "Sem atalhos",
          expectedBodyHash: varRes.bodyHash,
        },
        rootDir
      ),
    (err) => err.statusCode === 409
  );

  // 5. Undo restores exact original text in Studio AND on disk
  const undone = undoReframe("demo-rf", applied.undoId, rootDir);
  assert.equal(undone.ok, true);
  assert.equal(undone.restoredSourceFile, true);
  assert.equal(listTexts("demo-rf", rootDir)[0].body, initialCopy);
  assert.equal(fs.readFileSync(copyFile, "utf8"), initialCopy);

  // 6. External edit on real .md sourceRef file blocks apply with 409 REFRAME_SOURCE_CONFLICT, and skipSourceFile succeeds cleanly
  fs.writeFileSync(copyFile, "Arquivo editado externamente no editor.\n", "utf8");
  assert.throws(
    () =>
      applyReframe(
        "demo-rf",
        {
          targetType: "text_doc",
          targetId: doc.id,
          quote,
          replacement: "Nova frase",
        },
        rootDir
      ),
    (err) => err.statusCode === 409 && err.code === "REFRAME_SOURCE_CONFLICT"
  );
  assert.equal(listTexts("demo-rf", rootDir)[0].body, initialCopy);
  assert.equal(fs.readFileSync(copyFile, "utf8"), "Arquivo editado externamente no editor.\n");

  const studioOnly = applyReframe(
    "demo-rf",
    {
      targetType: "text_doc",
      targetId: doc.id,
      quote,
      replacement: "Nova frase só no Studio.",
      skipSourceFile: true,
    },
    rootDir
  );
  assert.equal(studioOnly.ok, true);
  assert.equal(studioOnly.appliedToSourceFile, false);
  assert.equal(fs.readFileSync(copyFile, "utf8"), "Arquivo editado externamente no editor.\n");

  // 7. Non-text provenance sourceRef (.pdf / .mjs) NEVER throws 409 and never mutates the referenced asset
  const pdfFile = path.join(repoDir, "sample.pdf");
  const pdfBytes = Buffer.from("%PDF-1.4\n%binary-stream\n");
  fs.writeFileSync(pdfFile, pdfBytes);
  const pdfDoc = upsertText(
    "demo-rf",
    {
      id: "pdf-copy",
      title: "Copy PDF",
      body: "Rascunho salvo ≠ projeto publicado.",
      sourceRef: "sample.pdf",
    },
    rootDir
  );
  const pdfApplied = applyReframe(
    "demo-rf",
    {
      targetType: "text_doc",
      targetId: pdfDoc.id,
      quote: { exact: "Rascunho salvo ≠ projeto publicado." },
      replacement: "Salvar o rascunho não publica o projeto.",
    },
    rootDir
  );
  assert.equal(pdfApplied.ok, true);
  assert.equal(pdfApplied.appliedToSourceFile, false);
  assert.deepEqual(fs.readFileSync(pdfFile), pdfBytes);
});

test("Reframe HTTP API works across texts and reel scripts + returns 409 on conflict", async () => {
  const rootDir = mkTmp();
  createProject({ id: "api-rf", name: "API Reframe" }, rootDir);
  const doc = upsertText("api-rf", { id: "copy-1", title: "Copy 1", body: "Abra o painel e revise tudo em segundos." }, rootDir);
  const reel = upsertReel("api-rf", { id: "reel-1", title: "Reel 1", script: "Cena 1: Mostre o problema real do dia a dia." }, rootDir);

  const { server } = createStudioServer({
    projectsDir: rootDir,
    config: { host: "127.0.0.1", port: 0, basePath: "", reframeUrl: "", reframeCommand: "" },
    reframeProvider: async ({ quote }) => ({
      mode: "variants",
      variants: [
        { id: "v1", label: "Enxuto", text: `${quote.exact} (v1)`, rationale: "Mais direto." },
        { id: "v2", label: "Forte", text: `${quote.exact} (v2)`, rationale: "Mais impacto." },
        { id: "v3", label: "Leve", text: `${quote.exact} (v3)`, rationale: "Mais leve." },
      ],
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. State advertises reframeConfigured: true
    const st = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(st.reframeConfigured, true);

    // 2. Reel script reframe -> apply -> undo
    const rfReel = await fetch(`${base}/api/projects/api-rf/reframe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetType: "reel", targetId: reel.id, quote: { exact: "problema real" } }),
    }).then((r) => r.json());
    assert.equal(rfReel.mode, "variants");

    const appReel = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "reel",
        targetId: reel.id,
        quote: { exact: "problema real" },
        replacement: "gargalo real",
        expectedBodyHash: rfReel.bodyHash,
      }),
    }).then((r) => r.json());
    assert.equal(appReel.ok, true);
    assert.match(listReels("api-rf", rootDir)[0].script, /gargalo real/);

    const undoReel = await fetch(`${base}/api/projects/api-rf/reframe/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ undoId: appReel.undoId }),
    }).then((r) => r.json());
    assert.equal(undoReel.ok, true);
    assert.match(listReels("api-rf", rootDir)[0].script, /problema real/);

    const unsupported = await fetch(`${base}/api/projects/api-rf/reframe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetType: "canvas", quote: "texto" }),
    });
    assert.equal(unsupported.status, 400);

    // Missing quote returns HTTP 409
    const conflictResp = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "text_doc",
        targetId: doc.id,
        quote: { exact: "trecho que nao existe" },
        replacement: "algo",
      }),
    });
    assert.equal(conflictResp.status, 409);

    // Security: reject CORS simple-request text/plain (415) and cross-origin Origin (403)
    const plainResp = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ targetType: "text_doc", targetId: doc.id, quote: { exact: "painel" }, replacement: "x" }),
    });
    assert.equal(plainResp.status, 415);

    const evilOriginResp = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ targetType: "text_doc", targetId: doc.id, quote: { exact: "painel" }, replacement: "x" }),
    });
    assert.equal(evilOriginResp.status, 403);

    // Security: absolute sourceRef outside repoPath (or without repoPath) MUST NOT write outside project
    const outsideFile = path.join(mkTmp(), "outside.txt");
    fs.writeFileSync(outsideFile, "Linha protegida fora do repo.\n", "utf8");
    const outsideDoc = upsertText(
      "api-rf",
      { id: "outside-doc", title: "Outside", body: "Linha protegida fora do repo.", sourceRef: outsideFile },
      rootDir
    );
    const outApplied = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "text_doc",
        targetId: outsideDoc.id,
        quote: { exact: "Linha protegida" },
        replacement: "Alterado apenas no Studio",
      }),
    }).then((r) => r.json());
    assert.equal(outApplied.ok, true);
    assert.equal(outApplied.appliedToSourceFile, false);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "Linha protegida fora do repo.\n");

    // Trailing whitespace replacement still allows clean Undo (afterHash matches persisted trimmed body)
    const wsApplied = await fetch(`${base}/api/projects/api-rf/reframe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetType: "text_doc",
        targetId: doc.id,
        quote: { exact: "em segundos." },
        replacement: "em 1 segundo.   ",
      }),
    }).then((r) => r.json());
    assert.equal(wsApplied.ok, true);
    const wsUndo = await fetch(`${base}/api/projects/api-rf/reframe/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ undoId: wsApplied.undoId }),
    }).then((r) => r.json());
    assert.equal(wsUndo.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
