import fs from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { assertSafeSegment, slugify } from "../../core/storage.mjs";

const maxBytes = 256 * 1024 ** 2;
const maxEntry = 64 * 1024 ** 2;
const internalMethod = /^(newPage|close|waitFor.*|evaluate.*|addInitScript|setDefaultTimeout|tracing.*|test\.step|expect|attach|hook|fixture|step)$/i;

function safeParts(name) {
  if (typeof name !== "string" || /[\\:\0]/.test(name) ||
      name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Unsafe trace path");
  }
  return name.split("/");
}

export function readZipEntries(zipPath) {
  const stat = fs.lstatSync(zipPath);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid or oversized trace ZIP");
  const zip = fs.readFileSync(zipPath);
  const check = valid => { if (!valid) throw new Error("Invalid or unsupported trace ZIP"); };
  let end = zip.length - 22;
  const limit = Math.max(0, end - 65535);
  while (end >= limit && (zip.readUInt32LE(end) !== 0x06054b50 || end + 22 + zip.readUInt16LE(end + 20) !== zip.length)) end--;
  check(end >= limit && zip.readUInt32LE(end + 4) === 0);
  const count = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16);
  check(count < 65535 && count === zip.readUInt16LE(end + 8) && pos + zip.readUInt32LE(end + 12) === end);
  const central = pos;
  const entries = new Map();
  let total = 0;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= end && zip.readUInt32LE(pos) === 0x02014b50);
    const method = zip.readUInt16LE(pos + 10);
    const compressed = zip.readUInt32LE(pos + 20);
    const size = zip.readUInt32LE(pos + 24);
    const nameLength = zip.readUInt16LE(pos + 28);
    const local = zip.readUInt32LE(pos + 42);
    check(!(zip.readUInt16LE(pos + 8) & 1) && (method === 0 || method === 8));
    check((zip.readUInt16LE(pos + 40) & 0xf000) !== 0xa000);
    const name = zip.toString("utf8", pos + 46, pos + 46 + nameLength);
    safeParts(name.replace(/\/$/, ""));
    check(!entries.has(name) && local + 30 <= central && zip.readUInt32LE(local) === 0x04034b50);
    check(zip.readUInt16LE(local + 8) === method && zip.readUInt16LE(local + 26) === nameLength &&
      zip.toString("utf8", local + 30, local + 30 + nameLength) === name);
    const start = local + 30 + nameLength + zip.readUInt16LE(local + 28);
    check(start + compressed <= central);
    total += size;
    if (size > maxEntry || total > maxBytes) throw new Error("Trace ZIP exceeds uncompressed size limit");
    const data = zip.subarray(start, start + compressed);
    const bytes = method === 8 ? inflateRawSync(data, { maxOutputLength: size || 1 }) : data;
    check(bytes.length === size);
    if (!name.endsWith("/")) entries.set(name, bytes);
    pos += 46 + nameLength + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  check(pos === end);
  return entries;
}

export function directoryReader(root) {
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Unsafe trace directory");
  let total = 0;
  return name => {
    let file = root;
    let stat;
    for (const part of safeParts(name)) {
      file = path.join(file, part);
      stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return null;
      if (stat.isSymbolicLink()) throw new Error("Unsafe trace symlink");
    }
    total += stat.size;
    if (!stat.isFile() || stat.size > maxEntry || total > maxBytes) throw new Error("Invalid or oversized trace entry");
    return fs.readFileSync(file);
  };
}

function snapshot(bytes) {
  if (!bytes) return null;
  const text = bytes.toString("utf8");
  try { return JSON.parse(text); } catch { return text; }
}

function traceActions(names, read) {
  const actions = [];
  for (const name of names.filter(n => n.endsWith(".trace")).sort()) {
    const calls = new Map();
    const frames = [];
    for (const line of read(name).toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.type === "screencast-frame" && event.sha1 && Number.isFinite(event.timestamp)) {
        frames.push(event);
      } else if (["before", "after", "action"].includes(event.type)) {
        const key = event.callId ?? Symbol();
        calls.set(key, { ...calls.get(key), ...event });
      }
    }
    frames.sort((a, b) => a.timestamp - b.timestamp);
    for (const call of calls.values()) {
      const action = call.apiName || call.title || call.method;
      if (!action || call.internal || /^(?:tracing|browser|browserContext)\./i.test(action) ||
          internalMethod.test(call.method || action.replace(/^(?:page|locator)\./, ""))) continue;
      const end = call.endTime ?? call.startTime ?? 0;
      const matches = f => !call.pageId || !f.pageId || call.pageId === f.pageId;
      const frame = frames.find(f => f.timestamp >= end && matches(f)) ??
        frames.findLast(f => f.timestamp >= call.startTime && matches(f));
      const attachment = call.attachments?.find(a => /aria/i.test(a.name));
      const aria = attachment?.sha1 ? snapshot(read("resources/" + attachment.sha1)) :
        attachment?.base64 ? snapshot(Buffer.from(attachment.base64, "base64")) : attachment?.body;
      actions.push({
        startTime: call.startTime ?? end, title: call.title, action, error: call.error,
        url: call.url ?? call.params?.url, screenshot: frame && "resources/" + frame.sha1,
        aria: call.ariaSnapshot ?? call.aria ?? aria, dom: call.domSnapshot ?? call.dom,
      });
    }
  }
  return actions.sort((a, b) => a.startTime - b.startTime);
}

export function readPlaywrightTrace(tracePath) {
  const directory = fs.lstatSync(tracePath).isDirectory();
  const zip = directory ? null : readZipEntries(tracePath);
  const read = directory ? directoryReader(tracePath) : name => {
    safeParts(name);
    return zip.get(name) ?? null;
  };
  const manifest = read("steps.json");
  const spec = manifest ? JSON.parse(manifest) : {};
  const raw = manifest ? spec.steps : traceActions(directory ? fs.readdirSync(tracePath) : [...zip.keys()], read);
  if (!Array.isArray(raw) || !raw.length) throw new Error("Trace contains no journey steps");
  const flowTitle = String(spec.title || spec.flowId || path.basename(tracePath, ".zip"));
  const flowId = String(spec.flowId || slugify(flowTitle) || "journey");
  const ids = new Set();
  const images = new Map();
  const steps = raw.map((step, index) => {
    const stepIndex = index + 1;
    const id = assertSafeSegment(step.id ?? `step-${stepIndex}`, "step id");
    if (ids.has(id.toLowerCase())) throw new Error("Duplicate journey step id");
    ids.add(id.toLowerCase());
    const file = step.screenshot;
    if (file != null && !images.has(file)) images.set(file, read(file));
    const imageBuffer = images.get(file) ?? null;
    const imageExt = imageBuffer?.[0] === 0xff && imageBuffer[1] === 0xd8 ? ".jpg" :
      imageBuffer?.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? ".png" :
      file?.match(/\.(png|jpe?g|webp)$/i)?.[0].toLowerCase() || ".bin";
    const title = String(step.title || step.action || id);
    return {
      stepIndex, id, title, action: String(step.action || title), url: step.url ?? null,
      error: step.error ? String(step.error.message || step.error.error?.message || step.error) : null,
      imageBuffer, imageExt, ariaSnapshot: step.aria ?? null, domSnapshot: step.dom ?? null,
    };
  });
  return { flowId, flowTitle, steps };
}
