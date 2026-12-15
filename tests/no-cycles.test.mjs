import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function* modules(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const name = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* modules(name);
    else if (name.endsWith(".mjs")) yield name;
  }
}

function dependencies(file) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  // Static imports, side-effect imports and re-exports. Lazy import() is not a link-time dependency.
  const pattern = /\b(?:import|export)\s*(?:(?:[\w$]+\s*,?\s*)?(?:\*\s*(?:as\s+[\w$]+)?|\{[^}]*\})?\s*from\s*)?["'](\.{1,2}\/[^"'?#]+)(?:[?#][^"']*)?["']/g;
  return [...source.matchAll(pattern)].map(([, spec]) => path.normalize(path.join(path.dirname(file), spec)));
}

test("production ES modules form an acyclic graph", t => {
  const files = ["packages", "bin", "scripts"].flatMap(dir => [...modules(dir)]);
  const graph = new Map(files.map(file => [file, dependencies(file)]));
  const done = new Set();
  const visiting = new Set();
  const cycles = [];
  function visit(file) {
    if (visiting.has(file)) {
      const chain = [...visiting];
      cycles.push([...chain.slice(chain.indexOf(file)), file].join(" -> "));
      return;
    }
    if (done.has(file)) return;
    visiting.add(file);
    for (const dep of graph.get(file)) {
      if (dep.endsWith(".mjs")) {
        assert.ok(graph.has(dep), `${file} imports missing module ${dep}`);
        visit(dep);
      }
    }
    visiting.delete(file);
    done.add(file);
  }
  for (const file of files) visit(file);
  t.diagnostic(`${files.length} modules, ${cycles.length} cycles`);
  if (cycles.length) assert.fail(cycles.join("\n"));
});
