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
  extractEditFences,
  parseEditOps,
  renderAssistantMarkdown,
  renderInlineFormattedText,
  stripEditFences,
} from "../ui/ai/edits.js";
import { GIANT_CHUNK_CHARS, domToInlineMarkdown, inlineMarkdownToHtml } from "../ui/inline.js";

// Minimal DOM Node globals for testing domToInlineMarkdown in pure Node ESM
globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };

function makeEl(tagName, { classList = [], dataset = {}, children = [] } = {}) {
  const clsSet = new Set(classList);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    classList: { contains: (c) => clsSet.has(c) },
    dataset,
    childNodes: children,
    getAttribute: () => null,
    get textContent() {
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join("");
    },
  };
  return el;
}

function makeText(value) {
  return { nodeType: 3, nodeValue: value };
}

test("~~strikethrough~~ parses to <del> and round-trips losslessly with nested bold/italic", () => {
  const html = inlineMarkdownToHtml("Keep ~~removed **bold** and *em*~~ text.");
  assert.equal(
    html,
    "Keep <del>removed <strong>bold</strong> and <em>em</em></del> text."
  );

  const domRoot = makeEl("div", {
    children: [
      makeText("Keep "),
      makeEl("del", {
        children: [
          makeText("removed "),
          makeEl("strong", { children: [makeText("bold")] }),
          makeText(" and "),
          makeEl("em", { children: [makeText("em")] }),
        ],
      }),
      makeText(" text."),
    ],
  });
  assert.equal(domToInlineMarkdown(domRoot), "Keep ~~removed **bold** and *em*~~ text.");
});

test("currency-safe inline $...$ parses math and leaves prices and code untouched", () => {
  const mathHtml = inlineMarkdownToHtml("Energy $x^2 + y^2 = z^2$ and $\\alpha_i$ here.");
  assert.ok(mathHtml.includes('class="sw-inline-math"'));
  assert.ok(mathHtml.includes('data-latex="x^2 + y^2 = z^2"'));
  assert.ok(mathHtml.includes('data-latex="\\alpha_i"'));

  const domMath = makeEl("div", {
    children: [
      makeText("Energy "),
      makeEl("span", {
        classList: ["sw-inline-math"],
        dataset: { latex: "x^2 + y^2 = z^2" },
        children: [makeText("x^2 + y^2 = z^2")],
      }),
      makeText(" and "),
      makeEl("span", {
        classList: ["sw-inline-math"],
        dataset: { latex: "\\alpha_i" },
        children: [makeText("\\alpha_i")],
      }),
      makeText(" here."),
    ],
  });
  assert.equal(domToInlineMarkdown(domMath), "Energy $x^2 + y^2 = z^2$ and $\\alpha_i$ here.");

  // Currency and edge cases MUST NOT trigger math mode
  for (const literal of [
    "$5 and $10",
    "$100-$200",
    "$19.99 / $29.99",
    "Price is $ 5 and $ 10",
    "Inline code `$x$` stays code",
  ]) {
    const out = inlineMarkdownToHtml(literal);
    assert.ok(!out.includes("sw-inline-math"), `Unexpected math parse for: ${literal}`);
  }

  // Escaped \$50 renders literal $ and round-trips back to \$50
  const escHtml = inlineMarkdownToHtml("Escaped \\$50 and \\$x$ stay literal.");
  assert.ok(!escHtml.includes("sw-inline-math"));
  assert.ok(escHtml.includes('class="sw-escaped-dollar"'));

  const domEsc = makeEl("div", {
    children: [
      makeText("Escaped "),
      makeEl("span", { classList: ["sw-escaped-dollar"], children: [makeText("$")] }),
      makeText("50"),
    ],
  });
  assert.equal(domToInlineMarkdown(domEsc), "Escaped \\$50");
});

