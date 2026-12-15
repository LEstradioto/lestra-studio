import en from "./i18n-en.mjs";
import pt from "./i18n-pt.mjs";

const supported = value => value === "en" || value === "pt-BR";

export function queryLanguage() {
  const value = new URLSearchParams(globalThis.location?.search).get("lang");
  return supported(value) ? value : null;
}

function cachedLanguage() {
  try { return localStorage.getItem("ls_lang"); } catch { return null; }
}

let language = queryLanguage() || (cachedLanguage() === "pt-BR" ? "pt-BR" : "en");

export function getLang() {
  return language;
}

export function t(key, params = {}) {
  const catalog = language === "pt-BR" ? pt : en;
  const localized = Object.hasOwn(catalog, key) ? catalog[key] : null;
  const text = localized ?? (Object.hasOwn(en, key) ? en[key] : null) ?? key;
  return text.replace(/\{(\w+)\}/g, (token, name) => Object.hasOwn(params, name) ? String(params[name] ?? "") : token);
}

export function tCount(key, params) {
  return t(key + (params.count === 1 ? "One" : "Other"), params);
}

export function formatDecimal(value) {
  return value.toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false });
}

export function formatDate(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleDateString(language, { day: "2-digit", month: "short", year: "numeric" });
}

export function applyStaticI18n() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = language;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    // Keep embedded key caps, counters and icons in place.
    const node = el.firstChild;
    if (node?.nodeType === Node.TEXT_NODE) node.data = t(el.dataset.i18n) + (node.nextSibling ? " " : "");
    else el.textContent = t(el.dataset.i18n);
  }
  for (const attr of ["placeholder", "title", "aria-label", "tip"]) {
    const marker = "data-i18n-" + attr;
    for (const el of document.querySelectorAll("[" + marker + "]")) {
      el.setAttribute(attr === "tip" ? "data-tip" : attr, t(el.getAttribute(marker)));
    }
  }
  for (const inspector of document.querySelectorAll("eyeball-inspector")) inspector.lang = language;
}

export function setLang(next) {
  const previous = language;
  language = supported(next) ? next : "en";
  if (!queryLanguage() && cachedLanguage() !== language) {
    try { localStorage.setItem("ls_lang", language); } catch {}
  }
  if (previous === language) return false;
  applyStaticI18n();
  globalThis.document?.dispatchEvent(new Event("studio-language-change"));
  return true;
}

export function syncLangFromState(state) {
  return setLang(queryLanguage() || state?.language);
}
