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
import { BlockEditor } from "../../ui/editor.js";

function makeEditorWithDocument(blocks, { scrollTop = 620, activeElement = null } = {}) {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  const scrollEl = {
    scrollTop,
    clientHeight: 600,
    getBoundingClientRect() {
      return { top: 0, bottom: 600, height: 600 };
    },
  };
  const mountedRows = new Map();
  const focusCalls = [];
  const renderCalls = [];

  const containerEl = {
    contains(el) {
      return Boolean(el && el._insideEditor);
    },
    dataset: {},
    innerHTML: "",
  };

  globalThis.window = {
    getSelection() {
      return null;
    },
  };
  globalThis.document = {
    activeElement,
    createRange() {
      return null;
    },
  };

  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = structuredClone(blocks);
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed._lastFocusedBlockId = ed.blocks[0]?.id || null;
  ed.undoStack = [];
  ed.redoStack = [];
  ed._docRevision = 0;
  ed._typingGroupSeq = 0;
  ed._undoBytes = 0;
  ed._redoBytes = 0;
  ed.containerEl = containerEl;
  ed.selectedBlockIds = new Set();
  ed.collapsedIds = new Set();
  ed._dirtyGiantIds = new Set();
  ed._mountedRows = mountedRows;
  ed.activeTableSelection = null;
  ed.tableMenuEl = { hidden: true, innerHTML: "" };
  ed._getVirtScrollEl = () => scrollEl;
  ed._getMountedRow = (id) => mountedRows.get(id) || null;
  ed._cancelPendingCaretReveal = () => {};
  ed._trimHistoryBudget = () => {};
  ed.syncAllEditableFromDom = () => {};
  ed.onDirty = () => {};
  ed.onCollapseChange = () => {};
  ed.scheduleFormatBarSync = () => {};
  ed.syncSelectedClasses = () => {};
  ed.closeTableMenu = () => {};
  ed.clearTableSelection = () => {
    ed.activeTableSelection = null;
  };
  ed.render = (focusId = null, caretMode = "end", charOffset = null) => {
    renderCalls.push({ focusId, caretMode, charOffset });
    // Mimic non-virtualized render preserving scrollTop before optional focus.
    const saved = scrollEl.scrollTop;
    scrollEl.scrollTop = 0;
    scrollEl.scrollTop = saved;
    if (focusId) {
      focusCalls.push({ focusId, caretMode, charOffset });
      if (focusId === "fm-0") {
        scrollEl.scrollTop = 0;
      }
    }
  };

  // Mount table row visibly inside the viewport at scrollTop = 620.
  mountedRows.set("t-1", {
    dataset: { id: "t-1" },
    getBoundingClientRect() {
      return { top: 120, bottom: 380, height: 260 };
    },
    scrollIntoView() {},
    querySelector() {
      return null;
    },
  });

  const cleanup = () => {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
  };

  return { ed, scrollEl, focusCalls, renderCalls, cleanup };
}

test("Undo after mouse-driven table reorder keeps scrollTop and never jumps to block 0 frontmatter", () => {
  const origTable = {
    id: "t-1",
    type: "table",
    alignments: ["left", "right"],
    col_widths: [140, 180],
    rows: [
      ["What", "Why"],
      ["H1", "Reason 1"],
      ["H2", "Reason 2"],
    ],
  };
  const { ed, scrollEl, focusCalls, renderCalls, cleanup } = makeEditorWithDocument(
    [
      { id: "fm-0", type: "frontmatter", raw: "version: 1.6.7" },
      { id: "p-1", type: "paragraph", content: "Intro" },
      origTable,
    ],
    { scrollTop: 620, activeElement: null }
  );

  try {
    ed.reorderTableColumn("t-1", 0, 1);
    assert.equal(ed.undoStack.length, 1);
    const tx = ed.undoStack[0];
    assert.equal(tx.beforeSel.blockId, "t-1");
    assert.equal(tx.beforeSel.hadFocus, false);
    assert.deepEqual(ed.blocks[2].rows[0], ["Why", "What"]);

    focusCalls.length = 0;
    renderCalls.length = 0;
    scrollEl.scrollTop = 620;

    assert.equal(ed.undo(), true);
    assert.deepEqual(ed.blocks[2].rows, origTable.rows);
    assert.equal(scrollEl.scrollTop, 620);
    assert.equal(
      focusCalls.some((c) => c.focusId === "fm-0"),
      false,
      "Undo must never focus block 0 frontmatter"
    );
    assert.equal(renderCalls[0].focusId, null);
    assert.equal(ed._lastFocusedBlockId, "t-1");
  } finally {
    cleanup();
  }
});

test("Undo inside a focused table cell restores that exact cell instead of last row/col", () => {
  const activeCell = {
    _insideEditor: true,
    classList: { contains: (cls) => cls === "table-cell-editable" },
    dataset: { row: "2", col: "1" },
    textContent: "Edited",
    closest: (sel) => (sel === ".block-row" ? { dataset: { id: "t-1" } } : null),
  };
  const { ed, focusCalls, cleanup } = makeEditorWithDocument(
    [
      { id: "fm-0", type: "frontmatter", raw: "version: 1.6.7" },
      {
        id: "t-1",
        type: "table",
        alignments: ["", ""],
        col_widths: [],
        rows: [
          ["A", "B"],
          ["r1a", "r1b"],
          ["r2a", "Orig"],
          ["r3a", "r3b"],
        ],
      },
    ],
    { scrollTop: 500, activeElement: activeCell }
  );

  try {
    const beforeSel = ed.captureSelState("t-1");
    assert.equal(beforeSel.blockId, "t-1");
    assert.equal(beforeSel.hadFocus, true);
    assert.equal(beforeSel.tableCell.row, 2);
    assert.equal(beforeSel.tableCell.col, 1);

    ed.withBlockUndo(
      "t-1",
      () => {
        ed.blocks[1].rows[2][1] = "Edited";
      },
      { beforeSel }
    );

    focusCalls.length = 0;
    assert.equal(ed.undo(), true);
    assert.equal(ed.blocks[1].rows[2][1], "Orig");
    assert.equal(focusCalls.length, 1);
    assert.equal(focusCalls[0].focusId, "t-1");
    assert.deepEqual(focusCalls[0].caretMode, { row: 2, col: 1, atEnd: false });
  } finally {
    cleanup();
  }
});
