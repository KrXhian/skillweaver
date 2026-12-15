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
import { BlockEditor } from "../ui/editor.js";

function makeMockEd(blocks) {
  const ed = Object.create(BlockEditor.prototype);
  ed.containerEl = { dataset: { docGen: "1" }, contains: () => false, querySelector: () => null };
  ed.docGen = 1;
  ed._docRevision = 0;
  ed._typingGroupSeq = 0;
  ed.undoStack = [];
  ed.redoStack = [];
  ed._undoOverflowNotified = false;
  ed._indexById = new Map();
  ed._dirtyDomIds = new Set();
  ed.collapsedIds = new Set();
  ed.collapsedFrontmatterIds = new Set();
  ed.rawFrontmatterIds = new Set();
  ed.selectedBlockIds = new Set();
  ed.lastSelectedBlockId = null;
  ed.autoDetectedCodeIds = new Set();
  ed.editingMathIds = new Set();
  ed.editingMermaidIds = new Set();
  ed._lastFocusedBlockId = blocks[0]?.id || null;
  ed.blocks = blocks.map((b) => ({ ...b }));
  ed.rebuildIndexMap();
  ed.getPages = () => [];
  ed.getPageLookup = () => new Set();
  ed.syncAllEditableFromDom = () => {};
  ed.scheduleFormatBarSync = () => {};
  ed.syncSelectedClasses = () => {};
  ed.render = () => ed.rebuildIndexMap();
  ed.onDirty = () => {};
  ed.onCollapseChange = () => {};
  ed.getCollapsedIndices = () => [];
  ed.onImagesRemoved = () => {};
  ed.onImagesRestored = () => {};
  ed.onToast = (m) => ed._toasts.push(m);
  ed._toasts = [];
  return ed;
}

test("E2: 50 independent small edits on 10,000-block doc fit cleanly and round-trip", () => {
  const blocks = [];
  for (let i = 0; i < 10000; i++) {
    blocks.push({ id: `b${i}`, type: "paragraph", content: `Row ${i} baseline content` });
  }
  const ed = makeMockEd(blocks);

  for (let k = 0; k < 50; k++) {
    const idx = k * 197;
    const prev = ed.blocks[idx].content;
    const next = `${prev} #${k}`;
    ed.blocks[idx].content = next;
    ed.recordTextUndo(ed.blocks[idx].id, "content", prev, next, { coalesce: false });
  }

  assert.equal(ed.undoStack.length, 50);
  const avgBytes = ed.undoStack.reduce((s, e) => s + e.bytes, 0) / 50;
  assert.ok(avgBytes < 500, `expected <500 bytes/edit, got ${avgBytes}`);

  const revBeforeUndo = ed._docRevision;
  assert.equal(revBeforeUndo, 50);
  for (let k = 0; k < 50; k++) {
    assert.equal(ed.undo(), true);
  }
  assert.equal(ed.undo(), false);
  assert.equal(ed._docRevision, 100);
  assert.equal(ed.redoStack.length, 50);

  for (let i = 0; i < 10000; i++) {
    assert.equal(ed.blocks[i].content, `Row ${i} baseline content`);
  }

  for (let k = 0; k < 50; k++) {
    assert.equal(ed.redo(), true);
  }
  assert.equal(ed.redo(), false);
  // redo() must increment _docRevision by 1 per redo, not 2
  assert.equal(ed._docRevision, 150);
  for (let k = 0; k < 50; k++) {
    const idx = k * 197;
    assert.equal(ed.blocks[idx].content, `Row ${idx} baseline content #${k}`);
  }
});

test("E2: 1-char edit inside 1,000,000-char block stores range diff under 512 bytes", () => {
  const huge = "x".repeat(500000) + "Y" + "z".repeat(499999);
  const ed = makeMockEd([{ id: "single", type: "paragraph", content: huge }]);
  const next = huge.slice(0, 500000) + "W" + huge.slice(500001);
  ed.blocks[0].content = next;
  const ok = ed.recordTextUndo("single", "content", huge, next, { coalesce: false });
  assert.equal(ok, true);
  assert.equal(ed.undoStack.length, 1);
  assert.ok(ed.undoStack[0].bytes < 512, `expected <512 bytes, got ${ed.undoStack[0].bytes}`);
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, huge);
  assert.equal(ed.redo(), true);
  assert.equal(ed.blocks[0].content, next);
});

test("E2: typing coalesces in group, blur breaks group, and no-op edits are skipped", () => {
  const ed = makeMockEd([{ id: "p1", type: "paragraph", content: "" }]);
  ed.recordTextUndo("p1", "content", "", "", { coalesce: true });
  assert.equal(ed.undoStack.length, 0);

  ed.blocks[0].content = "a";
  ed.recordTextUndo("p1", "content", "", "a", { coalesce: true });
  ed.blocks[0].content = "ab";
  ed.recordTextUndo("p1", "content", "a", "ab", { coalesce: true });
  ed.blocks[0].content = "abc";
  ed.recordTextUndo("p1", "content", "ab", "abc", { coalesce: true });
  assert.equal(ed.undoStack.length, 1);

  ed.resetTypingUndoGroup();
  ed.blocks[0].content = "abcd";
  ed.recordTextUndo("p1", "content", "abc", "abcd", { coalesce: true });
  assert.equal(ed.undoStack.length, 2);

  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, "abc");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, "");
});

test("E2: structural mutations (splice, block, move, table_cell) and >8 MiB overflow safety", () => {
  const ed = makeMockEd([
    { id: "b1", type: "paragraph", content: "first" },
    { id: "b2", type: "paragraph", content: "second" },
    { id: "t1", type: "table", alignments: ["", ""], col_widths: [], rows: [["H1", "H2"], ["a", "b"]] },
  ]);

  // Split b1
  ed.withSpliceUndo(0, 1, () => {
    ed.blocks[0].content = "fir";
    ed.blocks.splice(1, 0, { id: "b1b", type: "paragraph", content: "st" });
  });
  assert.equal(ed.blocks.length, 4);

  // Move b2
  ed.moveBlock(2, -1);
  assert.equal(ed.blocks[1].id, "b2");

  // Table cell edit
  ed.blocks[3].rows[1][0] = "alpha";
  ed.recordTableCellUndo("t1", 1, 0, "a", "alpha", { coalesce: false });

  // Undo all 3 cleanly back to initial state
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[3].id, "t1");
  assert.equal(ed.blocks[3].rows[1][0], "a");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[2].id, "b2");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks.length, 3);
  assert.equal(ed.blocks[0].content, "first");

  // Redo all 3
  assert.equal(ed.redo(), true);
  assert.equal(ed.redo(), true);
  assert.equal(ed.redo(), true);
  assert.equal(ed.blocks[3].rows[1][0], "alpha");

  // Oversized > 8 MiB single edit clears history cleanly without corrupting undo chain
  const giant = "q".repeat(5 * 1024 * 1024); // ~10 MiB UTF-16
  ed.blocks[0].content = giant;
  const accepted = ed.recordTextUndo("b1", "content", "fir", giant, { coalesce: false });
  assert.equal(accepted, false);
  assert.equal(ed.undoStack.length, 0);
  assert.equal(ed.redoStack.length, 0);
  assert.equal(ed.undo(), false);
  assert.equal(ed.blocks[0].content, giant);
});
