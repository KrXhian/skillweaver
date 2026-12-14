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
  BlockEditor,
  blocksStructurallyEqual,
  classifyInlineAiEdit,
  estimateBlockBytes,
  estimateBlocksBytes,
} from "../ui/editor.js";

test("QA-15: blocksStructurallyEqual inspects table alignments, col_widths, and rows", () => {
  const baseTable = {
    id: "t1",
    type: "table",
    alignments: ["left", "right"],
    col_widths: [120, 240],
    rows: [
      ["Name", "Value"],
      ["Alpha", "10"],
    ],
  };

  assert.equal(blocksStructurallyEqual([baseTable], [structuredClone(baseTable)]), true);

  const diffAlign = structuredClone(baseTable);
  diffAlign.alignments[1] = "center";
  assert.equal(blocksStructurallyEqual([baseTable], [diffAlign]), false);

  const diffWidths = structuredClone(baseTable);
  diffWidths.col_widths[0] = 160;
  assert.equal(blocksStructurallyEqual([baseTable], [diffWidths]), false);

  const diffRows = structuredClone(baseTable);
  diffRows.rows[1][1] = "11";
  assert.equal(blocksStructurallyEqual([baseTable], [diffRows]), false);
});

test("QA-15: estimateBlockBytes and estimateBlocksBytes account for nested table fields", () => {
  const smallBlock = { id: "p1", type: "paragraph", content: "hi" };
  const bigTable = {
    id: "t2",
    type: "table",
    alignments: ["left", "center", "right"],
    col_widths: [100, 200, 300],
    rows: [
      ["A", "B", "C"],
      ["x".repeat(1000), "y".repeat(1000), "z".repeat(1000)],
    ],
  };

  const smallBytes = estimateBlockBytes(smallBlock);
  const tableBytes = estimateBlockBytes(bigTable);
  assert.ok(tableBytes > smallBytes + 6000);
  assert.equal(estimateBlocksBytes([smallBlock, bigTable]), 64 + smallBytes + tableBytes);
});

test("QA-05: classifyInlineAiEdit separates single-block inline rewrites from bulk/whole-note edits", () => {
  const twoBlocks = [
    { id: "b1", type: "paragraph", content: "One" },
    { id: "b2", type: "paragraph", content: "Two" },
  ];
  const oneBlock = [{ id: "only", type: "paragraph", content: "Solo" }];

  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "inline",
      action: "rewrite",
      blockIds: ["b1"],
      blocks: twoBlocks,
    }),
    { isBulk: false }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "blocks",
      action: "replace",
      blockIds: ["b1"],
      blocks: twoBlocks,
    }),
    { isBulk: false }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "blocks",
      action: "replace",
      blockIds: ["b1", "b2"],
      blocks: [...twoBlocks, { id: "b3", type: "paragraph", content: "Three" }],
    }),
    { isBulk: true }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "blocks",
      action: "replace",
      blockIds: ["only"],
      blocks: oneBlock,
      insertedBlocks: [{ type: "paragraph", content: "New" }],
    }),
    { isBulk: true }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "selection",
      action: "replace",
      blockId: "only",
      beforeMd: "",
      afterMd: "",
      blocks: oneBlock,
      insertedBlocks: [{ type: "paragraph", content: "Whole selection replace" }],
    }),
    { isBulk: true }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "selection",
      action: "replace",
      blockId: "only",
      beforeMd: "prefix ",
      afterMd: "",
      blocks: oneBlock,
      insertedBlocks: [{ type: "paragraph", content: "partial" }],
    }),
    { isBulk: false }
  );
  assert.deepEqual(
    classifyInlineAiEdit({
      mode: "blocks",
      action: "replace",
      blockIds: ["b1"],
      blocks: twoBlocks,
      insertedBlocks: [
        { type: "paragraph", content: "A" },
        { type: "paragraph", content: "B" },
      ],
    }),
    { isBulk: true }
  );
});

