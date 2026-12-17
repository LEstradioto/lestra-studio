import { acmeServer } from "./acme-server.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import en from "../packages/web/core/i18n-en.mjs";
import pt from "../packages/web/core/i18n-pt.mjs";
import { formatDate, formatDecimal, getLang, setLang, syncLangFromState, t } from "../packages/web/core/i18n.mjs";
import { labels } from "../packages/inspector/src/labels.mjs";

const forbidden = /[\u2013\u2014]/;
const portuguese = /(?<!\p{L})(?:Aprovar|Ajustar|Rejeitar|Vídeos?|Textos|Guia|Antes|Depois|Parágrafo|Concluir|Pendentes?|Diferença|Mapa|Pânico|Mosaico|Gravar|Desfazer|Fechar|Histórico|Anotar frame|Portfólio|Revisões|Anotações|Salvar imagem|Gravações?|Gravação|Projeto|Cancelar|Próximo|Anterior|Aprovado|Rejeitado|Descartar|Pausar|Velocidade|Notas?|Salvar|Virar regra|Frase|Tela|Ajustes|Atalhos|Caneta|Seta|Comandos|Idioma|Abrir|Roteiro|Zerados?|Alinhamento|Colunas|Pino|Âncora)(?!\p{L})/iu;

test("Studio and standalone inspector catalogs agree in both languages", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(pt).sort());
  const placeholders = value => (value.match(/\{\w+\}/g) || []).sort();
  function check(key, english, portugueseText) {
    for (const value of [english, portugueseText]) {
      assert.ok(value.trim(), key);
      assert.doesNotMatch(value, forbidden, key);
    }
    assert.doesNotMatch(english, portuguese, key);
    assert.deepEqual(placeholders(english), placeholders(portugueseText), key);
  }
  for (const key of Object.keys(en)) check(key, en[key], pt[key]);
  for (const [key, pair] of Object.entries(labels)) check(key, ...pair);
  assert.equal(getLang(), "en");
  assert.equal(t("unknown"), "unknown");
  assert.equal(t("annotateFrameAt", { timeLabel: "01:23" }), "Annotate frame at @01:23");
  const date = "2026-01-01T12:00:00Z";
  const english = formatDate(date);
  assert.equal(formatDecimal(1.5), "1.5");
  setLang("pt-BR");
  assert.equal(t("approve"), "Aprovar");
  assert.notEqual(formatDate(date), english);
  assert.equal(formatDecimal(1.5), "1,5");
  syncLangFromState({ language: "unsupported" });
  assert.equal(getLang(), "en");
  assert.equal(formatDate("invalid"), "");
});

async function scanEnglish(page, surface) {
  const strings = await page.evaluate(() => {
    const output = [];
    function scan(root) {
      for (const el of root.querySelectorAll("*")) {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        if (el.shadowRoot) scan(el.shadowRoot);
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) output.push(node.textContent.trim());
        }
        for (const name of ["title", "aria-label", "aria-valuetext", "aria-roledescription", "alt", "data-tip", "data-kbd", "placeholder"]) {
          if (name === "placeholder" && el.value) continue;
          const value = el.getAttribute(name);
          if (value) output.push(value);
        }
      }
    }
    scan(document);
    return output;
  });
  assert.ok(strings.length, surface);
  const leaks = strings.filter(text => portuguese.test(text) || forbidden.test(text) || /\{\w+\}/.test(text));
  assert.deepEqual([...new Set(leaks)], [], surface + " " + JSON.stringify(leaks));
}

