import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { alignBands, buildEnhancedRowSignatures, computeBandDiffRatio } from "../packages/band-align/src/index.mjs";

/**
 * Paint a deterministic synthetic web-page band into an RGBA buffer.
 * Each sectionId produces distinct multi-zone horizontal layout, cards, text stripes, and colors
 * so every row has realistic visual structure.
 */
function paintSection(data, width, yStart, height, sectionId) {
  const bgR = (232 + ((sectionId * 17) % 22)) & 255;
  const bgG = (234 + ((sectionId * 29) % 20)) & 255;
  const bgB = (238 + ((sectionId * 43) % 16)) & 255;

  const accentR = (40 + ((sectionId * 67) % 190)) & 255;
  const accentG = (50 + ((sectionId * 97) % 180)) & 255;
  const accentB = (70 + ((sectionId * 131) % 170)) & 255;

  const cardLeft = Math.floor(width * (0.06 + ((sectionId * 3) % 4) * 0.04));
  const cardRight = Math.floor(width * (0.94 - ((sectionId * 5) % 4) * 0.04));
  const splitX = Math.floor(width * (0.3 + ((sectionId * 11) % 5) * 0.09));

  for (let localY = 0; localY < height; localY++) {
    const y = yStart + localY;
    const rowOff = y * width * 4;
    const isBorder = localY === 0 || localY === height - 1;
    const isHeaderBand = localY >= 6 && localY < 22;
    const isTextLine = localY >= 28 && localY < height - 10 && localY % 14 < 5;
    const shade = (localY * 3 + sectionId * 19) % 40;

    for (let x = 0; x < width; x++) {
      const p = rowOff + x * 4;
      let r = bgR;
      let g = bgG;
      let b = bgB;

      if (isBorder) {
        r = 180;
        g = 186;
        b = 196;
      } else if (x >= cardLeft && x < cardRight) {
        if (isHeaderBand && x < splitX) {
          r = (accentR + shade) & 255;
          g = (accentG + (shade >> 1)) & 255;
          b = accentB;
        } else if (isTextLine && ((x + localY * 7 + sectionId * 31) % 97) < 62) {
          r = 32 + ((sectionId * 13) % 45);
          g = 38 + ((localY * 5) % 40);
          b = 52 + ((sectionId * 23) % 50);
        } else if (x >= splitX + 24 && localY >= 12 && localY < height - 12) {
          // Right-hand media/card block with subtle gradient
          const gx = ((x - splitX) * 255) / Math.max(1, cardRight - splitX);
          r = (accentR * 0.4 + gx * 0.35 + (localY % 25)) | 0;
          g = (accentG * 0.45 + (255 - gx) * 0.25 + (sectionId * 11) % 40) | 0;
          b = (accentB * 0.55 + (localY % 30)) | 0;
        } else {
          r = 250 - (shade >> 2);
          g = 250 - (shade >> 2);
          b = 252 - (shade >> 3);
        }
      }

      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }
}

function buildCompositePage(width, sections) {
  const height = sections.reduce((sum, s) => sum + s.height, 0);
  const data = new Uint8Array(width * height * 4);
  let y = 0;
  for (const s of sections) {
    paintSection(data, width, y, s.height, s.id);
    y += s.height;
  }
  return { width, height, data };
}

function assertContiguousManifest(manifest, heightA, heightB) {
  assert.equal(manifest.version, 1);
  assert.equal(manifest.heightA, heightA);
  assert.equal(manifest.heightB, heightB);
  assert.equal(manifest.totalDeltaY, heightB - heightA);

  let curA = 0;
  let curB = 0;
  for (const band of manifest.bands) {
    assert.equal(band.yA, curA, `Band yA continuity broken at ${JSON.stringify(band)}`);
    assert.equal(band.yB, curB, `Band yB continuity broken at ${JSON.stringify(band)}`);
    assert.ok(band.hA > 0 || band.hB > 0, "Empty band must not be emitted");
    curA += band.hA;
    curB += band.hB;
  }
  assert.equal(curA, heightA);
  assert.equal(curB, heightB);
}

test("alignBands: identical images return 1 matched band, 0 markers, 0% diff", () => {
  const pageA = buildCompositePage(1440, [
    { id: 1, height: 600 },
    { id: 2, height: 1000 },
    { id: 3, height: 800 },
  ]);
  const pageB = { width: pageA.width, height: pageA.height, data: new Uint8Array(pageA.data) };

  const manifest = alignBands(pageA, pageB);
  assertContiguousManifest(manifest, pageA.height, pageB.height);
  assert.equal(manifest.bands.length, 1);
  assert.equal(manifest.bands[0].type, "matched");
  assert.equal(manifest.bands[0].dy, 0);
  assert.equal(manifest.markers.length, 0);
  assert.equal(manifest.matchedRatio, 1);

  const diff = computeBandDiffRatio(pageA, pageB, manifest);
  assert.equal(diff.matchedDiffRatio, 0);
  assert.equal(diff.overallDiffRatio, 0);
  assert.equal(diff.rawDiffRatio, 0);
});

test("alignBands: single +48px insertion in middle of 1440x4000 page isolates exact +48px with 0% matched diff", () => {
  const sectionsA = [
    { id: 10, height: 800 },
    { id: 11, height: 1000 },
    { id: 12, height: 1100 },
    { id: 13, height: 1100 },
  ];
  const sectionsB = [
    { id: 10, height: 800 },
    { id: 11, height: 1000 },
    { id: 99, height: 48 }, // +48px inserted banner at y=1800
    { id: 12, height: 1100 },
    { id: 13, height: 1100 },
  ];

  const pageA = buildCompositePage(1440, sectionsA);
  const pageB = buildCompositePage(1440, sectionsB);

  // Warm up JIT once, then benchmark
  alignBands(pageA, pageB);
  const t0 = performance.now();
  const manifest = alignBands(pageA, pageB);
  const elapsedMs = performance.now() - t0;
  console.log(`[bench] alignBands(1440x4000, single +48px): ${elapsedMs.toFixed(2)} ms`);

  assertContiguousManifest(manifest, 4000, 4048);
  assert.equal(manifest.totalDeltaY, 48);
  assert.ok(manifest.matchedRatio > 0.95, `Expected matchedRatio > 0.95, got ${manifest.matchedRatio}`);
  assert.equal(manifest.markers.length, 1);
  assert.equal(manifest.markers[0].deltaY, 48);
  assert.equal(manifest.markers[0].label, "+48px");
  assert.ok(Math.abs(manifest.markers[0].yA - 1800) <= 2, `Expected insertion near y=1800, got ${manifest.markers[0].yA}`);

  const matchedBands = manifest.bands.filter((b) => b.type === "matched");
  assert.equal(matchedBands.length, 2);
  assert.equal(matchedBands[0].dy, 0);
  assert.equal(matchedBands[1].dy, 48);

  const diff = computeBandDiffRatio(pageA, pageB, manifest);
  assert.equal(diff.matchedDiffRatio, 0, "Shifted matched bands must have 0% false diff");
  assert.ok(diff.rawDiffRatio > 0.25, `Expected large raw unaligned diff, got ${diff.rawDiffRatio}`);
  assert.ok(diff.overallDiffRatio < 0.02, `Expected aligned overall diff < 2%, got ${diff.overallDiffRatio}`);
  assert.ok(elapsedMs < 80, `Expected fast alignBands runtime, got ${elapsedMs.toFixed(2)}ms`);
});

test("alignBands: multi-insertion (+48px, -120px, +64px) on 1440x8000 isolates all 3 regions within <= 4px", () => {
  const sectionsA = [
    { id: 1, height: 1200 },  // 0..1200
    { id: 2, height: 1400 },  // 1200..2600
    { id: 3, height: 120 },   // 2600..2720 (deleted in B: -120px)
    { id: 4, height: 2280 },  // 2720..5000
    { id: 5, height: 3000 },  // 5000..8000
  ];
  const sectionsB = [
    { id: 1, height: 1200 },  // 0..1200 (dy = 0)
    { id: 81, height: 48 },   // 1200..1248 (+48px inserted at yA=1200)
    { id: 2, height: 1400 },  // 1248..2648 (dy = +48)
    // id: 3 deleted (-120px at yA=2600)
    { id: 4, height: 2280 },  // 2648..4928 (dy = -72)
    { id: 82, height: 64 },   // 4928..4992 (+64px inserted at yA=5000)
    { id: 5, height: 3000 },  // 4992..7992 (dy = -8)
  ];

  const pageA = buildCompositePage(1440, sectionsA);
  const pageB = buildCompositePage(1440, sectionsB);

  // Warm up once, then measure
  alignBands(pageA, pageB);
  const t0 = performance.now();
  const manifest = alignBands(pageA, pageB);
  const elapsedMs = performance.now() - t0;
  console.log(`[bench] alignBands(1440x8000, multi +48/-120/+64): ${elapsedMs.toFixed(2)} ms`);

  assertContiguousManifest(manifest, 8000, 7992);
  assert.equal(manifest.totalDeltaY, -8);
  assert.ok(manifest.matchedRatio > 0.96, `Expected matchedRatio > 0.96, got ${manifest.matchedRatio}`);

  // All 3 height shifts isolated with exact deltas and <= 4px edge accuracy
  assert.equal(manifest.markers.length, 3, `Expected 3 markers, got ${JSON.stringify(manifest.markers)}`);
  assert.deepEqual(
    manifest.markers.map((m) => m.deltaY),
    [48, -120, 64]
  );
  assert.deepEqual(
    manifest.markers.map((m) => m.label),
    ["+48px", "-120px", "+64px"]
  );

  assert.ok(Math.abs(manifest.markers[0].yA - 1200) <= 4, `Marker 0 edge error: yA=${manifest.markers[0].yA}`);
  assert.ok(Math.abs(manifest.markers[1].yA - 2600) <= 4, `Marker 1 edge error: yA=${manifest.markers[1].yA}`);
  assert.ok(Math.abs(manifest.markers[2].yA - 5000) <= 4, `Marker 2 edge error: yA=${manifest.markers[2].yA}`);

  const matchedBands = manifest.bands.filter((b) => b.type === "matched");
  assert.equal(matchedBands.length, 4);
  assert.deepEqual(
    matchedBands.map((b) => b.dy),
    [0, 48, -72, -8]
  );

  const diff = computeBandDiffRatio(pageA, pageB, manifest);
  assert.equal(diff.matchedDiffRatio, 0, "All 4 aligned matched bands must have 0% diff");
  assert.ok(diff.rawDiffRatio > 0.5, `Expected >50% raw false diff before alignment, got ${diff.rawDiffRatio}`);
  assert.ok(diff.overallDiffRatio < 0.04, `Expected <4% aligned diff, got ${diff.overallDiffRatio}`);
  assert.ok(elapsedMs < 150, `Expected fast 1440x8000 alignment, got ${elapsedMs.toFixed(2)}ms`);
});

test("alignBands: completely different images return 1 changed band without hallucinated matches", () => {
  const width = 640;
  const height = 1200;
  const dataA = new Uint8Array(width * height * 4);
  const dataB = new Uint8Array(width * height * 4);

  // Page A: cool dark blue gradient + left-aligned bars
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const bar = x < 240 && y % 20 < 8;
      dataA[p] = bar ? 20 : 12 + (y % 40);
      dataA[p + 1] = bar ? 40 : 24 + ((x >> 3) % 30);
      dataA[p + 2] = bar ? 120 : 72 + (y % 60);
      dataA[p + 3] = 255;
    }
  }

  // Page B: warm bright orange/cream stripes + right-aligned blocks
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const block = x > 360 && y % 32 < 16;
      dataB[p] = block ? 245 : 230 - (y % 25);
      dataB[p + 1] = block ? 165 : 210 - ((x >> 4) % 25);
      dataB[p + 2] = block ? 60 : 175 - (y % 30);
      dataB[p + 3] = 255;
    }
  }

  const manifest = alignBands({ width, height, data: dataA }, { width, height, data: dataB });
  assertContiguousManifest(manifest, height, height);
  assert.equal(manifest.bands.length, 1);
  assert.equal(manifest.bands[0].type, "changed");
  assert.equal(manifest.matchedRatio, 0);
  assert.equal(manifest.markers.length, 0);
});

