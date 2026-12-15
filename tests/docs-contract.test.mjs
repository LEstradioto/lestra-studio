import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkOssBoundary } from "../scripts/check-oss-boundary.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const skillPath = "skills/lestra-studio/SKILL.md";
const docs = ["README.md", "docs/CLI.md", "AGENTS.md", skillPath];
const read = file => fs.readFileSync(path.join(root, file), "utf8");

test("every documented Studio CLI invocation has a command handler", () => {
  const handlers = new Set(Array.from(
    read("bin/studio.mjs").matchAll(/\bif\s*\(\s*cmd\s*===\s*"([^"]+)"\s*\)/g),
    match => match[1],
  ));
  for (const file of docs) {
    const invocations = [...read(file).matchAll(/\bnode\s+bin\/studio\.mjs[ \t]+([\w-]+)/g)];
    assert.ok(invocations.length, `Expected Studio CLI examples in ${file}`);
    for (const [, command] of invocations) {
      assert.ok(handlers.has(command), `${file}: no CLI handler for ${command}`);
    }
  }
});

test("portable skill declares its identity and covers the agent handoff", () => {
  const skill = read(skillPath).replaceAll("\r\n", "\n");
  // This skill uses a plain name and a JSON-quoted YAML string, both valid YAML scalars.
  const frontmatter = skill.match(/^---\nname: lestra-studio\ndescription: (".*")\n---\n/);
  assert.ok(frontmatter, "Expected a YAML header with the skill name and a quoted description");
  assert.ok(JSON.parse(frontmatter[1]).trim(), "Expected a nonempty skill description");
  for (const term of ["feedback", "link", "settle", "agent-packet.json"]) {
    assert.ok(skill.slice(frontmatter[0].length).includes(term), `Missing skill instruction: ${term}`);
  }
});

test("README offers the demo and a single pasteable agent installation prompt", () => {
  const readme = read("README.md");
  assert.match(readme, /^`{3}sh\r?\nnpm run demo\r?\n`{3}$/m);
  const section = readme.split(/^## /m).find(part => part.startsWith("Install & connect your coding agent (1 prompt)"));
  const prompt = section?.match(/^`{3}text\r?\n([\s\S]*?)\r?\n`{3}$/m)?.[1];
  assert.ok(prompt, "Expected a copyable prompt in the agent setup section");
  for (const step of ["git clone", "npm install", "npm start", "node bin/studio.mjs init-project", skillPath, "npm run demo -- --check"]) {
    assert.ok(prompt.includes(step), `Missing setup step in prompt: ${step}`);
  }
});

test("default OSS boundary covers shipping code, root docs and portable skills", t => {
  const result = checkOssBoundary();
  assert.deepEqual(result.violations, []);
  assert.equal(result.ok, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-docs-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const leaks = new Map([
    ["bin/example.mjs", "/" + "Users/reviewer/source"],
    ["README.md", "demo.example." + "ts.net"],
    ["AGENTS.md", "/" + "Volumes/example/project"],
    [skillPath, "/" + "home/reviewer/product"],
    ["projects/_template/project.json", "C:\\Users\\" + "example\\repo"], // oss-boundary-ignore
    ["fixtures/example/.studio/notes.jsonl", "sk-" + "a".repeat(24)],
    ["scripts/example.mjs", "ghp_" + "b".repeat(36)],
    ["assets/example.txt", "AIza" + "c".repeat(35)],
    ["package.json", "xoxb-" + "d".repeat(24)],
    ["packages/video-engine/example.mjs", "xoxp-" + "e".repeat(24)],
    ["tests/example.test.mjs", "xoxr-" + "f".repeat(24)],
    [".github/workflows/ci.yml", "xoxs-" + "g".repeat(24)],
  ]);
  for (const [file, content] of leaks) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  const probe = checkOssBoundary({ rootDir: dir });
  assert.equal(probe.ok, false);
  assert.equal(probe.filesScanned, leaks.size);
  assert.ok(!JSON.stringify(probe).includes(leaks.get("package.json")), "never log tokens");
  assert.deepEqual(probe.violations.map(v => v.file).sort(), [...leaks.keys()].sort());
});

test("the external deny file is optional, literal, case-insensitive and read on each run", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-deny-"));
  const previous = process.env.STUDIO_OSS_DENY_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.STUDIO_OSS_DENY_FILE;
    else process.env.STUDIO_OSS_DENY_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const deny = path.join(dir, "deny.txt");
  process.env.STUDIO_OSS_DENY_FILE = deny;
  fs.writeFileSync(path.join(dir, "README.md"), "# Heading\nExampleXOrg\nEXAMPLE.Org\n");
  assert.equal(checkOssBoundary({ rootDir: dir }).ok, true);
  fs.writeFileSync(deny, "  # Heading\r\n  \r\n Example.Org \r\n");
  const result = checkOssBoundary({ rootDir: dir });
  assert.deepEqual(result.violations.map(v => [v.line, v.rule]), [[3, "private-term"]]);
});

test("ignore markers only apply to split fixture literals in unit tests", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-ignore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = "// oss-boundary-ignore";
  const pathSample = "/" + "home/example";
  for (const file of ["tests/example.test.mjs", "tests/helper.mjs", "bin/cli.mjs"]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), [
      `const test = "${pathSample}" + "/secret"; ${marker}`,
      `const real = "${pathSample}"; ${marker}`,
    ].join("\n"));
  }
  const result = checkOssBoundary({ rootDir: dir });
  assert.deepEqual(result.violations.map(v => [v.file, v.line]).sort(), [
    ["bin/cli.mjs", 1], ["bin/cli.mjs", 2], ["tests/example.test.mjs", 2],
    ["tests/helper.mjs", 1], ["tests/helper.mjs", 2],
  ]);
});

test("asset names and text are scanned without treating video or PNG bytes as source", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-assets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets = fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
  const token = "ghp_" + "a".repeat(24);
  for (const name of ["demo.mp4", "poster.png", "caption.txt", token + ".mp4"]) {
    fs.writeFileSync(path.join(assets, name), token);
  }
  const result = checkOssBoundary({ rootDir: dir });
  assert.equal(result.filesScanned, 4);
  assert.deepEqual(result.violations.map(v => v.file).sort(), ["assets/caption.txt", "assets/" + token + ".mp4"]);
});

test("README links and images resolve in the checkout and npm package", () => {
  const { files } = JSON.parse(read("package.json"));
  const included = ["LICENSE", "README.md", "package.json", ...files.filter(file => !file.startsWith("!"))];
  const links = [...read("README.md").matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)];
  assert.ok(links.length);
  for (const [, href] of links) {
    if (/^(?:[a-z]+:|#|\/\/)/i.test(href)) continue;
    const file = path.posix.normalize(decodeURIComponent(href.split(/[?#]/)[0]));
    assert.ok(fs.existsSync(path.join(root, file)), `Missing README target: ${file}`);
    assert.ok(included.some(entry => entry.endsWith("/") ? file.startsWith(entry) : file === entry),
      `README target missing from package.json files: ${file}`);
  }
});

test("render-draft rejects an empty reel flag instead of treating it as an ID", () => {
  const result = spawnSync(process.execPath, ["bin/studio.mjs", "render-draft", "--project", "demo", "--reel", "--all"], {
    cwd: root, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: .*render-draft .*\[--reel <reelId> \| --all\]/);
});
