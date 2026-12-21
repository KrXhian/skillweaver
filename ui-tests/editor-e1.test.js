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
  try {
    let text = "hello";
    const wrapper = { className: "", spellcheck: false, setAttribute() {}, textContent: "" };
    const editable = {
      nodeType: 1,
      classList: { contains: (c) => c === "block-editable" },
      closest: (s) => (s === ".block-editable, .table-cell-editable" || s === ".block-editable" ? editable : s === ".block-row" ? { dataset: { id: "b1" } } : null),
      contains: () => true,
      textContent: text,
      childNodes: [{ nodeType: 3, nodeValue: text, textContent: text }],
    };
    const range = {
      collapsed: false,
      startContainer: editable,
      endContainer: editable,
      commonAncestorContainer: editable,
      toString: () => "hello",
      deleteContents() {},
      insertNode() {
        editable.childNodes = [
          {
            nodeType: 1,
            tagName: "STRONG",
            classList: { contains: () => false },
            dataset: {},
            getAttribute: () => null,
            childNodes: [{ nodeType: 3, nodeValue: "hello", textContent: "hello" }],
          },
        ];
      },
    };
    globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
    globalThis.document = { createElement: () => wrapper, createRange: () => ({ selectNodeContents() {} }) };
    globalThis.window = {
      getSelection: () => ({
        rangeCount: 1,
        isCollapsed: false,
        getRangeAt: () => range,
        removeAllRanges() {},
        addRange() {},
      }),
    };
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

    ed.toggleInlineTag("STRONG");
    assert.equal(ed.blocks[0].content, "**hello**");
    assert.equal(dirtyMeta.blockId, "b1");
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.Node = prevNode;
  }
});
