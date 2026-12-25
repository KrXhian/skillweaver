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
import { editorTableMethods } from "../../ui/editor/table.js";
import { computeMultiColDropOrder, reorderTableColumnsData } from "../../ui/editor/table-utils.js";

function makeTableHarness(block) {
  const undoStack = [];
  const editor = {
    blocks: [structuredClone(block)],
    activeTableSelection: null,
    tableMenuEl: { hidden: true, innerHTML: "" },
    indexOfBlockId(id) { return this.blocks.findIndex((b) => b.id === id); },
    syncAllEditableFromDom() {},
    render() {},
    onDirty() {},
    clearTableSelection() { this.activeTableSelection = null; },
    withBlockUndo(id, fn) {
      const idx = this.blocks.findIndex((b) => b.id === id);
      const before = structuredClone(this.blocks[idx]);
      fn();
      const after = structuredClone(this.blocks[idx]);
      undoStack.push({ idx, before, after });
    },
    undo() {
      const tx = undoStack.pop();
      if (!tx) return false;
      this.blocks[tx.idx] = structuredClone(tx.before);
      this.clearTableSelection();
      return true;
    },
    ...editorTableMethods,
  };
  return { editor, undoStack };
}

test("F14: delete columns 1 and 3 of 4 keeps columns 2 and 4, and one Undo restores exact table", () => {
  const orig = {
    id: "t-1",
    type: "table",
    alignments: ["left", "center", "right", ""],
    col_widths: [100, 120, 140, 160],
    rows: [
      ["A", "B", "C", "D"],
      ["a1", "b1", "c1", "d1"],
      ["a2", "b2", "c2", "d2"],
    ],
  };
  const { editor, undoStack } = makeTableHarness(orig);

  // Delete columns 1 and 3 (0-based indices 0 and 2)
  editor.deleteTableColumns("t-1", [0, 2]);

  assert.equal(undoStack.length, 1);
  assert.deepEqual(editor.blocks[0].rows, [
    ["B", "D"],
    ["b1", "d1"],
    ["b2", "d2"],
  ]);
  assert.deepEqual(editor.blocks[0].alignments, ["center", ""]);
  assert.deepEqual(editor.blocks[0].col_widths, [120, 160]);

  // One Undo restores the exact original 4-column table
  assert.equal(editor.undo(), true);
  assert.deepEqual(editor.blocks[0], orig);
});

test("F14: refuses to delete all remaining columns and respects 20-column limit on duplicate", () => {
  const orig = {
    id: "t-2",
    type: "table",
    alignments: ["", ""],
    col_widths: [],
    rows: [
      ["A", "B"],
      ["1", "2"],
    ],
  };
  const { editor } = makeTableHarness(orig);

  editor.deleteTableColumns("t-2", [0, 1]);
  assert.equal(editor.blocks[0].rows[0].length, 2);

  // 19 columns + duplicating 2 columns (=21 > 20) must be blocked
  const wide = {
    id: "t-3",
    type: "table",
    alignments: Array(19).fill(""),
    col_widths: [],
    rows: [Array.from({ length: 19 }, (_, i) => `C${i}`)],
  };
  const h2 = makeTableHarness(wide);
  h2.editor.duplicateTableColumns("t-3", [0, 1]);
  assert.equal(h2.editor.blocks[0].rows[0].length, 19);

  // 18 columns + duplicating 2 columns (=20) succeeds in one Undo
  const wide18 = {
    id: "t-4",
    type: "table",
    alignments: Array(18).fill(""),
    col_widths: [],
    rows: [Array.from({ length: 18 }, (_, i) => `C${i}`)],
  };
  const h3 = makeTableHarness(wide18);
  h3.editor.duplicateTableColumns("t-4", [0, 1]);
  assert.equal(h3.editor.blocks[0].rows[0].length, 20);
  assert.equal(h3.undoStack.length, 1);
  assert.equal(h3.editor.undo(), true);
  assert.equal(h3.editor.blocks[0].rows[0].length, 18);
});

