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

const TOKEN_SEGMENT_RE =
  /(?:[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef])|(?:[A-Za-z0-9]+)|(?:[^\sA-Za-z0-9\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]+)/g;
const WORD_RE = /[\p{L}\p{N}]+(?:['’\-_\/\.][\p{L}\p{N}]+)*/gu;
const CAMEL_TRANSITION_RE = /[a-z][A-Z]/g;

/**
 * Estimates LLM input token count for text without loading a heavy tokenizer binary.
 */
export function estimateTokens(text) {
  const clean = String(text || "").replace(/\r/g, "").replace(/\u200B/g, "");
  if (clean.trim().length === 0) return 0;

  let total = 0;
  let match;
  TOKEN_SEGMENT_RE.lastIndex = 0;

  while ((match = TOKEN_SEGMENT_RE.exec(clean)) !== null) {
    const seg = match[0];
    const code = seg.charCodeAt(0);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      total += 1.5;
    } else if (/^[A-Za-z0-9]/.test(seg)) {
      total += seg.length <= 7 ? 1 : Math.ceil(seg.length / 4.5);
      const camelMatches = seg.match(CAMEL_TRANSITION_RE);
      if (camelMatches) {
        total += camelMatches.length * 0.5;
      }
    } else {
      total += seg.length === 1 ? 0.5 : Math.ceil(seg.length / 2);
    }
  }

  return Math.max(1, Math.round(total));
}

/**
 * Counts human-readable words across Latin, numeric, and Unicode text.
 */
export function countWords(text) {
  const clean = String(text || "").replace(/\u200B/g, "");
  if (!clean.trim()) return 0;
  const matches = clean.match(WORD_RE);
  return matches ? matches.length : 0;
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
  return String(md || "")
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
    const cleanProse = prose.replace(/\r/g, "").replace(/\u200B/g, "");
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
  const full = String(rawMd || "").replace(/\r/g, "");
  const withoutMeta = full
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(?:^|\s)\^[a-zA-Z0-9_-]{2,32}(?=\s|$)/gm, "");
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
