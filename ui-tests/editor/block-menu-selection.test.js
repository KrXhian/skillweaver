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
import { editorSelectionMethods } from "../../ui/editor/selection.js";

function makeClassList() {
  const set = new Set();
  return {
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) { set.delete(name); return false; }
        set.add(name); return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) { return set.has(name); },
  };
}

function makeRow(block, depth = 0) {
  return {
    dataset: { id: block.id, depth: String(depth), indent: "0" },
    classList: makeClassList(),
    style: {
      setProperty() {},
      removeProperty() {},
    },
  };
}

function makeEditor(blocks, depths = blocks.map(() => 0)) {
  const rows = blocks.map((b, i) => makeRow(b, depths[i]));
  const el = {
    hidden: true,
    innerHTML: "",
    style: {},
    getBoundingClientRect: () => ({ width: 200, height: 220 }),
    querySelectorAll: () => [],
  };
  globalThis.window = globalThis.window || { innerWidth: 1280, innerHeight: 800 };
  const editor = {
    blocks,
    collapsedIds: new Set(),
    selectedBlockIds: new Set(),
    lastSelectedBlockId: null,
    menuTargetBlockId: null,
    _menuAutoSelected: false,
    _hasHighlightedRows: false,
    blockMenuEl: el,
    colorPopoverEl: { hidden: true },
    containerEl: {
      classList: makeClassList(),
      querySelectorAll: () => rows,
    },
    _mountedRows: new Map(rows.map((r) => [r.dataset.id, r])),
    syncAllEditableFromDom() {},
    indexOfBlockId(id) { return this.blocks.findIndex((b) => b.id === id); },
    computeVisibility() { return { depths, hiddenCounts: blocks.map(() => 0) }; },
    closeColorPopover() {},
    getSelectedBlocksForAi() { return []; },
    updateBlockSelectionBar() {},
    scheduleFormatBarSync() {},
    ...editorSelectionMethods,
  };
  return { editor, rows };
}

test("F11: opening and closing block menu on a single paragraph clears highlight completely", () => {
  const { editor, rows } = makeEditor([
    { id: "b-1", type: "paragraph", content: "alpha" },
    { id: "b-2", type: "paragraph", content: "beta" },
  ]);

  editor.openBlockMenu("b-2", 100, 100);
  assert.equal(rows[1].classList.contains("block-selected"), true);

  editor.closeBlockMenu();
  assert.equal(editor.menuTargetBlockId, null);
  assert.equal(rows[1].classList.contains("block-selected"), false);
  assert.equal(editor.selectedBlockIds.size, 0);
});

test("F11: closing block menu clears auto-selected heading subtree", () => {
  const { editor, rows } = makeEditor(
    [
      { id: "h-1", type: "heading", level: 1, content: "Title" },
      { id: "p-1", type: "paragraph", content: "Child" },
    ],
    [0, 1]
  );

  editor.openBlockMenu("h-1", 100, 100);
  assert.equal(editor.selectedBlockIds.size, 2);
  assert.equal(rows[0].classList.contains("block-selected"), true);
  assert.equal(rows[1].classList.contains("block-selected"), true);

  editor.closeBlockMenu();
  assert.equal(editor.selectedBlockIds.size, 0);
  assert.equal(rows[0].classList.contains("block-selected"), false);
  assert.equal(rows[1].classList.contains("block-selected"), false);
});

test("F11: closing block menu preserves intentional multi-block selection", () => {
  const { editor, rows } = makeEditor([
    { id: "b-1", type: "paragraph", content: "one" },
    { id: "b-2", type: "paragraph", content: "two" },
    { id: "b-3", type: "paragraph", content: "three" },
  ]);

  editor.selectedBlockIds = new Set(["b-1", "b-2"]);
  editor.lastSelectedBlockId = "b-2";
  editor.syncSelectedClasses();

  editor.openBlockMenu("b-2", 100, 100);
  editor.closeBlockMenu();

  assert.deepEqual(Array.from(editor.selectedBlockIds), ["b-1", "b-2"]);
  assert.equal(rows[0].classList.contains("block-selected"), true);
  assert.equal(rows[1].classList.contains("block-selected"), true);
  assert.equal(rows[2].classList.contains("block-selected"), false);
});
