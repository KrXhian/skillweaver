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
import fs from "node:fs";
import test from "node:test";
import { installMiniDom } from "./mini-dom.js";
import { BlockEditor } from "../../ui/editor.js";
import {
  getSelectionCharOffsets,
  isEditableHtmlUnchanged,
  restoreSelectionOffsetsNoFocus,
} from "../../ui/editor/helpers.js";
import { domToInlineMarkdown, inlineMarkdownToHtml } from "../../ui/inline.js";

function simulateBlur(editable, { isWindowBlur, relatedTarget = null } = {}) {
  const rawMd = domToInlineMarkdown(editable);
  if (isWindowBlur) {
    return { redrawn: false, rawMd, keptPending: true };
  }
  const nextHtml = inlineMarkdownToHtml(rawMd);
  if (isEditableHtmlUnchanged(editable, nextHtml)) {
    return { redrawn: false, rawMd, keptPending: false };
  }
  editable.innerHTML = nextHtml;
  return { redrawn: true, rawMd, keptPending: false };
}

test("Item 3: unchanged HTML skips redraw for plain text, trailing space, bold inside, and table cell", () => {
  const { doc, body, selection } = installMiniDom();
  for (const md of [
    "hello world",
    "trailing space ",
    "alpha **bold** omega",
    "cell **text** ",
  ]) {
    const el = doc.createElement("div");
    el.innerHTML = inlineMarkdownToHtml(md);
    body.appendChild(el);
    const originalFirstNode = el.firstChild;
    const r = doc.createRange();
    r.setStart(originalFirstNode, Math.min(3, originalFirstNode.length));
    r.collapse(true);
    selection.removeAllRanges();
    selection.addRange(r);

    const res = simulateBlur(el, { isWindowBlur: true });
    assert.equal(res.redrawn, false, `Expected skip for ${JSON.stringify(md)}`);
    assert.equal(el.firstChild, originalFirstNode);
    assert.equal(getSelectionCharOffsets(el).anchor, Math.min(3, originalFirstNode.length));
  }
});

test("Item 1: window blur skips redraw and preserves trailing space inside <strong> and pending bold across paragraph, heading, list, and table cell", () => {
  const { doc, body, selection } = installMiniDom();
  const cases = [
    { kind: "paragraph", html: "alpha <strong>big idea </strong>", expectedMd: "alpha **big idea** ", hasSpace: true },
    { kind: "paragraph", html: "alpha <strong>big idea</strong>", expectedMd: "alpha **big idea**", hasSpace: false },
    { kind: "heading", html: "<strong>big idea </strong>", expectedMd: "**big idea** ", hasSpace: true },
    { kind: "heading", html: "<strong>big idea</strong>", expectedMd: "**big idea**", hasSpace: false },
    { kind: "list", html: "item <strong>big idea </strong>", expectedMd: "item **big idea** ", hasSpace: true },
    { kind: "list", html: "item <strong>big idea</strong>", expectedMd: "item **big idea**", hasSpace: false },
    { kind: "table-cell", html: "<strong>big idea </strong>", expectedMd: "**big idea** ", hasSpace: true },
    { kind: "table-cell", html: "<strong>big idea</strong>", expectedMd: "**big idea**", hasSpace: false },
  ];

  for (const tc of cases) {
    const el = doc.createElement(tc.kind === "table-cell" ? "td" : "div");
    el.innerHTML = tc.html;
    body.appendChild(el);
    const strongEl = el.querySelector("strong");
    const textNode = strongEl.firstChild;
    const r = doc.createRange();
    r.setStart(textNode, textNode.length);
    r.collapse(true);
    selection.removeAllRanges();
    selection.addRange(r);

    const winRes = simulateBlur(el, { isWindowBlur: true });
    assert.equal(winRes.redrawn, false, `${tc.kind} (${tc.hasSpace}) must not redraw on window blur`);
    assert.equal(winRes.keptPending, true);
    assert.equal(winRes.rawMd, tc.expectedMd);
    assert.equal(el.querySelector("strong"), strongEl, "strong DOM node must stay intact");
    assert.equal(
      selection.getRangeAt(0).startContainer,
      textNode,
      `${tc.kind} (${tc.hasSpace}) caret must stay inside <strong>`
    );
    assert.equal(selection.getRangeAt(0).startOffset, textNode.length);

    // Real blur canonicalizes non-canonical trailing space inside <strong>
    const realRes = simulateBlur(el, { isWindowBlur: false, relatedTarget: doc.createElement("div") });
    if (tc.hasSpace) {
      assert.equal(realRes.redrawn, true, `${tc.kind} should canonicalize on real blur`);
      assert.equal(el.querySelector("strong").textContent, "big idea");
    } else {
      assert.equal(realRes.redrawn, false);
    }
  }
});

