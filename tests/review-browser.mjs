import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { acmeServer } from "./acme-server.mjs";

export const project = "acme-demo";
export const reelId = "reel-launch-hook";
export const textId = "landing-hero-copy";

export async function review(t, provider) {
  const { origin, projectsDir } = await acmeServer(t, provider);
  const { chromium } = createRequire(import.meta.url)(process.env.LESTRA_PLAYWRIGHT_PATH || "playwright");
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  const api = origin + "/api/projects/" + project;
  const read = async () => (await (await fetch(origin + "/api/state")).json()).projects[0];
  const open = async (mode, id) => {
    const key = mode === "texts" ? "text" : "reel";
    await page.goto(`${origin}/?project=${project}&mode=${mode}&${key}=${encodeURIComponent(id)}`);
    await page.waitForSelector(mode === "texts" ? "#btnTextApprove" : "#reelPlayer");
  };
  async function action(method, path, trigger, status = 200) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === method && r.url() === api + path),
      trigger(),
    ]);
    const request = response.request();
    assert.equal(request.headers()["content-type"], "application/json");
    const result = await response.json();
    assert.equal(response.status(), status, result.error);
    t.diagnostic(`${method} ${path} ${status}`);
    return { result, body: request.postDataJSON() };
  }
  return { origin, page, api, read, open, action, projectsDir };
}
