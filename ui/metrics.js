// Copyright 2026 Frobbly Foundation
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * Lightweight, zero-dependency word, character, reading-time, and BPE-aware token estimators.
 */

const UNICODE_WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;

function isAsciiWordCode(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

function isJsWhitespaceCode(c) {
  return (
    c === 9 ||
    c === 10 ||
    c === 11 ||
    c === 12 ||
    c === 13 ||
    c === 32 ||
    c === 0x00a0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function isCjkTokenCode(c) {
  return (
    (c >= 0x3000 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7af) ||
    (c >= 0xff00 && c <= 0xffef)
  );
}

function isWordJoinerCodePoint(cp) {
  return cp === 39 || cp === 0x2019 || cp === 45 || cp === 95 || cp === 47 || cp === 46;
}

function isWordCharCodePoint(cp, ch) {
  if (cp < 128) return isAsciiWordCode(cp);
  return UNICODE_WORD_CHAR_RE.test(ch);
}

/**
 * Estimates LLM input token count for text without loading a heavy tokenizer binary.
 * Uses an iterative zero-regex scan matching TOKEN_SEGMENT_RE and trim() parity
 * while avoiding recursion/stack limits on multi-megabyte lines.
 */
export function estimateTokens(text) {
  const s = String(text || "");
  const len = s.length;
  if (len === 0) return 0;

  let total = 0;
  let hasNonWhitespace = false;
  let i = 0;

  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 13 || c === 0x200b) {
      i += 1;
      continue;
    }
    if (isCjkTokenCode(c)) {
      total += 1.5;
      if (c !== 0x3000) hasNonWhitespace = true;
      i += 1;
      continue;
    }
    if (isJsWhitespaceCode(c)) {
      i += 1;
      continue;
    }
    hasNonWhitespace = true;
    if (isAsciiWordCode(c)) {
      let segLen = 1;
      let camel = 0;
      let prevLower = c >= 97 && c <= 122;
      i += 1;
      while (i < len) {
        const nc = s.charCodeAt(i);
        if (nc === 13 || nc === 0x200b) {
          i += 1;
          continue;
        }
        if (!isAsciiWordCode(nc)) break;
        if (prevLower && nc >= 65 && nc <= 90) camel += 1;
        prevLower = nc >= 97 && nc <= 122;
        segLen += 1;
        i += 1;
      }
      total += (segLen <= 7 ? 1 : Math.ceil(segLen / 4.5)) + camel * 0.5;
      continue;
    }

    let segLen = 1;
    i += 1;
    while (i < len) {
      const nc = s.charCodeAt(i);
      if (nc === 13 || nc === 0x200b) {
        i += 1;
        continue;
      }
      if (isCjkTokenCode(nc) || isJsWhitespaceCode(nc) || isAsciiWordCode(nc)) break;
      segLen += 1;
      i += 1;
    }
    total += segLen === 1 ? 0.5 : Math.ceil(segLen / 2);
  }

  return hasNonWhitespace ? Math.max(1, Math.round(total)) : 0;
}

/**
 * Counts human-readable words across Latin, numeric, and Unicode text.
 * Uses an iterative state machine so multi-megabyte lines never hit regex recursion/stack limits.
 */
export function countWords(text) {
  const s = String(text || "");
  const len = s.length;
  let words = 0;
  // state: 0 = outside word, 1 = inside word, 2 = saw single joiner after word
  let state = 0;
  let i = 0;

  while (i < len) {
    const c = s.charCodeAt(i);
    if (c === 0x200b) {
      i += 1;
      continue;
    }
    if (c < 128) {
      if (isAsciiWordCode(c)) {
        if (state === 0) words += 1;
        state = 1;
      } else if (state === 1 && isWordJoinerCodePoint(c)) {
        state = 2;
      } else {
        state = 0;
      }
      i += 1;
      continue;
    }

    const cp = s.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const ch = step === 2 ? s.slice(i, i + 2) : s[i];
    if (isWordCharCodePoint(cp, ch)) {
      if (state === 0) words += 1;
      state = 1;
    } else if (state === 1 && isWordJoinerCodePoint(cp)) {
      state = 2;
    } else {
      state = 0;
    }
    i += step;
  }

  return words;
}

/**
 * Computes `{ words, chars, tokens, readMins }` from prose text and optional raw token source.
 */
export function computeTextMetrics(text, tokenSourceText = null) {
  const clean = String(text || "").replace(/\r/g, "").replace(/\u200B/g, "");
  const words = countWords(clean);
  const chars = clean.length;
  const tokens = estimateTokens(tokenSourceText !== null ? tokenSourceText : clean);
  const readMins = words === 0 ? 0 : Math.max(1, Math.round(words / 225));
  return { words, chars, tokens, readMins };
}

function stripInlineSyntaxForProse(md) {
  const s = String(md || "");
  if (!/[\u200B<\[`*~=$]/.test(s)) return s;
  return s
    .replace(/\u200B/g, "")
    .replace(/<span\b[^>]*>([\s\S]*?)<\/span>/gi, "$1")
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, "$2")
    .replace(/\[\[([^\]\n]+)\]\]/g, "$1")
    .replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2");
}

function extractBlockTextParts(b) {
  if (!b || typeof b !== "object") return { prose: "", token: "" };
  if (b.type === "divider") return { prose: "", token: "---" };
  if (b.type === "image") {
    const alt = String(b.alt || "").trim();
    return { prose: alt, token: `![${alt}](${String(b.src || "")})` };
  }
  if (b.type === "code") {
    const code = String(b.content || "");
    return {
      prose: code.trim() ? code : "",
      token: `\`\`\`${String(b.language || "")}\n${code}\n\`\`\``,
    };
  }
  if (b.type === "math") {
    const latex = String(b.content || "");
    return { prose: latex.trim() ? latex : "", token: `$$\n${latex}\n$$` };
  }
  if (b.type === "table") {
    const rows = Array.isArray(b.rows) ? b.rows : [];
    const rowTexts = [];
    const mdRows = [];
    for (const row of rows) {
      const cells = Array.isArray(row) ? row : [];
      rowTexts.push(cells.map((c) => stripInlineSyntaxForProse(c)).join(" "));
      mdRows.push(`| ${cells.map((c) => String(c || "")).join(" | ")} |`);
    }
    const joinedProse = rowTexts.join("\n").trim();
    return { prose: joinedProse, token: mdRows.length ? mdRows.join("\n") : "" };
  }
  const content = String(b.content || "");
  const cleanProse = stripInlineSyntaxForProse(content);
  const prose = cleanProse.trim() ? cleanProse : "";
  let token = "";
  if (b.type === "heading") {
    const hashes = "#".repeat(Math.min(6, Math.max(1, Number(b.level) || 1)));
    token = `${hashes} ${content}`;
  } else if (b.type === "bullet_list") {
    token = `- ${content}`;
  } else if (b.type === "numbered_list") {
    token = `1. ${content}`;
  } else if (b.type === "todo") {
    token = `- [${b.checked ? "x" : " "}] ${content}`;
  } else if (b.type === "quote") {
    token = `> ${content}`;
  } else if (content) {
    token = content;
  }
  return { prose, token };
}

/**
 * Computes metrics directly from in-memory editor blocks (zero Rust IPC overhead).
 */
export function extractBlocksMetrics(blocks = []) {
  const list = Array.isArray(blocks) ? blocks : [];
  const proseParts = [];
  const tokenParts = [];

  for (const b of list) {
    if (!b || typeof b !== "object") continue;
    const { prose, token } = extractBlockTextParts(b);
    if (prose) proseParts.push(prose);
    if (token) tokenParts.push(token);
  }

  const proseText = proseParts.join("\n");
  const tokenText = tokenParts.join("\n\n");
  return {
    ...computeTextMetrics(proseText, tokenText),
    blockCount: list.length,
  };
}

/**
 * Maintains per-block cached counts so single-block typing updates metrics in O(block_len).
 */
export class IncrementalBlockMetrics {
  constructor() {
    this.byId = new Map();
    this.totalWords = 0;
    this.totalProseChars = 0;
    this.nonEmptyProse = 0;
    this.totalTokens = 0;
    this.blockCount = 0;
  }

  measureOne(b) {
    const { prose, token } = extractBlockTextParts(b);
    let cleanProse = prose;
    if (cleanProse.includes("\r")) cleanProse = cleanProse.replace(/\r/g, "");
    if (cleanProse.includes("\u200B")) cleanProse = cleanProse.replace(/\u200B/g, "");
    const words = countWords(cleanProse);
    const proseChars = cleanProse.length;
    const tokens = estimateTokens(token);
    return {
      words,
      proseChars,
      hasProse: prose.length > 0 ? 1 : 0,
      tokens,
    };
  }

  reset(blocks = []) {
    this.byId.clear();
    this.totalWords = 0;
    this.totalProseChars = 0;
    this.nonEmptyProse = 0;
    this.totalTokens = 0;
    const list = Array.isArray(blocks) ? blocks : [];
    this.blockCount = list.length;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (!b || !b.id) continue;
      const m = this.measureOne(b);
      this.byId.set(b.id, m);
      this.totalWords += m.words;
      this.totalProseChars += m.proseChars;
      this.nonEmptyProse += m.hasProse;
      this.totalTokens += m.tokens;
    }
    return this.snapshot();
  }

  updateBlock(block, totalBlocks) {
    if (!block?.id || this.byId.size === 0 || totalBlocks !== this.blockCount) {
      return null;
    }
    const prev = this.byId.get(block.id);
    if (!prev) return null;
    const next = this.measureOne(block);
    this.totalWords += next.words - prev.words;
    this.totalProseChars += next.proseChars - prev.proseChars;
    this.nonEmptyProse += next.hasProse - prev.hasProse;
    this.totalTokens += next.tokens - prev.tokens;
    this.byId.set(block.id, next);
    return this.snapshot();
  }

  snapshot() {
    const words = Math.max(0, this.totalWords);
    const chars = Math.max(
      0,
      this.totalProseChars + Math.max(0, this.nonEmptyProse - 1)
    );
    const tokens = Math.max(0, this.totalTokens);
    const readMins = words === 0 ? 0 : Math.max(1, Math.round(words / 225));
    return { words, chars, tokens, readMins, blockCount: this.blockCount };
  }
}

/**
 * Computes metrics from raw Markdown text, keeping metadata comments out of human word/char counts.
 */
export function extractRawMarkdownMetrics(rawMd) {
  const rawStr = String(rawMd || "");
  const full = rawStr.includes("\r") ? rawStr.replace(/\r/g, "") : rawStr;
  let withoutMeta = full;
  if (withoutMeta.includes("<!--")) {
    withoutMeta = withoutMeta.replace(/<!--[\s\S]*?-->/g, "");
  }
  if (withoutMeta.includes("^")) {
    withoutMeta = withoutMeta.replace(/(?:^|\s)\^[a-zA-Z0-9_-]{2,32}(?=\s|$)/gm, "");
  }
  const prose = stripInlineSyntaxForProse(withoutMeta).trim();
  return computeTextMetrics(prose, full);
}

/**
 * Formats a token count compactly for status/skill pills (e.g. `~180 tok`, `~1.4k tok`).
 */
export function formatTokenCompact(tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (n >= 1000) {
    return `~${(n / 1000).toFixed(1)}k tok`;
  }
  return `~${n} tok`;
}