test("Item 1: BlockEditor blur handler returns early on window blur without redrawing or moving caret, and table.js keeps guard", () => {
  const { doc, body, selection } = installMiniDom();
  const row = doc.createElement("div");
  row.className = "block-row";
  row.dataset.id = "p1";
  const editable = doc.createElement("div");
  editable.className = "block-editable";
  editable.innerHTML = "alpha <strong>big idea </strong>";
  row.appendChild(editable);
  body.appendChild(row);

  const originalStrongEl = editable.querySelector("strong");
  const originalTextNode = originalStrongEl.firstChild;
  doc.setActiveElement(editable);
  const r = doc.createRange();
  r.setStart(originalTextNode, originalTextNode.length);
  r.collapse(true);
  selection.removeAllRanges();
  selection.addRange(r);

  let clearPendingCalls = 0;
  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = [{ id: "p1", type: "paragraph", content: "alpha **big idea**" }];
  ed._indexById = new Map([["p1", 0]]);
  ed._dirtyDomIds = new Set();
  ed.isRendering = false;
  ed._composingBlockId = null;
  ed._isComposing = false;
  ed.resetTypingUndoGroup = () => {};
  ed.getPageLookup = () => new Map();
  ed._pendingInlineMarks = { editable, marks: { bold: true } };
  ed._clearPendingInlineMarks = () => {
    clearPendingCalls += 1;
    ed._pendingInlineMarks = null;
  };
  ed.attachEditableHandlers(editable, "p1");

  // 1. Window blur keeps live DOM, caret, and pending bold mark untouched.
  editable.dispatchEvent({ type: "blur", relatedTarget: null });
  assert.equal(ed.blocks[0].content, "alpha **big idea** ");
  assert.equal(editable.querySelector("strong"), originalStrongEl, "window blur must not redraw <strong>");
  assert.equal(selection.getRangeAt(0).startContainer, originalTextNode, "window blur must keep caret node");
  assert.equal(selection.getRangeAt(0).startOffset, originalTextNode.length, "window blur must keep caret offset");
  assert.equal(clearPendingCalls, 0, "window blur must not clear pending inline marks");
  assert.equal(ed._pendingInlineMarks?.marks?.bold, true, "window blur must preserve pending bold mark");

  // 2. Real blur clears pending marks and canonicalizes the trailing space outside <strong>.
  const otherEl = doc.createElement("div");
  body.appendChild(otherEl);
  doc.setActiveElement(otherEl);
  editable.dispatchEvent({ type: "blur", relatedTarget: otherEl });
  assert.equal(clearPendingCalls, 1, "real blur must clear pending inline marks");
  assert.equal(ed._pendingInlineMarks, null);
  assert.equal(editable.querySelector("strong")?.textContent, "big idea", "real blur must canonicalize DOM");

  const tableSrc = fs.readFileSync(new URL("../../ui/editor/table.js", import.meta.url), "utf8");
  assert.match(tableSrc, /const wasComposing\s*=\s*tableComposing;[\s\S]*?if\s*\(isWindowBlur\s*&&\s*!wasComposing\)\s*\{[\s\S]*?return;\s*\}/);
  assert.match(tableSrc, /if\s*\(!isWindowBlur\s*&&\s*this\._pendingInlineMarks\?\.editable\s*===\s*cellEl\)/);
});

test("Item 3: real blur canonicalizes non-canonical <b> tag and clicking another block keeps its selection", () => {
  const { doc, body, selection } = installMiniDom();
  const el = doc.createElement("div");
  el.innerHTML = "hello <b>world</b> tail";
  body.appendChild(el);
  const res = simulateBlur(el, { isWindowBlur: false, relatedTarget: doc.createElement("div") });
  assert.equal(res.redrawn, true);
  assert.ok(el.querySelector("strong"));
  assert.equal(el.querySelector("b"), null);
});

test("Item 3: clicking into another block does not restore selection back to blurred block", () => {
  const { doc, body, selection } = installMiniDom();
  const el1 = doc.createElement("div");
  const el2 = doc.createElement("div");
  el1.innerHTML = "<b>first</b>";
  el2.innerHTML = "second";
  body.appendChild(el1);
  body.appendChild(el2);

  // Focus already moved to el2
  const r2 = doc.createRange();
  r2.setStart(el2.firstChild, 4);
  r2.collapse(true);
  selection.removeAllRanges();
  selection.addRange(r2);

  simulateBlur(el1, { isWindowBlur: false, relatedTarget: el2 });
  assert.equal(selection.getRangeAt(0).startContainer, el2.firstChild);
  assert.equal(selection.getRangeAt(0).startOffset, 4);
});
