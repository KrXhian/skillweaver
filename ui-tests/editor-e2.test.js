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

test("E2a P1: 2/5/10 MiB paragraph edit + split + merge keep compact undo and round-trip both edits", () => {
  for (const size of [2 * 1024 * 1024, 5 * 1024 * 1024, 10 * 1024 * 1024]) {
    const base = "x".repeat(size);
    const ed = makeMockEd([{ id: "p0", type: "paragraph", content: base }]);

    // Edit 1: insert 'q' at offset 5
    const edited = base.slice(0, 5) + "q" + base.slice(5);
    ed.blocks[0].content = edited;
    assert.equal(ed.recordTextUndo("p0", "content", base, edited, { coalesce: false }), true);

    // Edit 2: midpoint split via withSpliceUndo
    const mid = Math.floor(edited.length / 2);
    const left = edited.slice(0, mid);
    const right = edited.slice(mid);
    ed.withSpliceUndo(0, 1, () => {
      ed.blocks[0].content = left;
      ed.blocks.splice(1, 0, { id: "p1", type: "paragraph", content: right });
    });

    assert.equal(ed.undoStack.length, 2, `${size}: both edit and split must remain on undo stack`);
    assert.ok(ed.undoStack[1].bytes < 1024, `${size}: split op bytes should be < 1024, got ${ed.undoStack[1].bytes}`);
    assert.equal(ed._toasts.length, 0, `${size}: split must not warn or clear undo`);

    // Undo split, then undo 'q' edit
    assert.equal(ed.undo(), true);
    assert.equal(ed.blocks.length, 1);
    assert.equal(ed.blocks[0].content.length, edited.length);
    assert.equal(ed.blocks[0].content[5], "q");

    assert.equal(ed.undo(), true);
    assert.equal(ed.blocks.length, 1);
    assert.equal(ed.blocks[0].content.length, base.length);
    assert.equal(ed.blocks[0].content[5], "x");

    // Redo both
    assert.equal(ed.redo(), true);
    assert.equal(ed.blocks[0].content[5], "q");
    assert.equal(ed.redo(), true);
    assert.equal(ed.blocks.length, 2);
    assert.equal(ed.blocks[0].content.length, left.length);
    assert.equal(ed.blocks[1].content.length, right.length);

    // Merge back via withSpliceUndo
    ed.withSpliceUndo(0, 2, () => {
      ed.blocks[0].content = ed.blocks[0].content + ed.blocks[1].content;
      ed.blocks.splice(1, 1);
    });
    assert.equal(ed.undoStack.length, 3, `${size}: merge must be compact`);
    assert.ok(ed.undoStack[2].bytes < 1024, `${size}: merge op bytes should be < 1024, got ${ed.undoStack[2].bytes}`);
    assert.equal(ed.undo(), true);
    assert.equal(ed.blocks.length, 2);
    assert.equal(ed.blocks[0].content.length, left.length);
    assert.equal(ed.blocks[1].content.length, right.length);
    assert.equal(ed.redo(), true);
    assert.equal(ed.blocks.length, 1);
    assert.equal(ed.blocks[0].content.length, edited.length);
  }
});

test("E2a P1: moveBlock and metadata-only withBlockUndo on 5 MiB block are compact", () => {
  const big = "m".repeat(5 * 1024 * 1024);
  const ed = makeMockEd([
    { id: "b0", type: "paragraph", content: big },
    { id: "b1", type: "paragraph", content: "small" },
  ]);

  ed.moveBlock(0, 1);
  assert.equal(ed.undoStack.length, 1);
  assert.ok(ed.undoStack[0].bytes < 1024, `moveBlock bytes should be < 1024, got ${ed.undoStack[0].bytes}`);
  assert.equal(ed.blocks[1].id, "b0");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].id, "b0");

  ed.withBlockUndo("b0", () => {
    ed.blocks[0] = { ...ed.blocks[0], type: "heading", level: 2 };
  });
  assert.equal(ed.undoStack.length, 1);
  assert.ok(ed.undoStack[0].bytes < 1024, `metadata-only bytes should be < 1024, got ${ed.undoStack[0].bytes}`);
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].type, "paragraph");
  assert.equal(ed.blocks[0].content.length, big.length);
});