test("Acme Studio switches live, persists via settings, and keeps query overrides local", async t => {
  const { origin, settingsPath } = await acmeServer(t);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors = [];
  context.on("weberror", event => errors.push(event.error().stack || event.error().message));
  context.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const posts = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url() === origin + "/api/system/settings") {
      posts.push([request.headers()["content-type"], request.postDataJSON()]);
    }
  });
  const click = selector => page.locator(selector).click();
  const keys = chord => page.keyboard.press(chord);
  async function checkChrome(lang) {
    const expected = lang === "en"
      ? ["Videos", "Copy", "Guide", "Approve", "Adjust", "Reject"]
      : ["Vídeos", "Textos", "Guia", "Aprovar", "Ajustar", "Rejeitar"];
    await page.waitForSelector(`html[lang="${lang}"] #designDock`);
    const text = await page.locator("body").innerText();
    for (const label of expected) assert.ok(text.includes(label), label + " missing in " + text);
    await page.waitForSelector("eyeball-inspector .eb-stage");
    const aria = await page.locator("eyeball-inspector .eb-stage").getAttribute("aria-label");
    assert.match(aria, lang === "en" ? /, lens / : /, lente /);
  }
  async function switchTo(lang) {
    if (!await page.locator("#sysPop.open").count()) await click("#btnSys");
    const button = `#sysPop button[data-lang="${lang}"]`;
    const response = page.waitForResponse(r => r.url() === origin + "/api/system/settings" && r.request().method() === "POST");
    await click(button);
    await page.waitForSelector(button + '[aria-pressed="true"]');
    assert.equal((await (await response).json()).state.language, lang);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath)).language, lang);
    assert.equal(await page.evaluate(() => localStorage.getItem("ls_lang")), lang);
    assert.deepEqual(posts.at(-1), ["application/json", { language: lang }]);
  }

  try {
    await page.goto(origin);
    await checkChrome("en");
    await scanEnglish(page, "Design");
    await keys("o");
    await page.waitForSelector('[data-overlay-param="diffTolerance"]');
    await scanEnglish(page, "Overlay");
    await keys("m");
    await page.waitForSelector("eyeball-inspector .eb-mosaic-pane");
    await scanEnglish(page, "Mosaic");
    await keys("Escape");
    await keys("i");
    await scanEnglish(page, "Design drawer");
    await keys("Escape");
    await keys("q");
    await scanEnglish(page, "Filmstrip");
    await keys("Escape");
    await click('[data-mode="reels"]');
    await page.waitForFunction(() => document.querySelector("#reelPlayer")?.readyState >= 2);
    await scanEnglish(page, "Videos");
    if (await page.locator("#btnReelInfo").getAttribute("aria-pressed") !== "true") await click("#btnReelInfo");
    await page.waitForSelector("#btnReelAnnotateFrame");
    await scanEnglish(page, "Video panel");
    await click("#btnReelAnnotateFrame");
    await page.waitForSelector("#btnFaSave");
    await scanEnglish(page, "Frame annotator");
    await click("#btnFaCancel");
    await click('[data-mode="texts"]');
    await page.waitForSelector("#textStageRoot");
    await scanEnglish(page, "Copy");
    await keys("q");
    await click("#btnOpenNewText");
    await page.waitForSelector("#newTextModal.open");
    await scanEnglish(page, "New text");
    await click("#cancelNewText");
    await click('[data-mode="guide"]');
    await page.waitForSelector("#guidePalette");
    await scanEnglish(page, "Guide");
    await click("#btnHq");
    await page.waitForSelector("[data-hq-open]");
    await scanEnglish(page, "Portfolio HQ");
    await click('[data-mode="design"]');
    await keys("Meta+k");
    await page.waitForSelector("#cmdModal.open #cmdInput:focus");
    await scanEnglish(page, "Commands");
    await keys("Tab");
    await page.waitForSelector('#cmdTabJump[aria-selected="true"]');
    await scanEnglish(page, "Jump");
    await keys("Escape");
    await page.waitForSelector("#cmdModal.open", { state: "hidden" });
    await keys("Shift+Slash");
    await page.waitForSelector("#cheatModal.open");
    await scanEnglish(page, "Shortcuts");
    await click("#closeCheat");
    await click("#btnSys");
    await page.waitForSelector("#sysPop.open");
    await scanEnglish(page, "System");
    await click("#btnSysHistory");
    await page.waitForSelector("#historyModal.open");
    await page.getByText("No archived or discarded items").waitFor();
    await scanEnglish(page, "History");
    await click("#histTabActivity");
    await scanEnglish(page, "Recent activity");
    await click("#btnCloseHistory");

    // A second Studio tab receives the same setting via SSE, keeping its active player.
    const videoTab = await context.newPage();
    videoTab.setDefaultTimeout(6000);
    await videoTab.goto(origin + "/?mode=reels&project=acme-demo&reel=reel-launch-hook");
    await videoTab.waitForFunction(() => document.querySelector("#reelPlayer")?.readyState >= 2);
    const player = await videoTab.locator("#reelPlayer").elementHandle();
    await player.evaluate(video => { video.currentTime = 0.5; });
    await videoTab.waitForFunction(() => !document.querySelector("#reelPlayer").seeking);
    await switchTo("pt-BR");
    await videoTab.waitForSelector('html[lang="pt-BR"] #btnReelInfo[aria-label*="Notas"]');
    assert.ok(await player.evaluate(video => video.isConnected && Math.abs(video.currentTime - 0.5) < 0.05));
    await videoTab.close();
    await checkChrome("pt-BR");
    await page.reload();
    await checkChrome("pt-BR");
    await keys("Shift+Slash");
    await page.getByRole("heading", { name: "Atalhos de teclado", exact: true }).waitFor();
    await click("#closeCheat");
    await click("#btnSys");
    await click("#btnSysHistory");
    await page.locator("#histTabActivity").filter({ hasText: "Ações recentes" }).waitFor();
    await click("#btnCloseHistory");
    await switchTo("en");
    await checkChrome("en");
    await page.reload();
    await checkChrome("en");
    await scanEnglish(page, "Reloaded English");
    await page.goto(origin + "/?lang=pt-BR");
    await checkChrome("pt-BR");
    await page.reload();
    await checkChrome("pt-BR");
    await keys("Control+k");
    await page.locator("#cmdInput").fill("Idioma");
    await keys("Enter");
    await checkChrome("en");
    assert.equal(new URL(page.url()).searchParams.get("lang"), "en");
    assert.equal(posts.length, 2);
    assert.equal(JSON.parse(fs.readFileSync(settingsPath)).language, "en");
  } catch (error) {
    if (errors.length) t.diagnostic(errors.join("\n"));
    throw error;
  }
  assert.deepEqual(errors, []);
});
