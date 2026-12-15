import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStudioServer } from "../packages/server/server.mjs";

export async function acmeServer(t, reframeProvider) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-acme-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectsDir = path.join(root, "projects");
  const id = "acme-demo";
  const repoPath = path.join(root, "repo");
  fs.cpSync(new URL("../fixtures/acme-demo/repo/", import.meta.url), repoPath, { recursive: true });
  fs.mkdirSync(path.join(projectsDir, id), { recursive: true });
  fs.writeFileSync(path.join(projectsDir, id, "project.json"), JSON.stringify({
    id, name: "Acme Demo", repoPath, dataDir: ".studio", brand: { palette: { primary: "#145b47" } },
  }));
  const settingsPath = path.join(root, "settings.json");
  const config = { defaultProject: id, disableUpdates: true, portfolioPath: path.join(root, "portfolio.json") };
  const { server } = createStudioServer({ projectsDir, settingsPath, config, reframeProvider });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { origin: "http://127.0.0.1:" + server.address().port, settingsPath, projectsDir };
}