test("E2a P1: oversized delete (>8 MiB) respects cancel/confirm guard and notifies cleanly", () => {
  const fiveMiB = "d".repeat(5 * 1024 * 1024);
  const ed = makeMockEd([{ id: "big0", type: "paragraph", content: fiveMiB }]);
  ed.blocks[0].content = fiveMiB + "!";
  assert.equal(ed.recordTextUndo("big0", "content", fiveMiB, fiveMiB + "!", { coalesce: false }), true);
  assert.equal(ed.undoStack.length, 1);

  // Cancel preserves block and prior undo history
  let promptArgs = null;
  ed.onConfirmOversizedDelete = (info) => {
    promptArgs = info;
    return false;
  };
  ed.deleteBlock(0);
  assert.ok(promptArgs && promptArgs.estimatedBytes > 8 * 1024 * 1024);
  assert.equal(ed.blocks.length, 1);
  assert.equal(ed.blocks[0].content.length, fiveMiB.length + 1);
  assert.equal(ed.undoStack.length, 1);

  // Confirm deletes block and warns clearly with no partial inverse
  ed.onConfirmOversizedDelete = () => true;
  ed.deleteBlock(0);
  assert.equal(ed.blocks.length, 1);
  assert.equal(ed.blocks[0].content, "");
  assert.equal(ed.undoStack.length, 0);
  assert.equal(ed.redoStack.length, 0);
  assert.ok(ed._toasts.length >= 1);

  // Multi-block deleteSelectedBlocks with two 2.5 MiB blocks (~10 MiB UTF-16)
  const half = "s".repeat(Math.floor(2.5 * 1024 * 1024));
  const ed2 = makeMockEd([
    { id: "m0", type: "paragraph", content: half },
    { id: "m1", type: "paragraph", content: half },
    { id: "m2", type: "paragraph", content: "keep" },
  ]);
  ed2.blocks[2].content = "kept";
  ed2.recordTextUndo("m2", "content", "keep", "kept", { coalesce: false });
  ed2.computeVisibility = () => ({ hiddenCounts: [0, 0, 0], depths: [0, 0, 0] });
  ed2.notifyBlockSelectionChange = () => {};
  ed2.updateBlockSelectionBar = () => {};
  ed2.selectedBlockIds = new Set(["m0", "m1"]);

  ed2.onConfirmOversizedDelete = () => false;
  ed2.deleteSelectedBlocks();
  assert.equal(ed2.blocks.length, 3);
  assert.equal(ed2.undoStack.length, 1);

  ed2.onConfirmOversizedDelete = () => true;
  ed2.deleteSelectedBlocks();
  assert.equal(ed2.blocks.length, 1);
  assert.equal(ed2.blocks[0].id, "m2");
  assert.equal(ed2.undoStack.length, 0);
  assert.ok(ed2._toasts.length >= 1);
});

test("E2a P0: async oversized delete confirmation aborts when docRevision or docGen changes while modal is open", async () => {
  const fiveMiB = "z".repeat(5 * 1024 * 1024);
  const ed = makeMockEd([
    { id: "big0", type: "paragraph", content: fiveMiB },
    { id: "small1", type: "paragraph", content: "note" },
  ]);
  ed.blocks[1].content = "note!";
  ed.recordTextUndo("small1", "content", "note", "note!", { coalesce: false });

  let resolveModal;
  ed.onConfirmOversizedDelete = () =>
    new Promise((resolve) => {
      resolveModal = resolve;
    });

  ed.deleteBlock(0);
  assert.equal(typeof resolveModal, "function");
  // Simulate an edit arriving while the confirmation modal is open
  ed._docRevision += 1;
  resolveModal(true);
  await new Promise((r) => setImmediate(r));

  assert.equal(ed.blocks.length, 2, "stale confirmation must abort deletion when docRevision changed");
  assert.equal(ed.blocks[0].content.length, fiveMiB.length);
  assert.equal(ed.undoStack.length, 1, "undo stack must remain intact after stale abort");

  // Also test docGen change (note switch / watcher reload)
  let resolveModal2;
  ed.onConfirmOversizedDelete = () =>
    new Promise((resolve) => {
      resolveModal2 = resolve;
    });
  ed.deleteBlock(0);
  ed.docGen += 1;
  resolveModal2(true);
  await new Promise((r) => setImmediate(r));

  assert.equal(ed.blocks.length, 2, "stale confirmation must abort deletion when docGen changed");
  assert.equal(ed.blocks[0].content.length, fiveMiB.length);
});

