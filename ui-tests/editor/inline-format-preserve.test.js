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
import { installMiniDom } from "./mini-dom.js";
import { BlockEditor } from "../../ui/editor.js";
import { editorFormatBarMethods } from "../../ui/editor/format-bar.js";
import { editorTableMethods } from "../../ui/editor/table.js";
import { domToInlineMarkdown, inlineMarkdownToHtml } from "../../ui/inline.js";

function setupHarness(blocks, html, { tableCell = null } = {}) {
  const { doc, body, selection } = installMiniDom();
  const row = doc.createElement("div");
  row.className = "block-row";
  row.dataset.id = blocks[0].id;

  const editable = doc.createElement(tableCell ? "td" : "div");
  editable.className = tableCell ? "table-cell-editable" : "block-editable";
  if (tableCell) {
    editable.dataset.row = String(tableCell.row);
    editable.dataset.col = String(tableCell.col);
  }
  editable.innerHTML = html;
  row.appendChild(editable);
  body.appendChild(row);

  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = structuredClone(blocks);
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed.containerEl = body;
  ed.undoStack = [];
  ed.redoStack = [];
  ed._undoBytes = 0;
  ed._redoBytes = 0;
  ed._docRevision = 0;
  ed._typingGroupSeq = 0;
  ed._pendingInlineMarks = null;
  ed._applyingPendingMarks = false;
  ed.selectedBlockIds = new Set();
  ed.collapsedIds = new Set();
  ed._dirtyDomIds = new Set();
  ed._dirtyGiantIds = new Set();
  ed.formatBarEl = { hidden: true };
  ed.selectionToolbarEl = { hidden: true };
  ed.linkAutocomplete = { active: false, inspectCaret: () => {} };
  ed.getPageLookup = () => new Map([["other", "Other.md"]]);
  ed._trimHistoryBudget = () => {};
  ed._syncGiantBlockClass = () => {};
  ed._renderEditableHtml = (el, md) => {
    el.innerHTML = inlineMarkdownToHtml(md, ed.getPageLookup());
  };
  ed.updateSelectionToolbar = () => {};
  ed.scheduleFormatBarSync = () => {};
  ed.syncFormatBarState = () => {};
  ed.onDirty = () => {};
  ed.onCollapseChange = () => {};
  ed.render = () => {};
  ed.captureSelState = () => ({ blockId: blocks[0].id, offset: 0, selectedIds: null });
  ed.restoreSelState = () => {};
  ed.syncAllEditableFromDom = () => {};
  ed.closeTableMenu = () => {};
  ed.closeCalloutMenu = () => {};
  ed._cancelPendingCaretReveal = () => {};
  ed._getMountedRow = () => null;
  ed.syncEditableElToBlock = (el, idx) => {
    const b = ed.blocks[idx];
    if (b.type === "table") {
      b.rows[Number(el.dataset.row)][Number(el.dataset.col)] = domToInlineMarkdown(el);
    } else {
      b.content = domToInlineMarkdown(el);
    }
  };
  Object.assign(ed, editorFormatBarMethods, editorTableMethods);

  return { ed, doc, editable, selection };
}

function selectText(doc, selection, startNode, startOff, endNode, endOff) {
  const r = doc.createRange();
  r.setStart(startNode, startOff);
  r.setEnd(endNode, endOff);
  selection.removeAllRanges();
  selection.addRange(r);
}

test("Item 1: Ctrl+B over wikilink [[Other]] preserves link and one Undo restores", () => {
  const md = "See [[Other]] now";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  const link = editable.querySelector(".page-link");
  assert.ok(link);
  // Select partially inside the link text plus trailing word
  selectText(doc, selection, link.firstChild, 1, editable.lastChild, 4);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "See **[[Other]] now**");
  assert.ok(editable.querySelector("strong .page-link"));
  assert.equal(ed.undoStack.length, 1);
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: Ctrl+B over labeled link [[Other|Read More]] preserves target and label", () => {
  const md = "Visit [[Other|Read More]] today";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  const link = editable.querySelector(".page-link");
  selectText(doc, selection, link.firstChild, 0, link.firstChild, 4);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "Visit **[[Other|Read More]]** today");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: Ctrl+B over inline math preserves math node and Undo restores", () => {
  const md = "Value $x^2 + 1$ end";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  const math = editable.querySelector(".sw-inline-math");
  assert.ok(math);
  selectText(doc, selection, editable.firstChild, 0, editable.lastChild, 4);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "**Value $x^2 + 1$ end**");
  assert.ok(editable.querySelector("strong .sw-inline-math"));
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: Ctrl+B preserves inline color, italic, and highlight", () => {
  const md = 'Keep <span data-color="blue">hi</span> *em* ==glow== end';
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  selectText(doc, selection, editable.firstChild, 0, editable.lastChild, 4);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, '**Keep <span data-color="blue">hi</span> *em* ==glow== end**');
  assert.ok(editable.querySelector("strong .sw-inline-color"));
  assert.ok(editable.querySelector("strong em"));
  assert.ok(editable.querySelector("strong mark"));
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: Ctrl+E (inline code) over formatted text preserves Markdown source literally", () => {
  const md = "Try **bold** and [[Other]]";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  selectText(doc, selection, editable.firstChild, 4, editable.lastChild, 0);
  ed.toggleInlineTag("CODE");
  assert.equal(ed.blocks[0].content, "Try `**bold** and [[Other]]`");
  assert.equal(editable.querySelector("code").textContent, "**bold** and [[Other]]");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: selecting one word inside bold phrase unbolds only that word and keeps link", () => {
  const md = "**alpha beta [[Other]]**";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  const strong = editable.querySelector("strong");
  const firstText = strong.firstChild;
  // Select "beta" inside "alpha beta "
  selectText(doc, selection, firstText, 6, firstText, 10);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "**alpha** beta **[[Other]]**");
  assert.ok(editable.querySelector("strong .page-link"));
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: partial bold selection bolds all with zero nested strong tags", () => {
  const md = "one **two** three";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  selectText(doc, selection, editable.firstChild, 0, editable.lastChild, 6);
  ed.toggleInlineTag("STRONG");
  assert.equal(editable.querySelectorAll("strong strong").length, 0);
  assert.equal(ed.blocks[0].content, "**one two three**");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, md);
});

