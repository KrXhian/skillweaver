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
import { getCaretOffsetInText } from "../../ui/editor/helpers.js";
import { domToInlineMarkdown, inlineMarkdownToHtml } from "../../ui/inline.js";

function makeToolbarBtn() {
  const classes = new Set();
  const attrs = new Map();
  return {
    classList: {
      toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => attrs.set(k, String(v)),
    dataset: {},
    disabled: false,
  };
}

function setupHarness(block, html, { tableCell = null } = {}) {
  const { doc, body, selection } = installMiniDom();
  const row = doc.createElement("div");
  row.className = "block-row";
  row.dataset.id = block.id;

  const editable = doc.createElement(tableCell ? "td" : "div");
  editable.className = tableCell ? "table-cell-editable" : "block-editable";
  if (tableCell) {
    editable.dataset.row = String(tableCell.row);
    editable.dataset.col = String(tableCell.col);
  }
  editable.innerHTML = html;
  row.appendChild(editable);
  body.appendChild(row);

  const fmtBoldBtn = makeToolbarBtn();
  const fmtItalicBtn = makeToolbarBtn();
  const fmtStrikeBtn = makeToolbarBtn();
  const fmtHighlightBtn = makeToolbarBtn();
  const fmtCodeBtn = makeToolbarBtn();

  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = [structuredClone(block)];
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed.containerEl = body;
  ed.formatBarEl = { hidden: false };
  ed.fmtBoldBtn = fmtBoldBtn;
  ed.fmtItalicBtn = fmtItalicBtn;
  ed.fmtStrikeBtn = fmtStrikeBtn;
  ed.fmtHighlightBtn = fmtHighlightBtn;
  ed.fmtCodeBtn = fmtCodeBtn;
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
  ed.linkAutocomplete = { active: false, inspectCaret: () => {} };
  ed.getPageLookup = () => new Map();
  ed.getActiveOrFallbackBlock = () => ({ idx: 0, block: ed.blocks[0] });
  ed._syncGiantBlockClass = () => {};
  ed._trimHistoryBudget = () => {};
  ed.onDirty = () => {};
  ed.captureSelState = () => ({ blockId: block.id, offset: getCaretOffsetInText(editable), selectedIds: null });
  ed.syncEditableElToBlock = (el, idx) => {
    const b = ed.blocks[idx];
    if (b.type === "table") {
      b.rows[Number(el.dataset.row)][Number(el.dataset.col)] = domToInlineMarkdown(el);
    } else {
      b.content = domToInlineMarkdown(el);
    }
  };
  ed.recordTextUndo = (id, field, prev, next) => {
    if (prev !== next) ed.undoStack.push({ id, field, prev, next });
  };
  ed.recordTableCellUndo = (id, r, c, prev, next) => {
    if (prev !== next) ed.undoStack.push({ id, r, c, prev, next });
  };
  Object.assign(ed, editorFormatBarMethods, editorTableMethods);

  return { ed, doc, editable, selection, fmtBoldBtn, fmtItalicBtn, fmtStrikeBtn, fmtHighlightBtn, fmtCodeBtn };
}

function setCaret(doc, selection, node, offset) {
  const r = doc.createRange();
  r.setStart(node, offset);
  r.collapse(true);
  selection.removeAllRanges();
  selection.addRange(r);
}

test("Item 2: Ctrl+B with collapsed caret turns bold on/off immediately in paragraph, heading, list, and table cell", () => {
  for (const b of [
    { id: "p1", type: "paragraph", content: "hi " },
    { id: "h1", type: "heading", level: 2, content: "hi " },
    { id: "l1", type: "bullet_list", content: "hi " },
    { id: "t1", type: "table", alignments: [""], col_widths: [], rows: [["hi "]] },
  ]) {
    const isTable = b.type === "table";
    const { ed, doc, editable, selection, fmtBoldBtn } = setupHarness(
      b,
      "hi ",
      isTable ? { tableCell: { row: 0, col: 0 } } : {}
    );
    setCaret(doc, selection, editable.firstChild, 3);
    ed.toggleInlineTag("STRONG");
    assert.equal(fmtBoldBtn.classList.contains("active"), true);
    assert.equal(fmtBoldBtn.getAttribute("aria-pressed"), "true");
    assert.equal(editable.innerHTML, "hi "); // no empty <strong></strong>

    // Type "bold " via beforeinput
    const ev = { type: "beforeinput", inputType: "insertText", data: "bold ", isComposing: false, preventDefault() { this.defaultPrevented = true; } };
    const handled = ed._handlePendingMarksBeforeInput(editable, b.id, ev);
    assert.equal(handled, true);
    assert.equal(ev.defaultPrevented, true);
    const saved1 = isTable ? ed.blocks[0].rows[0][0] : ed.blocks[0].content;
    assert.equal(saved1, "hi **bold** ");

    // Autosave read during pending state keeps pending bold active and caret unchanged
    ed.toggleInlineTag("STRONG"); // turn OFF inside bold
    assert.equal(fmtBoldBtn.classList.contains("active"), false);
    const caretBeforeSave = getCaretOffsetInText(editable);
    const snapshot = structuredClone(ed.blocks);
    assert.ok(snapshot.length === 1);
    assert.ok(ed._pendingInlineMarks !== null);
    assert.equal(getCaretOffsetInText(editable), caretBeforeSave);

    // Type plain text after turning bold OFF
    const ev2 = { type: "beforeinput", inputType: "insertText", data: "plain", isComposing: false, preventDefault() { this.defaultPrevented = true; } };
    assert.equal(ed._handlePendingMarksBeforeInput(editable, b.id, ev2), true);
    const saved2 = isTable ? ed.blocks[0].rows[0][0] : ed.blocks[0].content;
    assert.equal(saved2, "hi **bold** plain");
    assert.equal(fmtBoldBtn.classList.contains("active"), false);
    assert.equal(ed.undoStack.length >= 2, true);
  }
});

test("Item 2: cursor inside existing bold affects only new text and splits cleanly", () => {
  const { ed, doc, editable, selection, fmtBoldBtn } = setupHarness(
    { id: "p1", type: "paragraph", content: "**hello world**" },
    inlineMarkdownToHtml("**hello world**")
  );
  const strong = editable.querySelector("strong");
  setCaret(doc, selection, strong.firstChild, 5); // after "hello"
  ed.toggleInlineTag("STRONG");
  assert.equal(fmtBoldBtn.classList.contains("active"), false);
  assert.equal(ed.blocks[0].content, "**hello world**"); // existing text untouched

  const ev = { type: "beforeinput", inputType: "insertText", data: "X", isComposing: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(ed._handlePendingMarksBeforeInput(editable, "p1", ev), true);
  assert.equal(ed.blocks[0].content, "**hello**X **world**");
});

test("Item 2: cursor move or clear cancels pending bold without leaving empty markers", () => {
  const { ed, doc, editable, selection, fmtBoldBtn } = setupHarness(
    { id: "p1", type: "paragraph", content: "plain" },
    "plain"
  );
  setCaret(doc, selection, editable.firstChild, 5);
  ed.toggleInlineTag("STRONG");
  assert.equal(fmtBoldBtn.classList.contains("active"), true);
  // Move caret back to 2
  setCaret(doc, selection, editable.firstChild, 2);
  ed.syncFormatBarState();
  assert.equal(ed._pendingInlineMarks, null);
  assert.equal(fmtBoldBtn.classList.contains("active"), false);
  assert.equal(domToInlineMarkdown(editable), "plain");
  assert.equal(domToInlineMarkdown(editable).includes("****"), false);
});

test("Item 2: IME committed range applies pending bold marks", () => {
  const { ed, doc, editable, selection } = setupHarness(
    { id: "p1", type: "paragraph", content: "hi " },
    "hi "
  );
  const textNode = editable.firstChild;
  textNode.nodeValue = "hi 日本";
  const r = doc.createRange();
  r.setStart(textNode, 3);
  r.setEnd(textNode, 5);
  ed._applyTargetMarksToRange(editable, r, {
    STRONG: true,
    EM: false,
    DEL: false,
    MARK: false,
    CODE: false,
  });
  assert.equal(domToInlineMarkdown(editable), "hi **日本**");
});