test("E2a P1: cutBlocksToClipboard preserves blocks when clipboard write fails, is unavailable, or note changes mid-copy", async () => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const setNav = (val) => Object.defineProperty(globalThis, "navigator", { value: val, configurable: true, writable: true });
  const setWin = (val) => Object.defineProperty(globalThis, "window", { value: val, configurable: true, writable: true });
  try {
    setWin({ __TAURI__: { core: { invoke: async () => "serialized markdown" } } });

    const makeCutEd = () => {
      const ed = makeMockEd([
        { id: "b0", type: "paragraph", content: "first" },
        { id: "b1", type: "paragraph", content: "second" },
      ]);
      ed.computeVisibility = () => ({ hiddenCounts: [0, 0], depths: [0, 0] });
      ed.notifyBlockSelectionChange = () => {};
      ed.updateBlockSelectionBar = () => {};
      ed.blocks[0].content = "first!";
      ed.recordTextUndo("b0", "content", "first", "first!", { coalesce: false });
      return ed;
    };

    // 1. Rejecting clipboard write must preserve blocks and undo stack
    const ed1 = makeCutEd();
    setNav({ clipboard: { writeText: async () => { throw new Error("clipboard denied"); } } });
    await ed1.cutBlocksToClipboard("b0");
    assert.equal(ed1.blocks.length, 2, "rejecting clipboard must not delete block");
    assert.equal(ed1.undoStack.length, 1);
    assert.ok(ed1._toasts.some((m) => /clipboard/i.test(m)), "expected clipboard failure toast");

    // 2. Unavailable clipboard API must preserve blocks
    const ed2 = makeCutEd();
    setNav({});
    await ed2.cutBlocksToClipboard("b0");
    assert.equal(ed2.blocks.length, 2, "missing clipboard API must not delete block");
    assert.equal(ed2.undoStack.length, 1);

    // 3. Revision change while awaiting clipboard write must abort delete
    const ed3 = makeCutEd();
    setNav({
      clipboard: {
        writeText: async () => {
          ed3._docRevision += 1;
        },
      },
    });
    await ed3.cutBlocksToClipboard("b0");
    assert.equal(ed3.blocks.length, 2, "stale note revision after clipboard write must not delete block");

    // 4. Successful clipboard write with unchanged revision deletes cleanly
    const ed4 = makeCutEd();
    let copiedText = "";
    setNav({
      clipboard: {
        writeText: async (txt) => {
          copiedText = txt;
        },
      },
    });
    await ed4.cutBlocksToClipboard("b0");
    assert.equal(copiedText, "serialized markdown");
    assert.equal(ed4.blocks.length, 1);
    assert.equal(ed4.blocks[0].id, "b1");
  } finally {
    if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete globalThis.navigator;
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin);
    else delete globalThis.window;
  }
});

test("E2a P1: hotReloadDocument with giant 4.4M-char reload skips throwaway undo clone and clears undo cleanly", () => {
  const fiveMiB = "a".repeat(5 * 1024 * 1024);
  const ed = makeMockEd([{ id: "old0", type: "paragraph", content: fiveMiB }]);
  ed.blocks[0].content = fiveMiB + "!";
  ed.recordTextUndo("old0", "content", fiveMiB, fiveMiB + "!", { coalesce: false });
  assert.equal(ed.undoStack.length, 1);
  // Stub UI cleanup methods used by hotReloadDocument
  ed.containerEl.classList = { remove: () => {} };
  ed.containerEl.closest = () => null;
  ed.disposeVirtualizer = () => {};
  ed._measuredHeights = new Map();
  ed.cleanupMarquee = () => {};
  ed.cleanupPointerDrag = () => {};
  ed.cleanupTableResizeDrag = () => {};
  ed.cleanupTableColResize = () => {};
  ed.closeSlashMenu = () => {};
  ed.closeBlockMenu = () => {};
  ed.closeTableMenu = () => {};
  ed.closeColorPopover = () => {};
  ed.closeFormatPopover = () => {};
  ed.closeMathPopover = () => {};
  ed.closeInlineAi = () => {};
  ed.linkAutocomplete = { close: () => {} };
  ed.hideSelectionToolbar = () => {};
  ed.notifyBlockSelectionChange = () => {};
  ed.updateBlockSelectionBar = () => {};

  const giant = "C".repeat(4400000);
  ed.hotReloadDocument([{ id: "n1", type: "paragraph", content: giant }]);
  assert.equal(ed.blocks.length, 1);
  assert.equal(ed.blocks[0].content.length, 4400000);
  assert.equal(ed.undoStack.length, 0);
  assert.equal(ed.redoStack.length, 0);
});
