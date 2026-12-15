import { getLang, t as tr } from "../../core/i18n.mjs";
// Markdown-to-blocks renderer for Textos: blocks, GFM tables, alerts and sentence spans that anchors can target.
import { esc } from "../../core/context.mjs";

export function stripInlineMd(str) {
  return String(str ?? "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "");
}

function formatInlineMd(raw) {
  const s = String(raw ?? "");
  const tokens = [];
  const stash = (html) => {
    const idx = tokens.push(html) - 1;
    return `\u0000MD${idx}\u0000`;
  };
  let out = esc(s);
  // Inline code first so markdown inside backticks stays literal
  out = out.replace(/`([^`\n]+)`/g, (_, code) => stash(`<code class="doc-md-code">${code}</code>`));
  // Safe external links only (http/https)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return stash(`<a class="doc-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  });
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_\n]+?)__/g, "<strong>$1</strong>");
  out = out.replace(/~~([^~\n]+?)~~/g, "<del>$1</del>");
  out = out.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>");
  return out.replace(/\u0000MD(\d+)\u0000/g, (_, i) => tokens[Number(i)] || "");
}

function findProtectedInlineSpans(line) {
  const ranges = [];
  const patterns = [
    /`[^`\n]+`/g,
    /\[[^\]\n]+\]\([^\s)\n]+\)/g,
    /\*\*[^*\n]+?\*\*/g,
    /__[^_\n]+?__/g,
    /~~[^~\n]+?~~/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(line)) !== null) {
      ranges.push([m.index, m.index + m[0].length]);
    }
  }
  return ranges;
}

export function splitLineIntoSentenceSpans(line, baseOffset) {
  const spans = [];
  if (!line) return spans;
  let pieces = [];
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    try {
      const seg = new Intl.Segmenter(getLang(), { granularity: "sentence" });
      for (const s of seg.segment(line)) {
        pieces.push({ start: s.index, end: s.index + s.segment.length });
      }
    } catch {}
  }
  if (!pieces.length) {
    const re = /[^.!?…]+(?:[.!?…]+|$)/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      pieces.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  // Never split a sentence inside inline Markdown spans (`code`, **bold**, __bold__, ~~strike~~, [link](url))
  const protectedRanges = findProtectedInlineSpans(line);
  if (protectedRanges.length && pieces.length > 1) {
    const merged = [pieces[0]];
    for (let i = 1; i < pieces.length; i++) {
      const prev = merged[merged.length - 1];
      const cur = pieces[i];
      const splitAt = cur.start;
      const breaksProtected = protectedRanges.some(([ps, pe]) => ps < splitAt && splitAt < pe);
      if (breaksProtected) {
        prev.end = cur.end;
      } else {
        merged.push(cur);
      }
    }
    pieces = merged;
  }
  for (const p of pieces) {
    let s = p.start;
    let e = p.end;
    while (s < e && /\s/.test(line[s])) s += 1;
    while (e > s && /\s/.test(line[e - 1])) e -= 1;
    if (e > s) spans.push({ start: baseOffset + s, end: baseOffset + e });
  }
  return spans;
}

function renderLineSentencesHtml(text, absStart, absEnd, bIdx, sentCounter, useMd) {
  const lineStr = text.slice(absStart, absEnd);
  const sentSpans = splitLineIntoSentenceSpans(lineStr, absStart);
  const fmt = useMd ? formatInlineMd : esc;
  if (!sentSpans.length) return fmt(lineStr);
  let cursor = absStart;
  const out = [];
  for (const sp of sentSpans) {
    if (sp.start > cursor) out.push(fmt(text.slice(cursor, sp.start)));
    const sIdx = sentCounter.n++;
    out.push(`<span class="doc-sent" data-block-idx="${bIdx}" data-sent-idx="${sIdx}" data-raw-start="${sp.start}" data-raw-end="${sp.end}">${fmt(text.slice(sp.start, sp.end))}</span>`);
    cursor = sp.end;
  }
  if (cursor < absEnd) out.push(fmt(text.slice(cursor, absEnd)));
  return out.join("");
}

function splitMarkdownBlocks(text) {
  const blocks = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && text[i] === "\n") i += 1;
    if (i >= n) break;
    // Fenced code block ```...```
    if (text.startsWith("```", i)) {
      const firstNl = text.indexOf("\n", i);
      let end = n;
      if (firstNl >= 0) {
        const closeRe = /\n```[ \t]*(?=\n|$)/g;
        closeRe.lastIndex = firstNl;
        const cm = closeRe.exec(text);
        if (cm) end = cm.index + cm[0].length;
      }
      blocks.push({ start: i, end, fenced: true });
      i = end;
      continue;
    }
    // Regular block until blank line (\n\n) or next fenced code block
    let cur = i;
    while (cur < n) {
      const nl = text.indexOf("\n", cur);
      if (nl < 0) { cur = n; break; }
      const next = nl + 1;
      if (next >= n || text[next] === "\n" || text.startsWith("```", next)) {
        cur = nl;
        break;
      }
      cur = next;
    }
    if (cur > i) blocks.push({ start: i, end: cur, fenced: false });
    i = cur + 1;
  }
  return blocks;
}

