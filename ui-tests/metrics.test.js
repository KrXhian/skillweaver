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

import assert from "node:assert/strict";
import test from "node:test";
import {
  IncrementalBlockMetrics,
  computeTextMetrics,
  countWords,
  estimateTokens,
  extractBlocksMetrics,
  extractRawMarkdownMetrics,
} from "../ui/metrics.js";

const LEGACY_WORD_RE = /[\p{L}\p{N}]+(?:['’\-_\/\.][\p{L}\p{N}]+)*/gu;
const LEGACY_TOKEN_RE =
  /(?:[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef])|(?:[A-Za-z0-9]+)|(?:[^\sA-Za-z0-9\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]+)/g;
const LEGACY_CAMEL_RE = /[a-z][A-Z]/g;

function legacyCountWords(text) {
  const clean = String(text || "").replace(/\u200B/g, "");
  if (!clean.trim()) return 0;
  const matches = clean.match(LEGACY_WORD_RE);
  return matches ? matches.length : 0;
}

function legacyEstimateTokens(text) {
  const clean = String(text || "").replace(/\r/g, "").replace(/\u200B/g, "");
  if (clean.trim().length === 0) return 0;
  let total = 0;
  let match;
  LEGACY_TOKEN_RE.lastIndex = 0;
  while ((match = LEGACY_TOKEN_RE.exec(clean)) !== null) {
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
      const camel = seg.match(LEGACY_CAMEL_RE);
      if (camel) total += camel.length * 0.5;
    } else {
      total += seg.length === 1 ? 0.5 : Math.ceil(seg.length / 2);
    }
  }
  return Math.max(1, Math.round(total));
}

test("metrics iterative countWords and estimateTokens match legacy regex parity across focused & 25,000 seeded Unicode strings", () => {
  const samples = [
    "",
    "   \t\n\u200B  ",
    "\u3000",
    "\u3000\u00a0\ufeff\r\n\u200B",
    "A\u3000B",
    "A:😀!",
    "A,🙂 A,🙂",
    "a\r\nb\u200Bc",
    "Hello world!",
    "don't can’t foo-bar baz_qux path/to/file.md 3.14",
    "trailing- hyphen --double ...dots",
    "CamelCaseIdentifier htmlToMarkdown fooBarBaz",
    "日本語のテストと한국어😀 emoji!",
    "a\u200Bb c\r\nd e--f",
    "café naïve résumé Ωmega 12345",
    "*** --- === !!!",
  ];
  for (const s of samples) {
    assert.equal(countWords(s), legacyCountWords(s), `countWords mismatch for ${JSON.stringify(s)}`);
    assert.equal(estimateTokens(s), legacyEstimateTokens(s), `estimateTokens mismatch for ${JSON.stringify(s)}`);
  }
  assert.equal(estimateTokens("\u3000"), 0);
  assert.equal(estimateTokens("A:😀!"), 3);
  assert.equal(estimateTokens("A,🙂 A,🙂"), 6);

  // Deterministic PRNG over mixed punctuation, whitespace, combining marks, emoji, CJK, Hangul, Latin, Greek, Cyrillic
  const alphabet = [
    "a", "Z", "0", "9", " ", "\t", "\n", "\r", "\u00a0", "\u3000", "\u2000", "\u200a",
    "\u200B", "\ufeff", ":", ",", ".", "!", "?", "'", "’", "-", "_", "/", "*", "`",
    "é", "Ω", "ж", "日", "本", "한", "글", "Ａ", "\u0301", "😀", "🙂", "🚀",
  ];
  let seed = 0x1a2b3c4d;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  let wordMismatches = 0;
  let tokenMismatches = 0;
  for (let i = 0; i < 25000; i++) {
    const len = rand() % 24;
    let s = "";
    for (let j = 0; j < len; j++) {
      s += alphabet[rand() % alphabet.length];
    }
    if (countWords(s) !== legacyCountWords(s)) wordMismatches += 1;
    if (estimateTokens(s) !== legacyEstimateTokens(s)) tokenMismatches += 1;
  }
  assert.equal(wordMismatches, 0, `expected 0 countWords mismatches in 25,000 strings, got ${wordMismatches}`);
  assert.equal(tokenMismatches, 0, `expected 0 estimateTokens mismatches in 25,000 strings, got ${tokenMismatches}`);
});

test("P1 metrics handles 9 MiB and 16 MiB unbroken runs + TAILmarker without stack overflow", () => {
  const base9M = "N".repeat(9437184);
  const withMarker = base9M + "TAILmarker";
  const inc = new IncrementalBlockMetrics();
  const s0 = inc.reset([{ id: "g1", type: "paragraph", content: base9M }]);
  assert.equal(s0.words, 1);
  assert.equal(s0.chars, 9437184);
  assert.ok(s0.tokens > 1000000);

  const s1 = inc.updateBlock({ id: "g1", type: "paragraph", content: withMarker }, 1);
  assert.equal(s1.words, 1);
  assert.equal(s1.chars, 9437194);

  const s2 = inc.updateBlock({ id: "g1", type: "paragraph", content: base9M }, 1);
  assert.equal(s2.words, 1);
  assert.equal(s2.chars, 9437184);

  const full = extractBlocksMetrics([{ id: "g1", type: "paragraph", content: withMarker }]);
  assert.equal(full.words, 1);
  assert.equal(full.chars, 9437194);

  const raw = extractRawMarkdownMetrics(withMarker);
  assert.equal(raw.words, 1);
  assert.equal(raw.chars, 9437194);

  const big16M = "M".repeat(16 * 1024 * 1024) + "END";
  assert.equal(countWords(big16M), 1);
  assert.ok(estimateTokens(big16M) > 3000000);

  const plain = computeTextMetrics("alpha beta\ngamma");
  assert.equal(plain.words, 3);
});

test("P2 regression: extractRawMarkdownMetrics matches full and partial selection metrics consistently", () => {
  const cases = [
    {
      name: "empty",
      doc: "",
      partials: [],
    },
    {
      name: "trailing whitespace and blank lines",
      doc: "hello\n\n",
      partials: ["hello", "hello\n", "\n\n"],
    },
    {
      name: "only whitespace",
      doc: "   \n\t\n",
      partials: ["   ", "\n\t"],
    },
    {
      name: "markdown syntax and metadata",
      doc: "**bold** *it* [[Other|label]] [link](https://example.com) `code` ~~del~~ ==hl== <!-- comment --> ^blk1\n",
      partials: ["**bold", "[[Other|", "<!-- comment", "^blk1", "**bold**", "https://example.com"],
    },
    {
      name: "CRLF endings",
      doc: "alpha\r\nbeta\r\n",
      partials: ["alpha\r\n", "beta\r\n", "alpha\r\nbeta"],
    },
    {
      name: "LF endings",
      doc: "alpha\nbeta\n",
      partials: ["alpha\n", "beta\n", "alpha\nbeta"],
    },
    {
      name: "unicode emoji CJK",
      doc: "日本語 **テスト** 🚀\n\n",
      partials: ["日本語", "**テスト", "🚀\n\n"],
    },
  ];

  for (const { name, doc, partials } of cases) {
    const total = extractRawMarkdownMetrics(doc);
    const fullSel = extractRawMarkdownMetrics(doc);
    const rawDirect = computeTextMetrics(doc);
    assert.deepEqual(total, rawDirect, `${name}: total must match computeTextMetrics(doc)`);
    assert.deepEqual(fullSel, total, `${name}: full selection must match total`);
    for (const part of partials) {
      const sel = extractRawMarkdownMetrics(part);
      assert.ok(sel.chars <= total.chars, `${name}: partial ${JSON.stringify(part)} chars ${sel.chars} > total ${total.chars}`);
      assert.ok(sel.words <= total.words, `${name}: partial ${JSON.stringify(part)} words ${sel.words} > total ${total.words}`);
    }
  }
});
