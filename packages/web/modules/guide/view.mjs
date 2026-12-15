import { renderAll } from "../../core/runtime.mjs";
import { formatDate, t as tr } from "../../core/i18n.mjs";
import { esc, ui } from "../../core/context.mjs";
import { openCommandPalette } from "../../shell/command-palette.mjs";
import { brandMarkHtml, ic } from "../../ui/icons.mjs";
import { copyTextWithFeedback, renderSafeGuideMarkdown } from "../../ui/markdown.mjs";
import { renderToolRail, setToolsOpen } from "../../ui/tool-rail.mjs";

export function guideDocsForProject(proj) {
  if (!proj) return [];
  if (Array.isArray(proj.guideDocs) && proj.guideDocs.length) {
    return proj.guideDocs;
  }
  const fallback = [];
  if (proj.tasteMarkdown || (proj.tasteRules || []).length) {
    fallback.push({
      id: "taste-rules",
      label: "taste-rules.md",
      category: "taste",
      path: "taste-rules.md",
      relPath: "taste-rules.md",
      exists: true,
      content: proj.tasteMarkdown || (proj.tasteRules || []).map((r) => `- ${r}`).join("\n"),
      truncated: false,
      updatedAt: null,
      source: "project",
    });
  }
  for (const g of proj.styleGuides || []) {
    fallback.push({
      id: g.id || g.path,
      label: g.label || g.path,
      category: "doc",
      path: g.path,
      relPath: g.relPath || g.path,
      exists: g.exists !== false,
      content: g.content || "",
      truncated: Boolean(g.truncated),
      updatedAt: g.updatedAt || null,
      source: g.source || "repo",
    });
  }
  return fallback;
}

export { formatDate as formatGuideDate };

export function formatArchivedSummary(archivedCounts) {
  if (!archivedCounts || typeof archivedCounts !== "object") return "";
  const parts = [];
  const bundles = Number(archivedCounts.bundles) || 0;
  const reels = Number(archivedCounts.reels) || 0;
  const texts = Number(archivedCounts.texts) || 0;
  if (bundles > 0) parts.push(`${bundles} ${bundles === 1 ? tr("reviewLower") : tr("reviewsLower")}`);
  if (reels > 0) parts.push(`${reels} ${reels === 1 ? "reel" : "reels"}`);
  if (texts > 0) parts.push(`${texts} ${texts === 1 ? tr("text") : tr("texts")}`);
  return parts.join(" · ");
}

