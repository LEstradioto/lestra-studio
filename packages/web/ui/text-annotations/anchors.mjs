// Text anchors: map DOM selections and points to quote anchors (exact + context) and resolve them back to ranges.
/* ───────── Textos & Voz Ancorada em Trecho (BOS-30) ───────── */
import { stripInlineMd } from "./markdown.mjs";

export const VA_CONTEXT = 32;

export const VA_WORD_RE = /[\p{L}\p{N}_'-]/u;

export function vaBuildTextIndex(root) {
  const segments = [];
  let offset = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      if (!p || p.closest("[data-va-ui], script, style, noscript")) return NodeFilter.FILTER_REJECT;
      return node.nodeValue && node.nodeValue.length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const chunks = [];
  let cur = walker.nextNode();
  while (cur) {
    const text = cur.data;
    segments.push({ node: cur, start: offset, end: offset + text.length });
    chunks.push(text);
    offset += text.length;
    cur = walker.nextNode();
  }
  return { fullText: chunks.join(""), segments };
}

export function vaBoundaryToOffset(root, index, container, offset) {
  if (!root.contains(container)) return null;
  if (container.nodeType === Node.TEXT_NODE) {
    const seg = index.segments.find((s) => s.node === container);
    if (seg) return seg.start + Math.max(0, Math.min(offset, seg.node.data.length));
  }
  const probe = document.createRange();
  try { probe.setStart(container, offset); probe.collapse(true); } catch { return null; }
  for (const seg of index.segments) {
    if (probe.comparePoint(seg.node, 0) >= 0) return seg.start;
    if (probe.comparePoint(seg.node, seg.node.data.length) >= 0) return seg.end;
  }
  return index.fullText.length;
}

export function vaRangeFromOffsets(index, startOffset, endOffset) {
  if (startOffset < 0 || endOffset <= startOffset || endOffset > index.fullText.length || !index.segments.length) return null;
  let startSeg = null;
  let endSeg = null;
  for (const seg of index.segments) {
    if (!startSeg && seg.start <= startOffset && startOffset < seg.end) startSeg = seg;
    if (seg.start < endOffset && endOffset <= seg.end) { endSeg = seg; break; }
  }
  if (!startSeg || !endSeg) return null;
  const range = document.createRange();
  range.setStart(startSeg.node, startOffset - startSeg.start);
  range.setEnd(endSeg.node, endOffset - endSeg.start);
  return range;
}

export function vaQuoteFromRange(root, range, existingIndex) {
  if (!range || range.collapsed) return null;
  const index = existingIndex || vaBuildTextIndex(root);
  const rawStart = vaBoundaryToOffset(root, index, range.startContainer, range.startOffset);
  const rawEnd = vaBoundaryToOffset(root, index, range.endContainer, range.endOffset);
  if (rawStart === null || rawEnd === null || rawEnd <= rawStart) return null;
  let start = rawStart;
  let end = rawEnd;
  while (start < end && /\s/.test(index.fullText[start] || "")) start += 1;
  while (end > start && /\s/.test(index.fullText[end - 1] || "")) end -= 1;
  if (end <= start) return null;
  const exact = index.fullText.slice(start, end);
  const prefix = index.fullText.slice(Math.max(0, start - VA_CONTEXT), start);
  const suffix = index.fullText.slice(end, Math.min(index.fullText.length, end + VA_CONTEXT));
  const trimmedRange = vaRangeFromOffsets(index, start, end);
  return trimmedRange ? { quote: { exact, prefix, suffix, start, end }, range: trimmedRange } : null;
}

export function vaCommonSuffix(a, b) {
  let c = 0, ia = a.length - 1, ib = b.length - 1;
  while (ia >= 0 && ib >= 0 && a[ia] === b[ib]) { c++; ia--; ib--; }
  return c;
}

export function vaCommonPrefix(a, b) {
  let c = 0, m = Math.min(a.length, b.length);
  while (c < m && a[c] === b[c]) c++;
  return c;
}

function resolveQuoteTextInFullText(index, exact, prefix, suffix, start) {
  const { fullText } = index;
  if (!exact) return null;
  if (start >= 0 && start + exact.length <= fullText.length && fullText.slice(start, start + exact.length) === exact) {
    const ap = fullText.slice(Math.max(0, start - prefix.length), start);
    const as = fullText.slice(start + exact.length, Math.min(fullText.length, start + exact.length + suffix.length));
    if ((!prefix || ap === prefix) && (!suffix || as === suffix)) return vaRangeFromOffsets(index, start, start + exact.length);
  }
  const cands = [];
  let pos = 0;
  while (pos <= fullText.length - exact.length) {
    const f = fullText.indexOf(exact, pos);
    if (f === -1) break;
    cands.push(f);
    pos = f + 1;
  }
  if (!cands.length) return null;
  if (cands.length === 1) return vaRangeFromOffsets(index, cands[0], cands[0] + exact.length);
  let best = cands[0], bestScore = -1;
  for (const idx of cands) {
    const before = fullText.slice(Math.max(0, idx - prefix.length), idx);
    const after = fullText.slice(idx + exact.length, Math.min(fullText.length, idx + exact.length + suffix.length));
    const score = (vaCommonSuffix(before, prefix) + vaCommonPrefix(after, suffix)) * 10 - Math.abs(idx - start) / Math.max(1, fullText.length);
    if (score > bestScore) { bestScore = score; best = idx; }
  }
  return vaRangeFromOffsets(index, best, best + exact.length);
}

export function vaResolveQuote(root, quote, existingIndex) {
  if (!quote?.exact) return null;
  const index = existingIndex || vaBuildTextIndex(root);
  const { exact, prefix = "", suffix = "", start = 0 } = quote;
  const direct = resolveQuoteTextInFullText(index, exact, prefix, suffix, start);
  if (direct) return direct;
  const plain = stripInlineMd(exact).trim();
  if (plain && plain !== exact) {
    return resolveQuoteTextInFullText(index, plain, stripInlineMd(prefix), stripInlineMd(suffix), start);
  }
  return null;
}

export function vaCaretAtPoint(x, y) {
  if (typeof document.caretPositionFromPoint === "function") {
    const p = document.caretPositionFromPoint(x, y);
    if (p) return { node: p.offsetNode, offset: p.offset };
  }
  if (typeof document.caretRangeFromPoint === "function") {
    const r = document.caretRangeFromPoint(x, y);
    if (r) return { node: r.startContainer, offset: r.startOffset };
  }
  return null;
}

export function vaWordFromPoint(root, x, y) {
  const caret = vaCaretAtPoint(x, y);
  if (!caret || caret.node.nodeType !== Node.TEXT_NODE) return null;
  const tn = caret.node;
  const par = tn.parentElement;
  if (!par || !root.contains(par) || par.closest("[data-va-ui], a, button, input, textarea")) return null;
  const data = tn.data;
  if (!data.length) return null;
  let idx = Math.min(caret.offset, data.length - 1);
  if (!VA_WORD_RE.test(data[idx] || "")) {
    if (idx > 0 && VA_WORD_RE.test(data[idx - 1] || "")) idx -= 1;
    else return null;
  }
  const cr = document.createRange();
  cr.setStart(tn, idx);
  cr.setEnd(tn, Math.min(data.length, idx + 1));
  const rc = cr.getBoundingClientRect();
  if (!rc.width || x < rc.left - 8 || x > rc.right + 8 || y < rc.top - 8 || y > rc.bottom + 8) return null;
  let ws = idx, we = idx + 1;
  while (ws > 0 && VA_WORD_RE.test(data[ws - 1] || "")) ws--;
  while (we < data.length && VA_WORD_RE.test(data[we] || "")) we++;
  const wr = document.createRange();
  wr.setStart(tn, ws);
  wr.setEnd(tn, we);
  return vaQuoteFromRange(root, wr);
}

export function vaExpandToSentence(root, quote) {
  const index = vaBuildTextIndex(root);
  const full = index.fullText;
  let s = Math.max(0, Math.min(quote.start, full.length));
  let e = Math.max(s, Math.min(quote.end, full.length));
  while (s > 0 && !/[.!?\n]/.test(full[s - 1])) s--;
  while (e < full.length && !/[.!?\n]/.test(full[e])) e++;
  if (e < full.length && /[.!?]/.test(full[e])) e++;
  while (s < e && /\s/.test(full[s])) s++;
  while (e > s && /\s/.test(full[e - 1])) e--;
  const r = vaRangeFromOffsets(index, s, e);
  return r ? vaQuoteFromRange(root, r, index) : null;
}

export function vaUtf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