test("AI markdown renders display and inline math outside code blocks/spans with Copy LaTeX", () => {
  const md = [
    "Formula:",
    "",
    "$$",
    "PR(u) = \\frac{1-d}{N} + d \\sum_{v} PR(v)",
    "$$",
    "",
    "Inline $\\alpha_1$ and \\(x_i^2\\), plus $5 and $10 currency.",
    "",
    "```tex",
    "$$not_rendered$$",
    "```",
    "",
    "Literal `$not_math$` in code.",
  ].join("\n");

  const html = renderAssistantMarkdown(md);
  assert.ok(html.includes('class="sw-ai-math-block"'));
  assert.ok(html.includes('data-copy-latex="PR(u) = \\frac{1-d}{N} + d \\sum_{v} PR(v)"'));
  assert.ok(html.includes('data-latex="\\alpha_1"'));
  assert.ok(html.includes('data-latex="x_i^2"'));
  assert.ok(html.includes("$5 and $10 currency."));
  assert.ok(html.includes("<code>$$not_rendered$$</code>"));
  assert.ok(html.includes('<code class="inline-code">$not_math$</code>'));

  const bracketHtml = renderAssistantMarkdown("\\[a^2 + b^2 = c^2\\]");
  assert.ok(bracketHtml.includes('class="sw-ai-math-block"'));
  assert.ok(bracketHtml.includes('data-copy-latex="a^2 + b^2 = c^2"'));

  const inlineUnderscoreMath = renderInlineFormattedText("Compute $a_1 * b_2$ cleanly.");
  assert.ok(!inlineUnderscoreMath.includes("<em>"));
  assert.ok(inlineUnderscoreMath.includes('data-latex="a_1 * b_2"'));
});

test("AI citation pills shorten path aliases, preserve human aliases, and flag ungrounded targets", () => {
  const pathAlias = renderAssistantMarkdown(
    "See [[04 - Architecture & Integrations/Architecture & Performance#Measured Benchmarks|04 - Architecture & Integrations/Architecture & Performance.md]]."
  );
  assert.ok(pathAlias.includes('<span class="ai-inline-link-label">Architecture &amp; Performance</span>'));
  assert.ok(
    pathAlias.includes(
      'data-target="04 - Architecture &amp; Integrations/Architecture &amp; Performance#Measured Benchmarks"'
    )
  );

  const humanAlias = renderAssistantMarkdown(
    "See [[04 - Architecture & Integrations/Architecture & Performance|Perf Benchmarks]]."
  );
  assert.ok(humanAlias.includes('<span class="ai-inline-link-label">Perf Benchmarks</span>'));

  const ungrounded = renderAssistantMarkdown("Typo [[1.5 - done|1.5 - done]].", new Set(["1.5 - done"]));
  assert.ok(ungrounded.includes("ai-ref-link ai-inline-link-btn is-ungrounded"));
  assert.ok(ungrounded.includes('title="Not in tool results (1.5 - done)"'));
});

test("parseEditOps, extractEditFences, and stripEditFences normalize action/content aliases without touching normal JSON", () => {
  const ops = parseEditOps('[{"action":"update","block_id":"b-3","content":"Polished text"}]');
  assert.ok(ops);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, "replace");
  assert.equal(ops[0].block_id, "b-3");
  assert.equal(ops[0].block.content, "Polished text");
  assert.equal(ops[0]._preserveTargetType, true);

  const jsonFenceReply = [
    "Here is the polished edit:",
    "",
    "```json",
    '[{"action":"update","block_id":"b-3","content":"Polished text"}]',
    "```",
    "",
    "Example config (must stay code):",
    "",
    "```json",
    '{"name":"skillweaver","version":"1.6.0"}',
    "```",
  ].join("\n");

  const jsonFences = extractEditFences(jsonFenceReply);
  assert.equal(jsonFences.length, 1);
  assert.ok(jsonFences[0].rawJson.includes('"block_id":"b-3"'));
  const strippedJson = stripEditFences(jsonFenceReply);
  assert.ok(!strippedJson.includes('"action":"update"'));
  assert.ok(strippedJson.includes('"name":"skillweaver"'));

  const bareArrayReply = [
    "Apply this change:",
    "",
    "[",
    '  { "action": "update", "block_id": "b-3", "content": "Cleaner copy" }',
    "]",
  ].join("\n");
  const bareFences = extractEditFences(bareArrayReply);
  assert.equal(bareFences.length, 1);
  assert.equal(stripEditFences(bareArrayReply), "Apply this change:");
});

