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
import { editorDragMethods } from "../../ui/editor/drag.js";
import { INDENT_STEP_PX, LIST_INDENT_STEP_PX } from "../../ui/editor/helpers.js";

function createDragHarness(blocks, rowRects, { startX = 100, startY = 300, sourceIdx = 1 } = {}) {
  const rows = blocks.map((b, idx) => ({
    dataset: { idx: String(idx), id: b.id },
    classList: { remove() {}, add() {} },
    getBoundingClientRect: () => rowRects[idx],
  }));

  const dropIndicatorEl = { hidden: true, style: {} };
  const containerEl = {
    querySelectorAll(sel) {
      if (sel === ".block-row") return rows;
      return [];
    },
    getBoundingClientRect: () => ({ left: 40, width: 700, top: 0, height: 800 }),
  };

  const harness = {
    blocks,
    collapsedIds: new Set(),
    dropIndicatorEl,
    containerEl,
    pointerDrag: {
      started: true,
      blockId: blocks[sourceIdx].id,
      sourceIdx,
      isMultiGroup: false,
      dragIdxSet: new Set([sourceIdx]),
      dragIndices: [sourceIdx],
      dragCount: 1,
      startX,
      startY,
      startDepth: 0,
      insertIndex: null,
      desiredOutdent: null,
      desiredIndent: null,
    },
    computeVisibility() {
      return {
        hiddenCounts: blocks.map(() => 0),
        depths: blocks.map(() => 0),
      };
    },
    ...editorDragMethods,
  };

  return harness;
}

test("QA-11: indent-only image drag over gap below list item draws drop guide at destination gap", () => {
  for (const listType of ["bullet_list", "numbered_list"]) {
    const blocks = [
      { id: "b1", type: listType, content: "First item" },
      { id: "b2", type: "image", src: "_assets/tall.png", alt: "Tall" },
      { id: "b3", type: listType, content: "Second item" },
    ];
    const rects = [
      { top: 20, bottom: 44 },
      { top: 50, bottom: 550 },
      { top: 556, bottom: 580 },
    ];
    const h = createDragHarness(blocks, rects, { startX: 80, startY: 300, sourceIdx: 1 });

    // Drag right over the gap directly below First item (y = 47)
    h.updateDropSlot(80 + INDENT_STEP_PX, 47);

    assert.equal(h.dropIndicatorEl.hidden, false);
    assert.equal(h.pointerDrag.insertIndex, 1);
    assert.equal(h.pointerDrag.desiredIndent, 2);
    // Destination gap is (44 + 50) / 2 = 47, so top = 47 - 1.5 = 45.5 (not near image bottom 550)
    assert.equal(h.dropIndicatorEl.style.top, "45.5px");
    assert.equal(h.dropIndicatorEl.style.left, `${40 + 46 + LIST_INDENT_STEP_PX}px`);

    // Drag back left from indented state previews unindented position at same gap
    blocks[1].indent = 2;
    h.pointerDrag.startX = 80 + INDENT_STEP_PX;
    h.updateDropSlot(80, 47);
    assert.equal(h.dropIndicatorEl.hidden, false);
    assert.equal(h.pointerDrag.desiredIndent, 0);
    assert.equal(h.dropIndicatorEl.style.top, "45.5px");
    assert.equal(h.dropIndicatorEl.style.left, `${40 + 46}px`);
  }
});

test("QA-11: reordering image below a list item with existing children positions guide at destination gap", () => {
  const blocks = [
    { id: "b1", type: "bullet_list", content: "Parent" },
    { id: "b2", type: "bullet_list", content: "Existing child", indent: 2 },
    { id: "b3", type: "bullet_list", content: "Next item" },
    { id: "b4", type: "image", src: "_assets/tall.png", alt: "Tall" },
  ];
  const rects = [
    { top: 20, bottom: 44 },
    { top: 48, bottom: 72 },
    { top: 76, bottom: 100 },
    { top: 106, bottom: 606 },
  ];
  const h = createDragHarness(blocks, rects, { startX: 80, startY: 350, sourceIdx: 3 });

  // Drag into gap below Existing child (y = 74) and right into nested indent column
  h.updateDropSlot(40 + 46 + LIST_INDENT_STEP_PX, 74);
  assert.equal(h.dropIndicatorEl.hidden, false);
  assert.equal(h.pointerDrag.insertIndex, 2);
  assert.equal(h.pointerDrag.desiredIndent, 2);
  assert.equal(h.dropIndicatorEl.style.top, `${74 - 1.5}px`);
  assert.equal(h.dropIndicatorEl.style.left, `${40 + 46 + LIST_INDENT_STEP_PX}px`);
});

test("QA-11: indent-only image drag with pointer in lower half of tall 500px image anchors guide at top gap", () => {
  const blocks = [
    { id: "b1", type: "bullet_list", content: "First item" },
    { id: "b2", type: "image", src: "_assets/tall.png", alt: "Tall" },
    { id: "b3", type: "bullet_list", content: "Second item" },
  ];
  const rects = [
    { top: 20, bottom: 44 },
    { top: 50, bottom: 550 },
    { top: 556, bottom: 580 },
  ];
  const h = createDragHarness(blocks, rects, { startX: 80, startY: 300, sourceIdx: 1 });

  // Pointer is at clientY=320 (lower half of tall image, closer to bottom gap 553 than top gap 47), dragging right
  h.updateDropSlot(80 + INDENT_STEP_PX, 320);

  assert.equal(h.dropIndicatorEl.hidden, false);
  assert.equal(h.pointerDrag.insertIndex, 1);
  assert.equal(h.pointerDrag.desiredIndent, 2);
  // Indicator stays anchored at insertIdx=1 gap (y = 47, top = 45.5px) instead of jumping to 553
  assert.equal(h.dropIndicatorEl.style.top, "45.5px");
});
