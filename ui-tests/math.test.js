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
  applyLatexCompletion,
  extractLatexCommandPrefix,
  filterLatexCommands,
  findInlineMathEnd,
  findNextLatexPlaceholder,
  handleMathSmartBackspace,
  handleMathSmartPairInput,
} from "../ui/math.js";

test("LaTeX command prefix extraction and filtering prioritize prefix matches", () => {
  assert.deepEqual(extractLatexCommandPrefix("E = \\fr", 7), {
    start: 4,
    end: 7,
    prefix: "\\fr",
    query: "fr",
  });
  assert.equal(extractLatexCommandPrefix("a \\\\fr", 6), null);
  assert.deepEqual(extractLatexCommandPrefix("a \\\\\\fr", 7), {
    start: 4,
    end: 7,
    prefix: "\\fr",
    query: "fr",
  });

  const fracMatches = filterLatexCommands("\\fr", 5);
  assert.equal(fracMatches[0].cmd, "\\frac");

  const alphaMatches = filterLatexCommands("alp", 5);
  assert.equal(alphaMatches[0].cmd, "\\alpha");
});

test("LaTeX completion inserts snippet and positions caret inside first placeholder, Tab advances", () => {
  const fracCmd = filterLatexCommands("frac", 1)[0];
  const applied = applyLatexCompletion("y = \\fr", 7, fracCmd);
  assert.equal(applied.value, "y = \\frac{}{}");
  assert.equal(applied.caretPos, "y = \\frac{".length);

  // User types numerator `1`, then presses Tab to jump into denominator `{}`
  const withNum = "y = \\frac{1}{}";
  const nextCaret = findNextLatexPlaceholder(withNum, "y = \\frac{1".length);
  assert.equal(nextCaret, "y = \\frac{1}{".length);

  // Environment snippet positions caret on inner blank line
  const pmatCmd = filterLatexCommands("pmatrix", 1)[0];
  const envApplied = applyLatexCompletion("\\begin{pm", 9, pmatCmd);
  assert.equal(envApplied.value, "\\begin{pmatrix}\n\n\\end{pmatrix}");
  assert.equal(envApplied.caretPos, "\\begin{pmatrix}\n".length);
});

test("Smart math pair auto-close, wrapping, skip-over, and empty-pair backspace work", () => {
  // Auto-close `{` -> `{|}`
  const opened = handleMathSmartPairInput("x^", 2, 2, "{");
  assert.deepEqual(opened, { value: "x^{}", selStart: 3, selEnd: 3 });

  // Selection wrap: select `n+1`, type `(` -> `(n+1)`
  const wrapped = handleMathSmartPairInput("a + n+1", 4, 7, "(");
  assert.deepEqual(wrapped, { value: "a + (n+1)", selStart: 5, selEnd: 8 });

  // Skip over matching `}`
  const skipped = handleMathSmartPairInput("x^{2}", 4, 4, "}");
  assert.deepEqual(skipped, { value: "x^{2}", selStart: 5, selEnd: 5 });

  // Ignore escaped `\{`
  assert.equal(handleMathSmartPairInput("\\", 1, 1, "{"), null);

  // Smart backspace deletes empty pair `[]` together
  const backspaced = handleMathSmartBackspace("a[]b", 2, 2);
  assert.deepEqual(backspaced, { value: "ab", caretPos: 1 });

  // Non-empty pair `{x}` is NOT deleted by smart backspace
  assert.equal(handleMathSmartBackspace("{x}", 2, 2), null);
});

test("findInlineMathEnd enforces currency-safety boundaries", () => {
  assert.equal(findInlineMathEnd("$x^2$", 0), 4);
  assert.equal(findInlineMathEnd("$x\\$y$", 0), 5);
  assert.equal(findInlineMathEnd("$5 and $10", 0), -1);
  assert.equal(findInlineMathEnd("$100-$200", 0), -1);
  assert.equal(findInlineMathEnd("$ x$", 0), -1);
  assert.equal(findInlineMathEnd("$x $", 0), -1);
  assert.equal(findInlineMathEnd("$$x$$", 0), -1);
});