test("Multi-column drag: contiguous and non-contiguous moves preserve order, alignments, widths, and no-op slots", () => {
  const table = {
    alignments: ["left", "center", "right", "", "left"],
    col_widths: [80, 100, 120, 140, 160],
    rows: [
      ["#", "Area", "Spec", "Status", "Notes"],
      ["1", "A1", "S1", "St1", "N1"],
    ],
  };

  // Contiguous [2, 3] moved to slot 0
  const left = reorderTableColumnsData(table, [2, 3], 0);
  assert.equal(left.changed, true);
  assert.deepEqual(left.newIndices, [0, 1]);
  assert.deepEqual(left.rows[0], ["Spec", "Status", "#", "Area", "Notes"]);
  assert.deepEqual(left.alignments, ["right", "", "left", "center", "left"]);
  assert.deepEqual(left.col_widths, [120, 140, 80, 100, 160]);

  // Contiguous [2, 3] moved to slot 5 (end)
  const right = reorderTableColumnsData(table, [2, 3], 5);
  assert.equal(right.changed, true);
  assert.deepEqual(right.newIndices, [3, 4]);
  assert.deepEqual(right.rows[0], ["#", "Area", "Notes", "Spec", "Status"]);
  assert.deepEqual(right.col_widths, [80, 100, 160, 120, 140]);

  // No-op slots inside/touching contiguous selection [2, 3]
  assert.equal(computeMultiColDropOrder([2, 3], 2, 5), null);
  assert.equal(computeMultiColDropOrder([2, 3], 3, 5), null);
  assert.equal(computeMultiColDropOrder([2, 3], 4, 5), null);

  // Non-contiguous [0, 3] moved to slot 5 (end) gathers in left-to-right order
  const ncEnd = reorderTableColumnsData(table, [0, 3], 5);
  assert.equal(ncEnd.changed, true);
  assert.deepEqual(ncEnd.newIndices, [3, 4]);
  assert.deepEqual(ncEnd.rows[0], ["Area", "Spec", "Notes", "#", "Status"]);
  assert.deepEqual(ncEnd.alignments, ["center", "right", "left", "left", ""]);
  assert.deepEqual(ncEnd.col_widths, [100, 120, 160, 80, 140]);

  // Non-contiguous [0, 3] moved to slot 2
  const ncMid = reorderTableColumnsData(table, [0, 3], 2);
  assert.equal(ncMid.changed, true);
  assert.deepEqual(ncMid.newIndices, [1, 2]);
  assert.deepEqual(ncMid.rows[0], ["Area", "#", "Status", "Spec", "Notes"]);

  // All columns selected is always a no-op
  for (let slot = 0; slot <= 3; slot++) {
    assert.equal(computeMultiColDropOrder([0, 1, 2], slot, 3), null);
  }
});

test("Multi-column drag: reorderTableColumns uses one Undo, keeps moved columns selected, and restores cleanly", () => {
  const orig = {
    id: "t-multi",
    type: "table",
    alignments: ["left", "center", "right", ""],
    col_widths: [90, 110, 130, 150],
    rows: [
      ["#", "Area", "Spec", "Status"],
      ["1", "Tray", "System tray", "Done"],
    ],
  };
  const { editor, undoStack } = makeTableHarness(orig);
  const handles = new Map();
  const makeClassList = () => {
    const s = new Set();
    return {
      add: (c) => s.add(c),
      remove: (c) => s.delete(c),
      contains: (c) => s.has(c),
    };
  };
  const tableEl = {
    querySelector(sel) {
      const m = sel.match(/data-col="(\d+)"/);
      return m ? handles.get(Number(m[1])) || null : null;
    },
    querySelectorAll(sel) {
      const m = sel.match(/data-col="(\d+)"/);
      if (!m) return [];
      const h = handles.get(Number(m[1]));
      return h ? [h] : [];
    },
  };
  for (let c = 0; c < 4; c++) {
    handles.set(c, {
      col: c,
      classList: makeClassList(),
      closest: (sel) => (sel === ".block-table" ? tableEl : null),
    });
  }
  const renderCalls = [];
  editor.render = (focusId) => renderCalls.push(focusId);
  editor._getMountedRow = () => ({
    querySelector: (sel) => tableEl.querySelector(sel),
  });

  const newIndices = editor.reorderTableColumns("t-multi", [2, 3], 0);
  assert.deepEqual(newIndices, [0, 1]);
  assert.equal(undoStack.length, 1);
  assert.deepEqual(renderCalls, [null]);
  assert.deepEqual(editor.blocks[0].rows[0], ["Spec", "Status", "#", "Area"]);
  assert.deepEqual(editor.blocks[0].col_widths, [130, 150, 90, 110]);
  assert.deepEqual(editor.activeTableSelection?.indices, [0, 1]);

  assert.equal(editor.undo(), true);
  assert.deepEqual(editor.blocks[0], orig);
});
