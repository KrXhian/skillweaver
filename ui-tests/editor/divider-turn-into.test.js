import assert from "node:assert/strict";
import test from "node:test";
import { editorSlashMethods } from "../../ui/editor/slash.js";

function makeEditor(blocks) {
  const undoStack = [];
  const editor = {
    ...editorSlashMethods,
    blocks: blocks.map((b) => ({ ...b })),
    collapsedIds: new Set(),
    collapsedFrontmatterIds: new Set(),
    rawFrontmatterIds: new Set(),
    editingMathIds: new Set(),
    dirtyCalls: 0,
    syncAllEditableFromDom() {},
    render() {},
    onDirty() {
      this.dirtyCalls += 1;
    },
    withBlockUndo(id, fn) {
      const snap = structuredClone(this.blocks);
      fn();
      undoStack.push(snap);
    },
    withSpliceUndo(index, count, fn) {
      const snap = structuredClone(this.blocks);
      fn();
      undoStack.push(snap);
    },
    undo() {
      if (!undoStack.length) return false;
      this.blocks = undoStack.pop();
      return true;
    },
  };
  return editor;
}

test("F9: turning a paragraph with text into a divider keeps the text and adds a divider below in one undo", () => {
  const ed = makeEditor([
    { id: "b1", type: "paragraph", content: "beta paragraph" },
    { id: "b2", type: "paragraph", content: "next" },
  ]);
  ed.turnBlockInto(0, "divider");
  assert.equal(ed.blocks.length, 3);
  assert.equal(ed.blocks[0].type, "paragraph");
  assert.equal(ed.blocks[0].content, "beta paragraph");
  assert.equal(ed.blocks[1].type, "divider");
  assert.equal(ed.blocks[2].content, "next");
  assert.equal(ed.dirtyCalls, 1);

  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks.length, 2);
  assert.equal(ed.blocks[0].content, "beta paragraph");
  assert.equal(ed.blocks[1].content, "next");
});

test("F9: turning an empty paragraph into a divider replaces it in place", () => {
  const ed = makeEditor([{ id: "b1", type: "paragraph", content: "" }]);
  ed.turnBlockInto(0, "divider");
  assert.equal(ed.blocks.length, 1);
  assert.equal(ed.blocks[0].type, "divider");
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].type, "paragraph");
});