test("QA-05: BlockEditor.applyInlineAiResult protects whole-note selections, multi-block outputs, and aborts on async note switches", async () => {
  const dirtyCalls = [];
  const toasts = [];
  let docCtx = {
    vaultRoot: "C:\\VaultA",
    currentFile: "note.md",
    rawMode: false,
    activatingVault: false,
  };
  let allowRollback = false;
  let rollbackChecks = 0;

  function makeMockEditor(initialBlocks) {
    const ed = Object.create(BlockEditor.prototype);
    ed.blocks = structuredClone(initialBlocks);
    ed.docGen = 1;
    ed._docRevision = 1;
    ed.undoStack = [];
    ed.redoStack = [];
    ed._undoOverflowNotified = false;
    ed.collapsedIds = new Set();
    ed.selectedBlockIds = new Set();
    ed.lastSelectedBlockId = null;
    ed.autoDetectedCodeIds = new Set();
    ed.containerEl = { querySelector: () => null };
    ed.getDocContext = () => docCtx;
    ed.onParseMarkdown = async (md) =>
      md
        .split(/\n{2,}/)
        .filter(Boolean)
        .map((c) => ({ type: "paragraph", content: c }));
    ed.normalizeBlock = (b) => ({
      ...b,
      id: b.id || `gen-${Math.random().toString(16).slice(2)}`,
    });
    ed.syncAllEditableFromDom = () => {};
    ed.scheduleFormatBarSync = () => {};
    ed.render = () => {};
    ed.getCollapsedIndices = () => [];
    ed.syncSelectedClasses = () => {};
    ed.onCollapseChange = () => {};
    ed.onDirty = (trigger) => dirtyCalls.push(trigger);
    ed.onToast = (msg, isErr) => toasts.push({ msg, isErr });
    ed.ensureBulkAiRollbackReady = async () => {
      rollbackChecks += 1;
      return typeof allowRollback === "function" ? allowRollback() : allowRollback;
    };
    return ed;
  }

  const prevCss = globalThis.CSS;
  globalThis.CSS = { escape: (s) => String(s) };
  try {
    // 1. Replacing sole paragraph in selection mode (empty before/after) calls auth and aborts cleanly if declined.
    const ed1 = makeMockEditor([{ id: "b0", type: "paragraph", content: "old0" }]);
    allowRollback = false;
    const r1 = await ed1.applyInlineAiResult({
      mode: "selection",
      action: "replace",
      blockId: "b0",
      beforeMd: "",
      afterMd: "",
      markdown: "new",
    });
    assert.equal(rollbackChecks, 1);
    assert.equal(r1.cancelled, true);
    assert.equal(ed1.blocks[0].content, "old0");
    assert.equal(dirtyCalls.length, 0);

    // 2. Replacing 1 of 2 blocks with 2 paragraphs in blocks mode enforces ai_rollback trigger.
    const ed2 = makeMockEditor([
      { id: "b0", type: "paragraph", content: "old0" },
      { id: "b1", type: "paragraph", content: "old1" },
    ]);
    allowRollback = true;
    const r2 = await ed2.applyInlineAiResult({
      mode: "blocks",
      action: "replace",
      blockIds: ["b0"],
      markdown: "A\n\nB",
    });
    assert.equal(rollbackChecks, 2);
    assert.equal(r2.ok, true);
    assert.equal(r2.isBulk, true);
    assert.deepEqual(
      ed2.blocks.map((b) => b.content),
      ["A", "B", "old1"]
    );
    assert.equal(dirtyCalls[dirtyCalls.length - 1], "ai_rollback");

    // 3. Switching notes while authorization prompt is pending aborts without mutating the editor.
    const ed3 = makeMockEditor([{ id: "b0", type: "paragraph", content: "stay intact" }]);
    allowRollback = async () => {
      docCtx = { ...docCtx, currentFile: "other.md" };
      ed3.docGen += 1;
      return true;
    };
    const r3 = await ed3.applyInlineAiResult({
      mode: "selection",
      action: "replace",
      blockId: "b0",
      beforeMd: "",
      afterMd: "",
      markdown: "should not land",
    });
    assert.equal(r3.cancelled, true);
    assert.equal(ed3.blocks[0].content, "stay intact");
    assert.equal(toasts.length, 1);
  } finally {
    if (prevCss === undefined) {
      delete globalThis.CSS;
    } else {
      globalThis.CSS = prevCss;
    }
  }
});
