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
  cancelMathCacheWarmup,
  cancelMathHydration,
  clearMathCache,
  extractLatexCommandPrefix,
  filterLatexCommands,
  findInlineMathEnd,
  findNextLatexPlaceholder,
  getCachedMathHtml,
  handleMathSmartBackspace,
  handleMathSmartPairInput,
  hydrateMathElements,
  renderMathToHtml,
  scheduleMathCacheWarmup,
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

function createMockMathContainer(expressions) {
  const nodes = expressions.map((latex) => {
    const classes = new Set();
    return {
      isConnected: true,
      dataset: { latex, display: "0", mathRendered: "0" },
      innerHTML: "",
      classList: {
        add(c) {
          classes.add(c);
        },
        contains(c) {
          return classes.has(c);
        },
      },
      querySelector() {
        return null;
      },
    };
  });
  return {
    nodes,
    querySelectorAll() {
      return nodes;
    },
  };
}

test("QA-14: hydrateMathElements isolates concurrent owners and cancellation per owner", async () => {
  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const rafQueue = new Map();
  let nextRafId = 1;
  globalThis.window = {
    katex: {
      renderToString(latex) {
        return `<span class="katex">${latex}</span>`;
      },
    },
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRafId++;
    rafQueue.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  function flushAllRafs() {
    while (rafQueue.size > 0) {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, fn] of entries) fn();
    }
  }

  try {
    // 1. Two concurrent owners hydrate together without cancelling one another.
    const c1 = createMockMathContainer(["x^2", "y^2"]);
    const c2 = createMockMathContainer(["z^3"]);
    await hydrateMathElements(c1, { owner: "editor-main" });
    await hydrateMathElements(c2, { owner: "ai-bubble-1" });
    flushAllRafs();

    assert.equal(c1.nodes[0].dataset.mathRendered, "1");
    assert.equal(c1.nodes[1].dataset.mathRendered, "1");
    assert.equal(c2.nodes[0].dataset.mathRendered, "1");
    assert.equal(c2.nodes[0].innerHTML, '<span class="katex">z^3</span>');
    assert.equal(c2.nodes[0].classList.contains("is-katex-ready"), true);

    // 2. Cancelling one owner leaves the concurrent owner's pending hydration intact.
    const c3 = createMockMathContainer(["a+b"]);
    const c4 = createMockMathContainer(["c+d"]);
    await hydrateMathElements(c3, { owner: "editor-main" });
    await hydrateMathElements(c4, { owner: "ai-bubble-2" });
    cancelMathHydration("editor-main");
    flushAllRafs();

    assert.equal(c3.nodes[0].dataset.mathRendered, "0");
    assert.equal(c3.nodes[0].innerHTML, "");
    assert.equal(c4.nodes[0].dataset.mathRendered, "1");
    assert.equal(c4.nodes[0].innerHTML, '<span class="katex">c+d</span>');
  } finally {
    cancelMathHydration();
    globalThis.window = prevWindow;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test("P1-1 regression: getCachedMathHtml and scheduleMathCacheWarmup populate cache without DOM writes", async () => {
  const prevWindow = globalThis.window;
  const prevIdle = globalThis.requestIdleCallback;
  const prevCancelIdle = globalThis.cancelIdleCallback;
  let calls = 0;
  const pendingIdle = [];

  globalThis.window = {
    katex: {
      renderToString(latex) {
        calls += 1;
        return `<span class="katex">${latex}</span>`;
      },
    },
  };
  globalThis.requestIdleCallback = (fn) => {
    const id = pendingIdle.length + 1;
    pendingIdle.push({ id, fn });
    return id;
  };
  globalThis.cancelIdleCallback = (id) => {
    const idx = pendingIdle.findIndex((p) => p.id === id);
    if (idx !== -1) pendingIdle.splice(idx, 1);
  };

  try {
    clearMathCache();
    assert.equal(getCachedMathHtml("x^2", true), null);
    assert.equal(calls, 0);

    assert.equal(renderMathToHtml("x^2", true), '<span class="katex">x^2</span>');
    assert.equal(getCachedMathHtml("x^2", true), '<span class="katex">x^2</span>');
    assert.equal(calls, 1);

    scheduleMathCacheWarmup([
      { latex: "x^2", displayMode: true },
      { latex: "y^2", displayMode: true },
      { latex: "z^2", displayMode: true },
    ]);
    assert.equal(pendingIdle.length, 1);
    while (pendingIdle.length > 0) {
      pendingIdle.shift().fn();
    }
    assert.equal(getCachedMathHtml("y^2", true), '<span class="katex">y^2</span>');
    assert.equal(getCachedMathHtml("z^2", true), '<span class="katex">z^2</span>');
    assert.equal(calls, 3);

    // Cancel clears pending slice cleanly
    scheduleMathCacheWarmup([{ latex: "w^2", displayMode: true }]);
    assert.equal(pendingIdle.length, 1);
    cancelMathCacheWarmup();
    assert.equal(pendingIdle.length, 0);
    assert.equal(getCachedMathHtml("w^2", true), null);
  } finally {
    clearMathCache();
    globalThis.window = prevWindow;
    globalThis.requestIdleCallback = prevIdle;
    globalThis.cancelIdleCallback = prevCancelIdle;
  }
});
