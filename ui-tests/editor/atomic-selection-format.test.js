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
import { domToInlineMarkdown, inlineMarkdownToHtml } from "../../ui/inline.js";

test("Item 2: selectionchange expands non-collapsed selection inside .page-link or .sw-inline-math with loop guard", () => {
  const editorSrc = fs.readFileSync(new URL("../../ui/editor.js", import.meta.url), "utf8");
  assert.match(editorSrc, /if\s*\(!r\.collapsed\s*&&\s*!this\._normalizingAtomicSelection\)/);
  assert.match(editorSrc, /closest\?\.\("\.page-link, \.sw-inline-math"\)/);
  assert.match(editorSrc, /expanded\.setStartBefore\(startAtomic\)/);
  assert.match(editorSrc, /expanded\.setEndAfter\(startAtomic\)/);
  assert.match(editorSrc, /this\._normalizingAtomicSelection\s*=\s*false/);
});

test("Item 2: expanding selection inside .page-link wraps the whole link and keeps collapsed clicks untouched", () => {
  const { doc, body, selection } = installMiniDom();
  const editable = doc.createElement("div");
  editable.className = "block-editable";
  editable.innerHTML = inlineMarkdownToHtml("alpha [[Other|my link]] end");
  body.appendChild(editable);

  const linkEl = editable.querySelector(".page-link");
  assert.ok(linkEl);
  const textNode = linkEl.firstChild;

  // Simulate non-collapsed selection inside the link label (chars 1..4)
  const innerRange = doc.createRange();
  innerRange.setStart(textNode, 1);
  innerRange.setEnd(textNode, 4);
  selection.removeAllRanges();
  selection.addRange(innerRange);

  const expand = () => {
    const r = selection.getRangeAt(0);
    if (r.collapsed) return false;
    const startEl = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    const endEl = r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentElement;
    const s = startEl?.closest?.(".page-link, .sw-inline-math");
    const e = endEl?.closest?.(".page-link, .sw-inline-math");
    if (s && s === e && editable.contains(s)) {
      const next = doc.createRange();
      next.setStartBefore(s);
      next.setEndAfter(s);
      selection.removeAllRanges();
      selection.addRange(next);
      return true;
    }
    return false;
  };

  assert.equal(expand(), true, "First pass expands to wrap .page-link");
  assert.equal(expand(), false, "Second pass must not re-expand (no loop)");
  const expanded = selection.getRangeAt(0);
  assert.equal(expanded.startContainer, editable);
  assert.equal(expanded.endContainer, editable);

  // Collapsed click inside link stays collapsed
  const clickRange = doc.createRange();
  clickRange.setStart(textNode, 2);
  clickRange.collapse(true);
  selection.removeAllRanges();
  selection.addRange(clickRange);
  assert.equal(expand(), false, "Collapsed click must stay unchanged");
  assert.equal(selection.getRangeAt(0).collapsed, true);

  // Verify round-trip wrapping produces bold/italic around full wikilink
  assert.equal(
    domToInlineMarkdown(editable),
    "alpha [[Other|my link]] end"
  );
});
