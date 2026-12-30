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

import test from "node:test";
import assert from "node:assert/strict";

import { BlockEditor } from "../ui/editor.js";
import { inlineMarkdownToHtml } from "../ui/inline.js";
import { installMiniDom } from "./editor/mini-dom.js";
import { extractBlocksMetrics, IncrementalBlockMetrics } from "../ui/metrics.js";

test("E1: syncAllEditableFromDom never flushes pending render and preserves unmounted blocks", () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  let flushed = 0;

  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.document = {
    activeElement: null,
  };

  try {
    const ed = Object.create(BlockEditor.prototype);
    ed.docGen = 1;
    ed.blocks = Array.from({ length: 10000 }, (_, i) => ({
      id: `b-${i}`,
      type: "paragraph",
      content: `Row-${i}`,
    }));
    ed._indexById = new Map();
    ed._dirtyDomIds = new Set();
    ed.rebuildIndexMap();
    ed._pendingRenderFlush = () => {
      flushed += 1;
    };
    ed.flushPendingRender = () => {
      flushed += 1;
    };
    ed.containerEl = {
      dataset: { docGen: "1" },
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => {
        throw new Error("Should not sweep all DOM rows");
      },
    };

    const snap = ed.getBlocks();
    assert.equal(flushed, 0);
    assert.equal(snap.length, 10000);
    assert.equal(snap[0].content, "Row-0");
    assert.equal(snap[5000].content, "Row-5000");
    assert.equal(snap[9999].content, "Row-9999");

    // Edit middle block directly in model and check O(1) lookup
    const midIdx = ed.indexOfBlockId("b-5000");
    assert.equal(midIdx, 5000);
    ed.blocks[midIdx].content = "Updated-5000";
    const snap2 = ed.getBlocks();
    assert.equal(snap2[5000].content, "Updated-5000");
    assert.equal(snap2[0].content, "Row-0");
    assert.equal(snap2[9999].content, "Row-9999");
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test("E1: IncrementalBlockMetrics updates single block without full-document rescan", () => {
  const blocks = Array.from({ length: 500 }, (_, i) => ({
    id: `b-${i}`,
    type: i % 10 === 0 ? "heading" : "paragraph",
    level: 2,
    content: `Alpha beta gamma ${i}`,
  }));
  const inc = new IncrementalBlockMetrics();
  const initial = inc.reset(blocks);
  const full0 = extractBlocksMetrics(blocks);
  assert.equal(initial.words, full0.words);
  assert.equal(initial.chars, full0.chars);
  assert.equal(initial.blockCount, 500);

  blocks[250].content = "Updated delta epsilon zeta word";
  const afterInc = inc.updateBlock(blocks[250], blocks.length);
  const full1 = extractBlocksMetrics(blocks);
  assert.equal(afterInc.words, full1.words);
  assert.equal(afterInc.chars, full1.chars);
});

test("E1: toggleInlineTag resolves row index cleanly without ReferenceError", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  const prevNF = globalThis.NodeFilter;
  const prevRange = globalThis.Range;
  try {
    const { doc, body, selection } = installMiniDom();
    const row = doc.createElement("div");
    row.className = "block-row";
    row.dataset.id = "b1";
    const editable = doc.createElement("div");
    editable.className = "block-editable";
    editable.textContent = "hello";
    row.appendChild(editable);
    body.appendChild(row);

    const range = doc.createRange();
    range.setStart(editable.firstChild, 0);
    range.setEnd(editable.firstChild, 5);
    selection.removeAllRanges();
    selection.addRange(range);

    const ed = Object.create(BlockEditor.prototype);
    ed.blocks = [{ id: "b1", type: "paragraph", content: "hello" }];
    ed._indexById = new Map([["b1", 0]]);
    ed.pushUndoSnapshot = () => {};
    let dirtyMeta = null;
    ed.onDirty = (_src, meta) => {
      dirtyMeta = meta;
    };
    ed.updateSelectionToolbar = () => {};
    ed.scheduleFormatBarSync = () => {};
    ed.syncFormatBarState = () => {};
    ed.formatBarEl = { hidden: true };
    ed.selectionToolbarEl = { hidden: true };

    ed.toggleInlineTag("STRONG");
    assert.equal(ed.blocks[0].content, "**hello**");
    assert.equal(dirtyMeta.blockId, "b1");
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.Node = prevNode;
    globalThis.NodeFilter = prevNF;
    globalThis.Range = prevRange;
  }
});

test("bolding double-clicked word with trailing space preserves space, caret, and Undo/Redo", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNode = globalThis.Node;
  const prevNF = globalThis.NodeFilter;
  const prevRange = globalThis.Range;
  const prevCss = globalThis.CSS;
  try {
    globalThis.CSS = { escape: (s) => String(s) };
    const { doc, body, selection } = installMiniDom();
    const row = doc.createElement("div");
    row.className = "block-row";
    row.dataset.id = "b1";
    const editable = doc.createElement("div");
    editable.className = "block-editable";
    editable.textContent = "alpha second third";
    row.appendChild(editable);
    body.appendChild(row);
    doc.setActiveElement(editable);

    const range = doc.createRange();
    range.setStart(editable.firstChild, 6);
    range.setEnd(editable.firstChild, 13);
    selection.removeAllRanges();
    selection.addRange(range);

    const offsetOf = (node, off) => {
      let total = 0;
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (n === node) {
          if (n.nodeType === 3) {
            total += off;
          } else {
            for (let i = 0; i < off && i < n.childNodes.length; i += 1) {
              total += (n.childNodes[i].textContent || "").length;
            }
          }
          found = true;
          return;
        }
        if (n.nodeType === 3) {
          total += n.nodeValue.length;
        } else {
          for (const c of n.childNodes) walk(c);
        }
      };
      walk(editable);
      return total;
    };
    const getSel = () => {
      const r = selection.getRangeAt(0);
      return { anchor: offsetOf(r.startContainer, r.startOffset), focus: offsetOf(r.endContainer, r.endOffset) };
    };

    const ed = Object.create(BlockEditor.prototype);
    ed.blocks = [{ id: "b1", type: "paragraph", content: "alpha second third" }];
    ed._indexById = new Map([["b1", 0]]);
    ed.docGen = 1;
    ed.containerEl = {
      dataset: { docGen: "1" },
      contains: (n) => n === editable || editable.contains(n),
      querySelector: () => row,
      querySelectorAll: () => [],
    };
    ed._dirtyDomIds = new Set();
    ed._mountedRows = new Map([["b1", row]]);
    ed.undoStack = [];
    ed.redoStack = [];
    ed.undoBytes = 0;
    ed.redoBytes = 0;
    ed._docRevision = 0;
    ed._dirtyGiantIds = new Set();
    ed._typingGroupSeq = 0;
    ed._lastFocusedBlockId = "b1";
    ed.collapsedIds = new Set();
    ed.selectedBlockIds = new Set();
    ed.formatBarEl = { hidden: true };
    ed.selectionToolbarEl = { hidden: true };
    ed.captureSelState = () => {
      const s = getSel();
      return { blockId: "b1", offset: s.focus, anchorOffset: s.anchor, focusOffset: s.focus };
    };
    ed.onDirty = () => {};
    ed.updateSelectionToolbar = () => {};
    ed.scheduleFormatBarSync = () => {};
    ed.syncFormatBarState = () => {};
    ed._renderEditableHtml = (el, md) => {
      el.innerHTML = inlineMarkdownToHtml(md);
    };
    ed._revealRestoredSelectionEndpoint = () => {};

    // 1. Ctrl+B on "second " (6..13) saves "**second** " with exact visible text and no dropped space
    ed.toggleInlineTag("STRONG");
    assert.equal(ed.blocks[0].content, "alpha **second** third");
    assert.equal(editable.textContent, "alpha second third");
    assert.equal(getSel().anchor, 6);
    assert.equal(getSel().focus, 13);

    // 2. Typing on after bolding (e.g. "x" at caret 13)
    const beforeType = ed.blocks[0].content;
    const beforeTypeSel = ed.captureSelState();
    ed.blocks[0].content = "alpha **second** xthird";
    editable.lastChild.nodeValue = "xthird";
    const typedCaret = doc.createRange();
    typedCaret.setStart(editable.lastChild, 1);
    typedCaret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(typedCaret);
    ed.recordTextUndo("b1", "content", beforeType, ed.blocks[0].content, { beforeSel: beforeTypeSel });
    assert.equal(ed.undoStack.length, 2);

    // 3. First Undo reverses typing and keeps bolded markdown + caret offset 13
    ed.undo();
    assert.equal(ed.blocks[0].content, "alpha **second** third");
    assert.equal(ed.undoStack.length, 1);
    assert.equal(ed.redoStack[0].beforeSel.offset, 13);

    // 4. Second Undo reverses bolding and restores original plain text + selection 6..13
    ed.undo();
    assert.equal(ed.blocks[0].content, "alpha second third");
    assert.equal(ed.redoStack[1].beforeSel.anchorOffset, 6);
    assert.equal(ed.redoStack[1].beforeSel.focusOffset, 13);

    // 5. Redo reapplies bolding cleanly with trailing space outside markers
    ed.redo();
    assert.equal(ed.blocks[0].content, "alpha **second** third");
    assert.equal(ed.undoStack[0].afterSel.anchorOffset, 6);
    assert.equal(ed.undoStack[0].afterSel.focusOffset, 13);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.Node = prevNode;
    globalThis.NodeFilter = prevNF;
    globalThis.Range = prevRange;
    globalThis.CSS = prevCss;
  }
});