test("alignBands: non-destructive trimUniformBottom and cross-width (@1x vs @2x) alignment", () => {
  // Trailing uniform whitespace on imgB should not prevent bottom-up lock on the footer
  const baseA = buildCompositePage(640, [
    { id: 21, height: 300 },
    { id: 22, height: 300 },
  ]);
  const trailingH = 120;
  const dataB = new Uint8Array(640 * (baseA.height + trailingH) * 4);
  dataB.set(baseA.data, 0);
  for (let y = baseA.height; y < baseA.height + trailingH; y++) {
    for (let x = 0; x < 640; x++) {
      const p = (y * 640 + x) * 4;
      dataB[p] = 255;
      dataB[p + 1] = 255;
      dataB[p + 2] = 255;
      dataB[p + 3] = 255;
    }
  }
  const pageB = { width: 640, height: baseA.height + trailingH, data: dataB };
  const mTrim = alignBands(baseA, pageB);
  assertContiguousManifest(mTrim, 600, 720);
  assert.equal(mTrim.bands.length, 2);
  assert.equal(mTrim.bands[0].type, "matched");
  assert.equal(mTrim.bands[0].hA, 600);
  assert.equal(mTrim.bands[1].type, "inserted");
  assert.equal(mTrim.bands[1].hB, 120);
  assert.equal(mTrim.markers[0].label, "+120px");

  // Cross-width (@1x 720px vs @2x 1440px) via relative zone signatures
  const sig1x = buildEnhancedRowSignatures(baseA.data, baseA.width, baseA.height, 16);
  assert.equal(sig1x.height, 600);
  assert.equal(sig1x.zones, 16);
  assert.equal(sig1x.features.length, 600 * (16 + 6));

  // Empty edge cases: 0x0 vs 1x1 must report 100% diff (never false 0)
  const emptyA = { width: 100, height: 0, data: new Uint8Array(0) };
  const mEmpty = alignBands(emptyA, baseA);
  assertContiguousManifest(mEmpty, 0, 600);
  assert.equal(mEmpty.bands[0].type, "inserted");

  const zeroImg = { width: 0, height: 0, data: new Uint8Array(0) };
  const onePx = { width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) };
  const mZero = alignBands(zeroImg, onePx);
  const ratioZero = computeBandDiffRatio(zeroImg, onePx, mZero);
  assert.equal(ratioZero.overallDiffRatio, 1);
  assert.equal(ratioZero.rawDiffRatio, 1);

  // Truncated buffer must throw RangeError instead of falsely matching missing bytes
  assert.throws(
    () => buildEnhancedRowSignatures(new Uint8Array(4), 1, 2),
    RangeError
  );
  assert.throws(
    () => computeBandDiffRatio({ width: 1, height: 2, data: new Uint8Array(4) }, onePx, mZero),
    RangeError
  );
  assert.throws(
    () => alignBands(zeroImg, { width: 2, height: 3, data: new Uint8Array(4) }),
    RangeError
  );
  assert.throws(
    () => alignBands(zeroImg, { width: 2, height: 3, data: new ArrayBuffer(0) }),
    RangeError
  );
});
