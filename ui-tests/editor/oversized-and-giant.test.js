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

function makeEditor(blocks, { onConfirmOversizedDelete = null } = {}) {
  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = blocks.map((b) => ({ ...b }));
  ed.undoStack = [];
  ed.redoStack = [];
  ed.collapsedIds = new Set();
  ed._docRevision = 0;
  ed.docGen = 1;
  ed._typingGroupSeq = 0;
  ed._lastFocusedBlockId = null;
  ed.selectedBlockIds = new Set();
  ed.onToast = () => {};
  ed.scheduleFormatBarSync = () => {};
  ed.rebuildIndexMap = () => {
    ed._idToIdx = new Map();
    ed.blocks.forEach((b, i) => ed._idToIdx.set(b.id, i));
  };
  ed.rebuildIndexMap();
  ed.onConfirmOversizedDelete = onConfirmOversizedDelete;
  ed.getDocContext = () => null;
  ed.getPageLookup = () => null;
  return ed;
}

const MAX_HISTORY_BYTES = 8 * 1024 * 1024;

test("P0 combined undo accounting: 3 MiB A -> 3 MiB B exceeds 8 MiB budget while common prefix and exact limit fit", () => {
  const ed = makeEditor([{ id: "p1", type: "paragraph", content: "A".repeat(3145728) }]);
  const threeMA = "A".repeat(3145728);
  const threeMB = "B".repeat(3145728);

  const combined = ed.estimateTextReplacementUndoBytes(threeMA, threeMB);
  assert.ok(combined > MAX_HISTORY_BYTES, `expected combined > 8 MiB, got ${combined}`);
  assert.equal(combined, 64 + 96 + (3145728 + 3145728) * 2);

  // Common-prefix edit inside a 3 MiB block only charges the changed tail
  const smallEdit = ed.estimateTextReplacementUndoBytes(threeMA + "X", threeMA + "Y");
  assert.equal(smallEdit, 64 + 96 + 4);
  assert.ok(smallEdit <= MAX_HISTORY_BYTES);

  // Exact limit check: 64 tx overhead + 96 text op overhead = 160 bytes
  const maxDiffChars = (MAX_HISTORY_BYTES - 160) / 2; // 4,194,224
  assert.equal(
    ed.estimateTextReplacementUndoBytes("A".repeat(maxDiffChars), ""),
    MAX_HISTORY_BYTES
  );
  assert.equal(
    ed.estimateTextReplacementUndoBytes("A".repeat(maxDiffChars + 1), ""),
    MAX_HISTORY_BYTES + 2
  );
});

test("P0 combined undo accounting: getOversizedEditableEditInfo flags 3M->3M and 5M into empty block", () => {
  const prevWindow = globalThis.window;
  globalThis.window = {};
  try {
    const ed3M = makeEditor([{ id: "p1", type: "paragraph", content: "A".repeat(3145728) }]);
    const snap3M = {
      coversAll: true,
      expectedBlockContent: "A".repeat(3145728),
      liveContent: "A".repeat(3145728),
      beforeMd: "",
      selectedMd: "A".repeat(3145728),
      afterMd: "",
      nextContent: "B".repeat(3145728),
      caretStartOffset: 0,
      caretAfterOffset: 3145728,
    };
    const info3M = ed3M.getOversizedEditableEditInfo(null, ed3M.blocks[0], {
      insertStr: "B".repeat(3145728),
      isInlinePaste: true,
      precomputedSnap: snap3M,
    });
    assert.ok(info3M, "3 MiB -> 3 MiB replacement must require confirmation");
    assert.ok(info3M.estimatedBytes > MAX_HISTORY_BYTES);

    // 5 MiB pasted into an empty block must also require confirmation (10 MiB > 8 MiB)
    const edEmpty = makeEditor([{ id: "p1", type: "paragraph", content: "" }]);
    const fiveMB = "B".repeat(5 * 1024 * 1024);
    const snapEmpty = {
      coversAll: true,
      expectedBlockContent: "",
      liveContent: "",
      beforeMd: "",
      selectedMd: "",
      afterMd: "",
      nextContent: fiveMB,
      caretStartOffset: 0,
      caretAfterOffset: fiveMB.length,
    };
    const infoEmpty = edEmpty.getOversizedEditableEditInfo(null, edEmpty.blocks[0], {
      insertStr: fiveMB,
      isInlinePaste: true,
      precomputedSnap: snapEmpty,
    });
    assert.ok(infoEmpty, "5 MiB paste into empty block must require confirmation");
    assert.ok(infoEmpty.estimatedBytes > MAX_HISTORY_BYTES);

    // Exact-limit replacement must NOT require confirmation
    const half = (MAX_HISTORY_BYTES - 160) / 4; // 2,097,112 each -> total 4,194,224 chars
    const edExact = makeEditor([{ id: "p1", type: "paragraph", content: "A".repeat(half) }]);
    const snapExact = {
      coversAll: true,
      expectedBlockContent: "A".repeat(half),
      liveContent: "A".repeat(half),
      beforeMd: "",
      selectedMd: "A".repeat(half),
      afterMd: "",
      nextContent: "B".repeat(half),
      caretStartOffset: 0,
      caretAfterOffset: half,
    };
    assert.equal(
      edExact.getOversizedEditableEditInfo(null, edExact.blocks[0], {
        insertStr: "B".repeat(half),
        isInlinePaste: true,
        precomputedSnap: snapExact,
      }),
      null,
      "exact 8 MiB combined replacement must not require confirmation"
    );
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test("P0 _runWithOversizedDeleteGuard cancel preserves prior undoStack and estimateDeleteIndicesBytes matches splice op", () => {
  let confirmCount = 0;
  const ed = makeEditor(
    [
      { id: "p1", type: "paragraph", content: "X".repeat(5 * 1024 * 1024) },
    ],
    {
      onConfirmOversizedDelete: () => {
        confirmCount += 1;
        return false;
      },
    }
  );
  ed.recordTextUndo("p1", "content", "X".repeat(5 * 1024 * 1024), "X".repeat(5 * 1024 * 1024) + "!");
  assert.equal(ed.undoStack.length, 1);

  const deleteBytes = ed.estimateDeleteIndicesBytes([0]);
  assert.ok(deleteBytes > MAX_HISTORY_BYTES);
  let executed = false;
  ed._runWithOversizedDeleteGuard([0], () => {
    executed = true;
  }, { estimatedBytesOverride: deleteBytes, action: "delete_block" });
  assert.equal(confirmCount, 1);
  assert.equal(executed, false);
  assert.equal(ed.undoStack.length, 1, "cancel must preserve prior undoStack");
});