function isTableSepLine(str) {
  const t = str.trim();
  if (!t.includes("|") || !t.includes("-")) return false;
  const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length >= 1 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c));
}

function parseTableAligns(sepStr) {
  return sepStr.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => {
    const s = c.trim();
    if (s.startsWith(":") && s.endsWith(":")) return "center";
    if (s.endsWith(":")) return "right";
    return "left";
  });
}

function splitTableRowCells(text, lineStart, lineEnd) {
  const raw = text.slice(lineStart, lineEnd);
  let lo = 0;
  let hi = raw.length;
  while (lo < hi && /\s/.test(raw[lo])) lo += 1;
  while (hi > lo && /\s/.test(raw[hi - 1])) hi -= 1;
  if (raw[lo] === "|") lo += 1;
  if (hi > lo && raw[hi - 1] === "|") hi -= 1;
  const cells = [];
  let segStart = lo;
  let inCode = false;
  for (let i = lo; i < hi; i++) {
    const ch = raw[i];
    if (ch === "`") { inCode = !inCode; continue; }
    if (ch === "\\" && i + 1 < hi) { i += 1; continue; }
    if (ch === "|" && !inCode) {
      cells.push({ start: lineStart + segStart, end: lineStart + i });
      segStart = i + 1;
    }
  }
  cells.push({ start: lineStart + segStart, end: lineStart + hi });
  return cells.map((c) => {
    let s = c.start;
    let e = c.end;
    while (s < e && /\s/.test(text[s])) s += 1;
    while (e > s && /\s/.test(text[e - 1])) e -= 1;
    return { start: s, end: e };
  });
}

const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;

const ALERT_LABELS = {
  get note() { return tr("note"); },
  get tip() { return tr("tip"); },
  get important() { return tr("important"); },
  get warning() { return tr("warning"); },
  get caution() { return tr("caution"); },
};

function renderListItemHtml(text, line, bIdx, sentCounter) {
  const m = /^(\s*)(?:([-*•])|(\d+)[.)])\s+/.exec(line.str);
  const indent = m ? m[1].length : 0;
  const isSub = indent >= 2;
  let start = line.start + (m ? m[0].length : 0);
  const rest = text.slice(start, line.end);
  const taskMatch = /^\[([ xX])\]\s+/.exec(rest);
  let chkHtml = "";
  if (taskMatch) {
    const checked = taskMatch[1].toLowerCase() === "x";
    chkHtml = `<span class="doc-md-chk ${checked ? "is-checked" : ""}" data-va-ui="true" aria-hidden="true">${checked ? "✓" : ""}</span>`;
    start += taskMatch[0].length;
  }
  return `<li class="doc-md-li ${isSub ? "is-sub" : ""}${taskMatch ? " is-task" : ""}">${chkHtml}${renderLineSentencesHtml(text, start, line.end, bIdx, sentCounter, true)}</li>`;
}

