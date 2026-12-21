import { esc, saveViewerPrefs, ui } from "../../core/context.mjs";
import { getLang, t as tr } from "../../core/i18n.mjs";
import { itemEvalData } from "./model.mjs";
// Optional telemetry line for the current comparison. Nothing is rendered while the toggle is off.

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const pct = (v, digits) => `${v.toLocaleString(getLang(), { maximumFractionDigits: digits })}%`;
const ratio = (v) => pct(v <= 1 ? v * 100 : v, 1);

function size(dim) {
  const w = num(dim?.w ?? dim?.width);
  const h = num(dim?.h ?? dim?.height);
  return w && h ? `${w}×${h}` : "";
}

/** Only metrics the engine recorded for this item: [{ label, value, tone? }]. */
export function nerdMetrics(item) {
  const { evalMeta, bands } = itemEvalData(item);
  const ev = evalMeta || {};
  const out = [];
  const add = (label, value, tone = "") => out.push({ label, value, tone });

  const raw = num(ev.rawDiffPct) ?? num(ev.diffPct);
  const aligned = num(ev.alignedDiffPct);
  const pixels = num(ev.rawDiffPixels);
  const ssim = num(ev.ssim);
  const phash = num(ev.phashSimilarity);
  if (raw !== null) add(tr("metricRawDiff"), pct(raw, 3));
  if (aligned !== null && aligned !== raw) add(tr("metricAlignedDiff"), pct(aligned, 3));
  if (pixels !== null) add(tr("metricPixels"), pixels.toLocaleString(getLang()));
  if (ssim !== null) add("SSIM", ratio(ssim));
  if (phash !== null) add("pHash", ratio(phash));

  const before = size(item?.dimensions?.before);
  const after = size(item?.dimensions?.after);
  if (before || after) add(tr("metricSize"), before && after && before !== after ? `${before} → ${after}` : after || before);

  if (bands?.bands?.length || (bands?.deferred && Number(bands?.bandCount) > 0)) {
    const anchored = Array.isArray(bands.bands)
      ? bands.bands.filter((b) => ["matched", "anchored"].includes(String(b?.type ?? b?.kind))).length
      : Number(bands.anchoredCount || 0);
    const dy = Math.round(num(bands.totalDeltaY ?? bands.netDeltaHeight) || 0);
    add(tr("metricBands"), `${tr("metricAnchored", { value: anchored })} · ΔY ${dy > 0 ? "+" : ""}${dy}px`);
  }
  if (Array.isArray(ev.domFindings)) add("DOM", String(ev.domFindings.length));
  if (Array.isArray(ev.ariaFindings)) add("ARIA", String(ev.ariaFindings.length));

  const http = num(ev.httpStatus);
  const attempts = num(ev.attempts);
  if (http !== null) add("HTTP", String(http), http >= 400 ? "bad" : "");
  if (attempts) add(tr("metricAttempts"), String(attempts));
  if (ev.smartPass === true) add("", "Smart Pass", "ok");
  return out;
}

export function nerdMetricsButtonHtml() {
  return `<button type="button" id="btnNerdMetrics" class="icon-btn nerd-btn ${ui.nerdMetrics ? "on" : ""}" aria-pressed="${ui.nerdMetrics}" title="${tr("nerdMetricsToggle")}" aria-label="${tr("nerdMetricsToggle")}"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg></button>`;
}

export function nerdMetricsBarHtml(item) {
  if (!ui.nerdMetrics || !item || item.isTechnicalPolish) return "";
  const metrics = nerdMetrics(item);
  const body = metrics.length
    ? metrics.map((m) => `<span class="nm ${m.tone}">${m.label ? `<span class="nm-k">${esc(m.label)}</span>` : ""}<span class="nm-v">${esc(m.value)}</span></span>`).join("")
    : `<span class="nm"><span class="nm-k">${tr("nerdMetricsEmpty")}</span></span>`;
  return `<div class="nerd-bar" id="nerdMetricsBar" role="group" aria-label="${tr("nerdMetricsLabel")}">${body}</div>`;
}

/** Keep the line in step with the current item and variant without a full render. */
export function syncNerdMetrics(item) {
  const btn = document.getElementById("btnNerdMetrics");
  btn?.classList.toggle("on", ui.nerdMetrics);
  btn?.setAttribute("aria-pressed", String(ui.nerdMetrics));
  const html = nerdMetricsBarHtml(item);
  document.getElementById("dz")?.classList.toggle("has-nerd", Boolean(html));
  const bar = document.getElementById("nerdMetricsBar");
  if (bar?.outerHTML === html) return;
  bar?.remove();
  if (html) document.getElementById("hudTL")?.insertAdjacentHTML("afterend", html);
}

export function bindNerdMetrics(item) {
  document.getElementById("btnNerdMetrics")?.addEventListener("click", () => {
    ui.nerdMetrics = !ui.nerdMetrics;
    saveViewerPrefs();
    syncNerdMetrics(item);
  });
}