test("inlineMarkdownToHtml preserves formatting and escaping and fast-paths 1M plain text", () => {
  const lookup = { has: (t) => t === "Existing" };
  assert.equal(inlineMarkdownToHtml("**bold** *italic* ~~strike~~", lookup), "<strong>bold</strong> <em>italic</em> <del>strike</del>");
  assert.equal(inlineMarkdownToHtml("`code` ==hi==", lookup), '<code class="inline-code" spellcheck="false">code</code> <mark class="inline-highlight">hi</mark>');
  assert.equal(inlineMarkdownToHtml("[[Existing]]", lookup), '<span class="page-link" contenteditable="false" spellcheck="false" data-target="Existing">Existing</span>');
  assert.equal(inlineMarkdownToHtml('<span data-color="red">x</span>', lookup), '<span class="sw-inline-color sw-color-red" data-color="red">x</span>');
  assert.equal(inlineMarkdownToHtml('<>&"', lookup), "&lt;&gt;&amp;&quot;");

  const plainMillion = "C".repeat(1000000);
  const t0 = performance.now();
  const out = inlineMarkdownToHtml(plainMillion, lookup);
  const dt = performance.now() - t0;
  assert.equal(out.length, 1000000);
  assert.ok(dt < 50, `expected <50ms for 1M plain chars, got ${dt.toFixed(1)}ms`);
});

test("inlineMarkdownToHtml chunkGiantRuns splits long runs, keeps surrogates and <br> safe, and round-trips", () => {
  const plainGiant = "X".repeat(GIANT_CHUNK_CHARS * 2 + 500);
  const plainHtml = inlineMarkdownToHtml(plainGiant, null, { chunkGiantRuns: true });
  const plainChunks = plainHtml.match(/<span class="sw-giant-chunk">/g) || [];
  assert.equal(plainChunks.length, 3);
  assert.equal(plainHtml.replace(/<\/?span[^>]*>/g, ""), plainGiant);

  // Surrogate pair right across the GIANT_CHUNK_CHARS boundary must not split.
  const withEmoji = "A".repeat(GIANT_CHUNK_CHARS - 1) + "😀" + "B".repeat(200);
  const emojiHtml = inlineMarkdownToHtml(withEmoji, null, { chunkGiantRuns: true });
  const m = emojiHtml.match(/<span class="sw-giant-chunk">([^<]+)<\/span><span class="sw-giant-chunk">([^<]+)<\/span>/);
  assert.ok(m, "expected two chunk spans for emoji boundary text");
  assert.ok(m[1].endsWith("😀"), "emoji must stay intact inside first chunk");
  assert.equal(m[2], "B".repeat(200));

  // Newlines stay outside .sw-giant-chunk, and formatted bold/code giant runs chunk cleanly.
  const mixed = "Y".repeat(GIANT_CHUNK_CHARS + 100) + "\n**" + "Z".repeat(GIANT_CHUNK_CHARS + 50) + "** `" + "C".repeat(GIANT_CHUNK_CHARS + 20) + "`";
  const mixedHtml = inlineMarkdownToHtml(mixed, null, { chunkGiantRuns: true });
  assert.ok(mixedHtml.includes("</span><br><strong><span class=\"sw-giant-chunk\">"));
  assert.ok(mixedHtml.includes('<code class="inline-code" spellcheck="false"><span class="sw-giant-chunk">'));

  // domToInlineMarkdown transparently unwraps .sw-giant-chunk spans without adding newlines or chars.
  const domChunked = makeEl("div", {
    children: [
      makeEl("span", { classList: ["sw-giant-chunk"], children: [makeText("hello ")] }),
      makeEl("span", { classList: ["sw-giant-chunk"], children: [makeText("world")] }),
      makeEl("br"),
      makeEl("strong", {
        children: [
          makeEl("span", { classList: ["sw-giant-chunk"], children: [makeText("bold ")] }),
          makeEl("span", { classList: ["sw-giant-chunk"], children: [makeText("end")] }),
        ],
      }),
    ],
  });
  assert.equal(domToInlineMarkdown(domChunked), "hello world\n**bold end**");
});
