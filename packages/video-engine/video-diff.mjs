import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const round = (value, digits = 4) => Number(value.toFixed(digits));
const options = { timeout: 120000, maxBuffer: 16 * 1024 ** 2, stdio: ["ignore", "pipe", "pipe"] };

function probe(file) {
  const { streams, format } = JSON.parse(execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,duration:format=duration",
    "-of", "json", file,
  ], options));
  const { width, height, duration } = streams?.[0] || {};
  const seconds = Number(duration) || Number(format?.duration);
  if (!width || !height || !Number.isFinite(seconds) || seconds <= 0) throw new Error("Invalid video dimensions or duration");
  return { width, height, seconds };
}

function findPeaks(frames) {
  const candidates = frames.filter(({ score }, i) => score >= 0.02 &&
    score > (frames[i - 1]?.score ?? -1) && score >= (frames[i + 1]?.score ?? -1));
  const peaks = [];
  for (const { t, score } of candidates.sort((a, b) => b.score - a.score)) {
    if (peaks.every(p => Math.abs(p.t - t) >= 0.75)) {
      peaks.push({ t, score: round(score), label: `${round(score * 100, 1)}%` });
      if (peaks.length === 6) break;
    }
  }
  return peaks;
}

function extractStrip(file, dir, prefix, duration, center, count) {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Unsafe strip directory");
  const span = Math.min(1, duration);
  const start = Math.max(0, Math.min(duration - span, center - span / 2));
  const peakIndex = Math.round((center - start) / span * (count - 1));
  return Array.from({ length: count }, (_, i) => {
    const t = i === peakIndex ? center : start + span * i / (count - 1);
    const name = `strip-${i}.jpg`;
    const dest = path.join(dir, name);
    if (fs.lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unsafe strip file");
    const jpeg = execFileSync("ffmpeg", [
      "-v", "error", "-ss", String(Math.max(0, t - 1)), "-i", file,
      "-vf", `tpad=stop_mode=clone:stop_duration=1,trim=start=${Math.min(t, 1)},scale=320:-2`,
      "-frames:v", "1", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1",
    ], options);
    if (!jpeg.length) throw new Error("Could not extract video frame");
    const temp = path.join(dir, `.${name}.${process.pid}`);
    fs.writeFileSync(temp, jpeg, { flag: "wx" });
    fs.renameSync(temp, dest);
    return { t: Math.min(duration, round(t, 2)), file: prefix ? prefix + "/" + name : name };
  });
}

export function computeVideoDiff({
  beforeVideoPath, afterVideoPath, outDir, relPrefix = "", sampleFps = 4, stripCount = 6, maxSamples = 96,
}) {
  if (!Number.isFinite(sampleFps) || sampleFps <= 0 || sampleFps > 120 ||
      !Number.isSafeInteger(stripCount) || stripCount < 0 || stripCount > 96 ||
      !Number.isSafeInteger(maxSamples) || maxSamples < 1) throw new Error("Invalid video sampling options");
  if (relPrefix && relPrefix.split("/").some(p => !/^[\w.-]+$/.test(p) || p === "." || p.includes(".."))) {
    throw new Error("Unsafe strip prefix");
  }
  const before = path.resolve(beforeVideoPath), after = path.resolve(afterVideoPath);
  const a = probe(before), b = probe(after);
  const durationSec = Math.min(a.seconds, b.seconds);
  const width = Math.max(16, 2 * Math.floor(Math.min(a.width, b.width, 320) / 2));
  const height = Math.max(16, Math.min(640, 2 * Math.round(width * b.height / b.width / 2)));
  const scale = `setpts=PTS-STARTPTS,fps=${sampleFps}:round=up,scale=${width}:${height},setsar=1,format=yuv420p`;
  const stats = execFileSync("ffmpeg", [
    "-v", "error", "-i", before, "-i", after, "-filter_complex",
    `[0:v:0]${scale}[a];[1:v:0]${scale}[b];[a][b]ssim=stats_file=-:shortest=1[diff]`,
    "-map", "[diff]", "-an", "-f", "null", "-",
  ], options).toString();
  const frames = Array.from(stats.matchAll(/n:(\d+).*All:(-?[0-9.]+)/g), ([, n, ssim]) => ({
    t: round((Number(n) - 1) / sampleFps, 2), score: Math.max(0, Math.min(1, 1 - Number(ssim))),
  }));
  if (!frames.length) throw new Error("No comparable video frames");
  const peaks = findPeaks(frames);
  const strongest = Math.min(durationSec, peaks[0]?.t ?? durationSec / 2);
  const samples = Array(Math.min(maxSamples, frames.length)).fill(0);
  let total = 0, maxDiff = 0;
  for (const [i, { score }] of frames.entries()) {
    // Keep short flashes visible even when several frames share one sample.
    const bucket = Math.floor(i * samples.length / frames.length);
    samples[bucket] = Math.max(samples[bucket], score);
    total += score;
    maxDiff = Math.max(maxDiff, score);
  }
  return {
    ok: true, durationSec, sampleFps, maxDiff: round(maxDiff), avgDiff: round(total / frames.length),
    samples: samples.map(value => round(value)), peaks: peaks.sort((a, b) => a.t - b.t),
    stripFrames: extractStrip(after, outDir, relPrefix, durationSec, strongest, stripCount),
  };
}