export function renderGuide(proj) {
  const pal = Object.entries(proj.brand?.palette || {});
  const terms = proj.compliance?.forbiddenTerms || [];
  const pairs = proj.compliance?.forbiddenPairs || [];
  const docs = guideDocsForProject(proj);
  const savedDocId = ui.guideDocByProject[proj.id];
  const activeDoc = docs.find((d) => d.id === savedDocId) || docs[0] || null;
  if (activeDoc) ui.guideDocByProject[proj.id] = activeDoc.id;

  const repoDisplay = proj.repoPath || tr("noLinkedRepository");
  const repoBasename = proj.repoPath
    ? (String(proj.repoPath).split(/[\\/]/).filter(Boolean).pop() || proj.repoPath)
    : tr("noRepository");
  const repoForPrompt = proj.repoPath || proj.id || tr("thisProject");
  const heroPrompt = tr("guidePrompt", { first: proj.name, repoForPrompt }) + " ";
  const palettePrompt = tr("palettePrompt", { first: proj.name, repoForPrompt }) + " ";
  const compliancePrompt = tr("compliancePrompt", { first: proj.name, repoForPrompt }) + " ";
  const archivedText = formatArchivedSummary(proj.archivedCounts);
  const archivedTotal = proj.archivedCounts && typeof proj.archivedCounts === "object"
    ? Object.values(proj.archivedCounts).reduce((sum, n) => sum + (Number(n) || 0), 0)
    : 0;
  const paletteOpen = Boolean(ui.guideOpen?.palette);
  const termsOpen = Boolean(ui.guideOpen?.terms);

  const guideRailHtml = renderToolRail({
    label: tr("guideSections"),
    triggerLabel: tr("guideSections"),
    extraClass: "guide-rail desktop-only-rail",
    items: [
      { icon: "home", label: tr("identity"), attrs: 'data-guide-jump="guideHero"' },
      { icon: "palette", label: tr("paletteCount", { value: pal.length }), attrs: 'data-guide-jump="guidePalette"' },
      { icon: "ban", label: tr("terms", { value: terms.length }), attrs: 'data-guide-jump="guideTerms"' },
      { icon: "doc", label: tr("documents", { value: docs.length }), attrs: 'data-guide-jump="guideDocs"' },
      { sep: true },
      { id: "btnGuideRailCopy", icon: "copy", label: tr("copyPrompt"), attrs: `data-copy-prompt="${esc(heroPrompt)}"` },
      { id: "btnGuideRailCmd", icon: "dots", label: tr("commands"), kbd: "⌘K", attrs: 'aria-haspopup="dialog"', ariaLabel: tr("openTheCommandPalette") },
    ],
  });

  const docViewHtml = activeDoc
    ? (() => {
        const docPrompt = tr("documentPrompt", { first: proj.name, second: activeDoc.label, third: activeDoc.path }) + " ";
        const docDate = formatDate(activeDoc.updatedAt);
        const displayPath = activeDoc.relPath || activeDoc.path || activeDoc.label;
        return `<div class="guide-doc-view">
          <div class="guide-doc-bar">
            <div class="guide-doc-meta">
              <span class="guide-doc-path">${esc(displayPath)}</span>
              ${docDate ? `<span class="guide-doc-date">${tr("updated", { docDate: esc(docDate) })}</span>` : ""}
              ${activeDoc.truncated ? `<span class="guide-src-tag" title="${tr("fileTruncatedInPreview")}">${tr("previewLower")}</span>` : ""}
            </div>
            <button type="button" class="guide-copy-btn" data-copy-prompt="${esc(docPrompt)}" title="${tr("copyAPromptToEditThisDocument")}" aria-label="${tr("copyPromptToEdit", { value: esc(activeDoc.label) })}">${ic("copy")} <span>${tr("copyPrompt")}</span></button>
          </div>
          ${!activeDoc.exists
            ? `<div class="guide-doc-empty">${tr("referencedFileNotFoundIn")} <span class="mono">${esc(activeDoc.path)}</span>. Use <strong>${tr("copyPrompt")}</strong> ${tr("requestGuideUpdate")}</div>`
            : !String(activeDoc.content || "").trim()
              ? `<div class="guide-doc-empty">${tr("emptyDocumentIn")} <span class="mono">${esc(displayPath)}</span>.</div>`
              : `<article class="guide-md">${renderSafeGuideMarkdown(activeDoc.content)}</article>`}
        </div>`;
      })()
    : `<div class="guide-doc-empty">${tr("noProjectDocumentsYetAdd")} <span class="mono">DESIGN.md</span>, <span class="mono">VOICE.md</span>, <span class="mono">STORYBOARD.md</span> ${tr("or")} <span class="mono">taste-rules.md</span> ${tr("toTheRepository")}</div>`;

  return `<section class="dz guide-stage has-rail" id="guideStageRoot" aria-label="${tr("projectGuide")}">
    ${guideRailHtml}
    <div class="scroll guide-scroll"><div class="guide-wrap">
    <header class="guide-hero" id="guideHero">
      <div class="guide-hero-id">
        <div class="guide-logo">${brandMarkHtml(proj.id, proj.hasBrandLogo, `<span class="mark" style="width:100%;height:100%;margin:0;border-radius:10px"></span>`)}</div>
        <div class="guide-hero-text">
          <h1>${esc(proj.name)}</h1>
          ${proj.tagline ? `<div class="guide-tagline">${esc(proj.tagline)}</div>` : ""}
          <div class="guide-meta-row">
            <span class="guide-path-pill"><span class="gp-full">${esc(repoDisplay)}</span><span class="gp-short">${esc(repoBasename)}</span></span>
            ${proj.isRepoFirst ? `<span class="guide-badge-repo" title="${tr("guidesReadStraightFromTheRepository")}">repo-first</span>` : ""}
            ${archivedText ? `<span class="guide-archived-pill" title="${tr("itemsArchivedDuringInboxZero")}">${ic("check")} <span class="ga-full">${tr("archivedSummary", { archivedText: esc(archivedText) })}</span><span class="ga-short">${tr("archived", { archivedTotal })}</span></span>` : ""}
          </div>
        </div>
      </div>
      <button type="button" class="guide-copy-btn" data-copy-prompt="${esc(heroPrompt)}" title="${tr("copyPromptToUpdateThisProjectS")}" aria-label="${tr("copyPromptToUpdateGuidesFor", { value: esc(proj.name) })}">${ic("copy")} <span>${tr("copyPrompt")}</span></button>
    </header>

    <div class="guide-id-grid">
      <section class="guide-card guide-collapsible ${paletteOpen ? "is-open" : ""}" id="guidePalette" aria-label="${tr("colourPalette")}">
        <div class="guide-card-head">
          <button type="button" class="guide-summary-btn" data-guide-toggle="palette" aria-expanded="${paletteOpen}">
            <span class="lbl">${tr("palette", { value: pal.length })}</span>
            ${pal.length ? `<span class="guide-preview-dots" aria-hidden="true">${pal.slice(0, 5).map(([, v]) => `<i style="background:${esc(v)}"></i>`).join("")}</span>` : ""}
            <span class="guide-chev" aria-hidden="true">${ic("chevronDown")}</span>
          </button>
          <button type="button" class="guide-copy-btn" data-copy-prompt="${esc(palettePrompt)}" title="${tr("copyPromptToEditThePalette")}" aria-label="${tr("copyPromptToEditThePalette")}">${ic("copy")} <span>${tr("copyPrompt")}</span></button>
        </div>
        <div class="guide-collapsible-body">
          ${pal.length
            ? `<div class="guide-swatches">${pal.map(([k, v]) => `
                <button type="button" class="guide-swatch" data-copy-hex="${esc(v)}" title="${tr("copyColorValue", { first: esc(v), second: esc(k) })}" aria-label="${tr("copyColor", { first: esc(k), second: esc(v) })}">
                  <span class="guide-swatch-box" style="background:${esc(v)}" aria-hidden="true"></span>
                  <span class="guide-swatch-name">${esc(k)}</span>
                  <span class="guide-swatch-hex">${esc(v)}</span>
                </button>`).join("")}</div>`
            : `<div class="muted" style="font-size:12.5px">${tr("noColorsInThisPalette")}</div>`}
        </div>
      </section>

      <section class="guide-card guide-collapsible ${termsOpen ? "is-open" : ""}" id="guideTerms" aria-label="${tr("bannedTermsAndCompliance")}">
        <div class="guide-card-head">
          <button type="button" class="guide-summary-btn" data-guide-toggle="terms" aria-expanded="${termsOpen}">
            <span class="lbl">${tr("bannedTerms", { value: terms.length })}</span>
            ${terms.length ? `<span class="guide-preview-count" aria-hidden="true">${terms.length}</span>` : ""}
            <span class="guide-chev" aria-hidden="true">${ic("chevronDown")}</span>
          </button>
          <button type="button" class="guide-copy-btn" data-copy-prompt="${esc(compliancePrompt)}" title="${tr("copyPromptToEditComplianceAndCopy")}" aria-label="${tr("copyPromptToEditBannedTerms")}">${ic("copy")} <span>${tr("copyPrompt")}</span></button>
        </div>
        <div class="guide-collapsible-body">
          ${terms.length
            ? `<div class="guide-vetos">${terms.map((t) => `<span class="guide-veto-chip">${esc(t)}</span>`).join("")}</div>`
            : `<div class="muted" style="font-size:12.5px">${tr("noBannedTerms")}</div>`}
          ${pairs.length ? `<div class="guide-pairs">
            <span class="lbl" style="font-size:10.5px">${tr("bannedCombinations")}</span>
            ${pairs.map((p) => {
              const label = Array.isArray(p) ? p.join(" + ") : (p?.terms ? p.terms.join(" + ") : String(p || ""));
              return `<div class="guide-pair-row">${esc(label)}</div>`;
            }).join("")}
          </div>` : ""}
        </div>
      </section>
    </div>

    <section class="guide-card guide-docs-card" id="guideDocs" aria-label="${tr("livingProjectDocuments")}">
      <div class="guide-card-head guide-docs-head">
        <span class="lbl">${tr("projectDocuments", { value: docs.length })}</span>
      </div>
      ${docs.length > 1 ? `<div class="guide-doc-tabs" role="tablist" aria-label="${tr("selectDocument")}">
        ${docs.map((d) => {
          const on = activeDoc && d.id === activeDoc.id;
          const srcLabel = d.source === "repo" ? "repo" : tr("project");
          return `<button type="button" role="tab" aria-selected="${on}" class="guide-doc-tab ${on ? "on" : ""}" data-guide-doc="${esc(d.id)}" title="${esc(d.relPath || d.path || d.label)}">
            ${!d.exists ? `<span class="guide-missing-dot" title="${tr("fileNotFound")}" aria-hidden="true"></span>` : ""}
            <span>${esc(d.label)}</span>
            <span class="guide-src-tag">${esc(srcLabel)}</span>
          </button>`;
        }).join("")}
      </div>` : ""}
      ${docViewHtml}
    </section>
  </div></div></section>`;
}

