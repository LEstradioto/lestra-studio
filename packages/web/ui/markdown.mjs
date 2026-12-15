import { t as tr } from "../core/i18n.mjs";
import { esc, toast } from "../core/context.mjs";
import { ic } from "./icons.mjs";

export async function copyTextWithFeedback(text, btn = null, toastMsg = tr("promptCopied")) {
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {}
  }
  if (btn && ok) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    clearTimeout(btn._copyTimer);
    btn.classList.add("copied");
    btn.innerHTML = `${ic("check")} <span>${tr("copied")}</span>`;
    btn._copyTimer = setTimeout(() => {
      if (document.contains(btn)) {
        btn.classList.remove("copied");
        if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
      }
    }, 1800);
  }
  toast(ok ? toastMsg : tr("couldNotCopyAutomatically"));
  return ok;
}

export function renderSafeGuideMarkdown(md) {
  const src = String(md || "").replace(/\r\n?/g, "\n");
  if (!src.trim()) return "";

  const renderInline = (raw) => {
    let s = esc(raw);
    const codeSlots = [];
    s = s.replace(/`([^`\n]+)`/g, (_, inner) => {
      const idx = codeSlots.length;
      codeSlots.push(`<code>${inner}</code>`);
      return `\u0000C${idx}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (full, label, url) => {
      if (/&(?:quot|lt|gt);/.test(url)) return full;
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => codeSlots[Number(i)] || "");
    return s;
  };

  const splitPipeRow = (line) => {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    return trimmed.split("|").map((cell) => cell.trim());
  };
  const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);

  const lines = src.split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (/^\s*```/.test(line)) {
      i += 1;
      const codeLines = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${esc(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    // Headings # .. ####
    const hm = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (hm) {
      const level = hm[1].length;
      out.push(`<h${level}>${renderInline(hm[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote><p>${qLines.map(renderInline).join("<br>")}</p></blockquote>`);
      continue;
    }

    // Simple pipe table
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitPipeRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitPipeRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join("")}</tr></thead>`;
      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInline(r[ci] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<div class="guide-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*•]\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+\.\s+/, ""))}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]) &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      pLines.push(lines[i].trim());
      i += 1;
    }
    if (pLines.length) {
      out.push(`<p>${pLines.map(renderInline).join("<br>")}</p>`);
    }
  }

  return out.join("\n");
}