test("Item 1: table cell formatting preserves link and one Undo restores cell", () => {
  const md = "Go [[Other]]";
  const block = { id: "t1", type: "table", alignments: ["", ""], col_widths: [], rows: [[md, "B"]] };
  const { ed, doc, editable, selection } = setupHarness(
    [block],
    inlineMarkdownToHtml(md),
    { tableCell: { row: 0, col: 0 } }
  );
  const link = editable.querySelector(".page-link");
  selectText(doc, selection, editable.firstChild, 0, link.firstChild, link.firstChild.length);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].rows[0][0], "**Go [[Other]]**");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].rows[0][0], md);
});

test("F1a/F1b: partial selection inside [[Other|my link]] works for Ctrl+B and Ctrl+I and restores focus", () => {
  for (const [tag, wrap] of [["STRONG", "**"], ["EM", "*"]]) {
    const md = "alpha [[Other|my link]] end";
    const { ed, doc, editable, selection } = setupHarness(
      [{ id: "b1", type: "paragraph", content: md }],
      inlineMarkdownToHtml(md)
    );
    const link = editable.querySelector(".page-link");
    assert.ok(link);
    // Simulate focus being on body when selecting inside contenteditable="false" link label offsets 1..4
    doc.setActiveElement(doc.body);
    selectText(doc, selection, link.firstChild, 1, link.firstChild, 4);
    ed.toggleInlineTag(tag);
    assert.equal(ed.blocks[0].content, `alpha ${wrap}[[Other|my link]]${wrap} end`);
    assert.equal(doc.activeElement, editable);
    assert.equal(ed.undo(), true);
    assert.equal(ed.blocks[0].content, md);
  }
});

test("F1c (B2): unbolding and re-bolding second merges adjacent bold runs cleanly", () => {
  const md = "**alpha second *third* [[Other]] four**";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  // Step 1: double-click "second " inside bold and unbold
  const strong = editable.querySelector("strong");
  selectText(doc, selection, strong.firstChild, 6, strong.firstChild, 13);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "**alpha** second ***third* [[Other]] four**");

  // Step 2: simulate reopen from saved markdown
  editable.innerHTML = inlineMarkdownToHtml(ed.blocks[0].content);
  const middleText = editable.childNodes[1];
  assert.equal(middleText.nodeValue, " second ");
  selectText(doc, selection, middleText, 1, middleText, middleText.nodeValue.length);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, md);
  assert.equal(editable.querySelectorAll("strong").length, 1);
  assert.ok(editable.querySelector("strong em"));
  assert.ok(editable.querySelector("strong .page-link"));
});

test("F1d (gap): double-click trailing space stays outside bold so Right Arrow + typing Z lands plain", () => {
  const md = "alpha second third";
  const { ed, doc, editable, selection } = setupHarness(
    [{ id: "b1", type: "paragraph", content: md }],
    inlineMarkdownToHtml(md)
  );
  // Double-click "second " (offsets 6..13)
  selectText(doc, selection, editable.firstChild, 6, editable.firstChild, 13);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "alpha **second** third");
  const strong = editable.querySelector("strong");
  assert.equal(strong.textContent, "second");

  // Verify toggling bold OFF again with trailing space included still unbolds cleanly
  const rangeAfter = selection.getRangeAt(0);
  assert.equal(rangeAfter.endContainer.nodeType, 3);
  assert.equal(rangeAfter.endContainer.nodeValue, " ");
  assert.equal(rangeAfter.endContainer.closest?.("strong") ?? rangeAfter.endContainer.parentElement.tagName, "DIV");

  // Simulate Right Arrow collapsing to end of selection (after trailing space, outside <strong>) and typing Z
  const endPos = doc.createRange();
  endPos.setStart(rangeAfter.endContainer, rangeAfter.endOffset);
  endPos.collapse(true);
  endPos.insertNode(doc.createTextNode("Z"));
  ed.syncEditableElToBlock(editable, 0);
  assert.equal(ed.blocks[0].content, "alpha **second** Zthird");

  // Verify unbolding when selection covers "second " (trailing space outside <strong>)
  editable.innerHTML = inlineMarkdownToHtml("alpha **second** third");
  const s2 = editable.querySelector("strong");
  const trail = s2.nextSibling;
  selectText(doc, selection, s2.firstChild, 0, trail, 1);
  ed.toggleInlineTag("STRONG");
  assert.equal(ed.blocks[0].content, "alpha second third");
});
