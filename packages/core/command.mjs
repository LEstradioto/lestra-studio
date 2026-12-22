export function tokenizeCommand(cmdStr, label = "command") {
  const input = String(cmdStr || "").trim();
  if (!input) return [];
  const tokens = [];
  let cur = "";
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        cur += input[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      cur += input[i + 1];
      i += 1;
      hasToken = true;
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) throw new Error(`Invalid ${label}: unclosed quote`);
  if (hasToken) tokens.push(cur);
  return tokens;
}