export function renderBlockDocumentHtml(rawText, { markdown = false } = {}) {
  const text = String(rawText ?? "");
  if (!text) return "";
  if (!markdown) {
    const blocks = [];
    const paraRe = /\n{2,}/g;
    let lastIdx = 0;
    let m;
    while ((m = paraRe.exec(text)) !== null) {
      blocks.push({ start: lastIdx, end: m.index });
      lastIdx = m.index + m[0].length;
    }
    blocks.push({ start: lastIdx, end: text.length });
    return blocks
      .filter((b) => b.end > b.start)
      .map((b, bIdx) => {
        const para = text.slice(b.start, b.end);
        const sentSpans = [];
        let lineStart = 0;
        while (lineStart <= para.length) {
          const nl = para.indexOf("\n", lineStart);
          const lineEnd = nl >= 0 ? nl : para.length;
          sentSpans.push(...splitLineIntoSentenceSpans(para.slice(lineStart, lineEnd), b.start + lineStart));
          if (nl < 0) break;
          lineStart = nl + 1;
        }
        if (!sentSpans.length) {
          return `<div class="doc-block" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}"><button type="button" class="doc-block-handle" data-va-ui="true" data-select-block="${bIdx}" aria-label="${tr("selectParagraph")}" title="${tr("selectTheWholeParagraph")}">¶</button><p class="doc-p">${esc(para)}</p></div>`;
        }
        let cursor = b.start;
        const inner = [];
        sentSpans.forEach((sp, sIdx) => {
          if (sp.start > cursor) inner.push(esc(text.slice(cursor, sp.start)));
          inner.push(`<span class="doc-sent" data-block-idx="${bIdx}" data-sent-idx="${sIdx}" data-raw-start="${sp.start}" data-raw-end="${sp.end}">${esc(text.slice(sp.start, sp.end))}</span>`);
          cursor = sp.end;
        });
        if (cursor < b.end) inner.push(esc(text.slice(cursor, b.end)));
        return `<div class="doc-block" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}"><button type="button" class="doc-block-handle" data-va-ui="true" data-select-block="${bIdx}" aria-label="${tr("selectParagraph")}" title="${tr("selectTheWholeParagraph")}">¶</button><p class="doc-p">${inner.join("")}</p></div>`;
      })
      .join("");
  }

  const blocks = splitMarkdownBlocks(text);
  return blocks.map((b, bIdx) => {
    const para = text.slice(b.start, b.end);
    const handle = `<button type="button" class="doc-block-handle" data-va-ui="true" data-select-block="${bIdx}" aria-label="${tr("selectBlock")}" title="${tr("selectTheWholeBlock")}">¶</button>`;

    if (b.fenced) {
      const nl = para.indexOf("\n");
      const lang = (nl >= 0 ? para.slice(3, nl) : "").trim();
      let body = nl >= 0 ? para.slice(nl + 1) : "";
      body = body.replace(/\n?```[ \t]*$/, "");
      return `<div class="doc-block doc-block-code" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<pre class="doc-md-pre">${lang ? `<span class="doc-md-lang" data-va-ui="true">${esc(lang)}</span>` : ""}<code>${esc(body)}</code></pre></div>`;
    }

    if (/^[ \t]*(?:[-*_][ \t]*){3,}$/.test(para)) {
      return `<div class="doc-block doc-block-hr" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}"><hr class="doc-md-hr" data-va-ui="true"></div>`;
    }

    // Split into lines with absolute offsets
    const lines = [];
    let pos = b.start;
    while (pos <= b.end) {
      const nl = text.indexOf("\n", pos);
      const lineEnd = nl >= 0 && nl < b.end ? nl : b.end;
      lines.push({ start: pos, end: lineEnd, str: text.slice(pos, lineEnd) });
      if (nl < 0 || nl >= b.end) break;
      pos = nl + 1;
    }

    const sentCounter = { n: 0 };

    // GFM Table (header row + separator row + >= 0 body rows)
    if (lines.length >= 2 && lines[0].str.includes("|") && isTableSepLine(lines[1].str)) {
      const aligns = parseTableAligns(lines[1].str);
      const headCells = splitTableRowCells(text, lines[0].start, lines[0].end);
      const theadHtml = `<thead><tr>${headCells.map((c, idx) => {
        const align = aligns[idx] || "left";
        const content = c.end > c.start ? renderLineSentencesHtml(text, c.start, c.end, bIdx, sentCounter, true) : "";
        return `<th style="text-align:${align}">${content}</th>`;
      }).join("")}</tr></thead>`;
      const bodyRows = lines.slice(2).filter((l) => l.str.includes("|"));
      const tbodyHtml = bodyRows.length
        ? `<tbody>${bodyRows.map((l) => {
            const cells = splitTableRowCells(text, l.start, l.end);
            const colCount = Math.max(headCells.length, cells.length);
            const tds = [];
            for (let idx = 0; idx < colCount; idx++) {
              const c = cells[idx];
              const align = aligns[idx] || "left";
              const content = c && c.end > c.start ? renderLineSentencesHtml(text, c.start, c.end, bIdx, sentCounter, true) : "";
              tds.push(`<td style="text-align:${align}">${content}</td>`);
            }
            return `<tr>${tds.join("")}</tr>`;
          }).join("")}</tbody>`
        : "";
      return `<div class="doc-block doc-block-table" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<div class="doc-md-table-wrap"><table class="doc-md-table">${theadHtml}${tbodyHtml}</table></div></div>`;
    }

    // Single heading line
    if (lines.length === 1) {
      const hm = /^(#{1,4})\s+(.+)$/.exec(lines[0].str);
      if (hm) {
        const lvl = hm[1].length;
        const contentStart = lines[0].start + hm[1].length + 1;
        const inner = renderLineSentencesHtml(text, contentStart, lines[0].end, bIdx, sentCounter, true);
        return `<div class="doc-block doc-block-h" data-block-idx="${bIdx}" data-raw-start="${contentStart}" data-raw-end="${lines[0].end}">${handle}<h${lvl} class="doc-md-h doc-md-h${lvl}">${inner}</h${lvl}></div>`;
      }
    }

    // Blockquote / GitHub Alert if every line starts with >
    if (lines.every((l) => /^\s*>/.test(l.str))) {
      const stripped = lines.map((l) => {
        const qm = /^\s*>\s?/.exec(l.str);
        const start = l.start + (qm ? qm[0].length : 0);
        return { start, end: l.end, str: text.slice(start, l.end) };
      });
      const alertMatch = stripped.length >= 2 && ALERT_RE.exec(stripped[0].str.trim());
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase();
        const bodyLines = stripped.slice(1).map((l) => renderLineSentencesHtml(text, l.start, l.end, bIdx, sentCounter, true));
        return `<div class="doc-block doc-block-quote" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<div class="doc-md-alert alert-${kind}"><div class="doc-md-alert-title" data-va-ui="true">${ALERT_LABELS[kind] || kind.toUpperCase()}</div><div>${bodyLines.join("<br>")}</div></div></div>`;
      }
      const quoteLines = stripped.map((l) => renderLineSentencesHtml(text, l.start, l.end, bIdx, sentCounter, true));
      return `<div class="doc-block doc-block-quote" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<blockquote class="doc-md-quote">${quoteLines.join("<br>")}</blockquote></div>`;
    }

    // List block (unordered, ordered, or mixed with indented sub-items)
    const isListLine = (s) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(s);
    if (lines.every((l) => isListLine(l.str))) {
      const firstIsOl = /^\s*\d+[.)]\s+/.test(lines[0].str);
      const tag = firstIsOl ? "ol" : "ul";
      const items = lines.map((l) => renderListItemHtml(text, l, bIdx, sentCounter));
      return `<div class="doc-block doc-block-list" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<${tag} class="doc-md-list">${items.join("")}</${tag}></div>`;
    }

    // Standard paragraph (supports heading line + body lines or mixed lines cleanly)
    const renderedLines = lines.map((l) => {
      const hm = /^(#{1,4})\s+/.exec(l.str);
      if (hm) {
        const lvl = hm[1].length;
        const start = l.start + hm[0].length;
        return `<span class="doc-md-inline-h doc-md-h${lvl}">${renderLineSentencesHtml(text, start, l.end, bIdx, sentCounter, true)}</span>`;
      }
      return renderLineSentencesHtml(text, l.start, l.end, bIdx, sentCounter, true);
    });
    return `<div class="doc-block" data-block-idx="${bIdx}" data-raw-start="${b.start}" data-raw-end="${b.end}">${handle}<p class="doc-p">${renderedLines.join("<br>")}</p></div>`;
  }).join("");
}