export function bindGuide(proj) {
  const main = document.getElementById("main");
  if (!main) return;
  main.querySelectorAll("[data-copy-prompt]").forEach((btn) => {
    btn.onclick = () => copyTextWithFeedback(btn.dataset.copyPrompt || "", btn, tr("promptCopied"));
  });
  main.querySelectorAll("[data-copy-hex]").forEach((btn) => {
    btn.onclick = () => {
      const hex = btn.dataset.copyHex || "";
      copyTextWithFeedback(hex, null, tr("hexCopied", { hex }));
    };
  });
  main.querySelectorAll("[data-guide-doc]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.guideDoc;
      if (!id || ui.guideDocByProject[proj.id] === id) return;
      ui.guideDocByProject[proj.id] = id;
      renderAll();
    };
  });
  main.querySelectorAll("[data-guide-toggle]").forEach((btn) => {
    btn.onclick = () => {
      const key = btn.dataset.guideToggle;
      if (!key) return;
      const next = !ui.guideOpen[key];
      ui.guideOpen[key] = next;
      const card = btn.closest(".guide-collapsible");
      card?.classList.toggle("is-open", next);
      btn.setAttribute("aria-expanded", String(next));
    };
  });
  main.querySelectorAll("[data-guide-jump]").forEach((btn) => {
    btn.onclick = () => {
      const target = document.getElementById(btn.dataset.guideJump);
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    };
  });
  document.getElementById("btnGuideRailCmd")?.addEventListener("click", (e) => {
    e.stopPropagation();
    setToolsOpen(false);
    openCommandPalette("commands");
  });
}
