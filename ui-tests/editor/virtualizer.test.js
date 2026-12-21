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
import { HeightFenwick, VIRTUALIZE_THRESHOLD } from "../../ui/editor/virtualizer.js";
import { BlockEditor } from "../../ui/editor.js";

test("E3: HeightFenwick at N=10,000 uses exact 90,004 bytes and supports fractional + Float64 overflow promotion", () => {
  const f = new HeightFenwick(10000);
  assert.equal(f.byteLength, 90004);
  const heights = new Array(10000).fill(33.25);
  f.build(heights);
  assert.equal(f.prefixSum(100), 3325);
  assert.equal(f.totalHeight(), 332500);
  assert.equal(f.findRowAtOffset(0), 0);
  assert.equal(f.findRowAtOffset(33.25), 1);
  assert.equal(f.findRowAtOffset(332499.9), 9999);
  assert.equal(f.findRowAtOffset(332500), -1);

  // Fractional single-height update
  assert.equal(f.setHeight(10, 41.5), true);
  assert.equal(f.prefixSum(11) - f.prefixSum(10), 41.5);

  // Overflow promotion to Float64Array on huge cumulative scaled sums (>1.5e9 scaled)
  const big = new HeightFenwick(20);
  big.build(new Array(20).fill(100));
  assert.ok(big.bit instanceof Int32Array);
  big.setHeight(0, 120000000); // *16 = 1.92e9 -> promotes Float64Array
  assert.ok(big.bit instanceof Float64Array);
  assert.equal(big.prefixSum(1), 120000000);
  assert.equal(big.findRowAtOffset(120000000), 1);
});

test("E3: HeightFenwick skips zero-height hidden runs, handles empty and all-hidden ranges", () => {
  const empty = new HeightFenwick(0);
  assert.equal(empty.totalHeight(), 0);
  assert.equal(empty.findRowAtOffset(0), -1);
  assert.equal(empty.computeWindow(0, 600).mountedIndices.length, 0);

  const f = new HeightFenwick(6);
  // Rows: 0(vis=30), 1(hidden=30), 2(hidden=30), 3(vis=40), 4(hidden=50), 5(vis=20)
  f.build([30, 30, 30, 40, 50, 20], [true, false, false, true, false, true]);
  assert.equal(f.totalHeight(), 90);
  assert.equal(f.findRowAtOffset(0), 0);
  assert.equal(f.findRowAtOffset(29.9), 0);
  assert.equal(f.findRowAtOffset(30), 3); // Exact boundary skips hidden 1 & 2 -> lands on 3
  assert.equal(f.findRowAtOffset(70), 5); // Exact boundary skips hidden 4 -> lands on 5
  assert.equal(f.findRowAtOffset(90), -1);

  // Hide all rows
  f.setVisible(0, false);
  f.setVisible(3, false);
  f.setVisible(5, false);
  assert.equal(f.totalHeight(), 0);
  assert.equal(f.findRowAtOffset(0), -1);
  assert.equal(f.computeWindow(0, 500).mountedIndices.length, 0);

  // Unfold row 3 -> height restored
  f.setVisible(3, true);
  assert.equal(f.totalHeight(), 40);
  assert.equal(f.findRowAtOffset(0), 3);
});

test("E3: computeWindow pins out-of-view focus/composing rows separately without mounting intervening gap", () => {
  const f = new HeightFenwick(1000);
  f.build(new Array(1000).fill(30));
  const win = f.computeWindow(15000, 300, 150, [2, 995]);
  // Viewport+overscan around row ~500, plus pinned 2 and 995 without mounting rows 3..490 or 520..994
  assert.ok(win.mountedIndices.includes(2));
  assert.ok(win.mountedIndices.includes(995));
  assert.ok(!win.mountedIndices.includes(100));
  assert.ok(!win.mountedIndices.includes(800));
  assert.ok(win.gaps.length >= 2);
  assert.ok(win.mountedIndices.length < 40);
});

test("E3: BlockEditor crosses 150 <-> 151 threshold cleanly and disposes virtualizer on switch", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const scrollParentListeners = new Map();
  let nextId = 0;
  function mkEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      dataset: {},
      style: { setProperty() {}, removeProperty() {}, height: "" },
      children: [],
      childNodes: [],
      parentNode: null,
      scrollTop: 0,
      clientHeight: 600,
      offsetHeight: 34,
      attributes: {},
      classList: {
        _s: new Set(),
        add(...c) { c.forEach((x) => this._s.add(x)); },
        remove(...c) { c.forEach((x) => this._s.delete(x)); },
        toggle(c, f) { if (f) this._s.add(c); else this._s.delete(c); },
        contains(c) { return this._s.has(c); },
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      appendChild(ch) {
        if (ch.tagName === "#FRAG") {
          for (const c of ch.children) this.appendChild(c);
          return ch;
        }
        ch.parentNode = this;
        this.children.push(ch);
        return ch;
      },
      insertBefore(n, ref) {
        const idx = this.children.indexOf(n);
        if (idx !== -1) this.children.splice(idx, 1);
        const rIdx = ref ? this.children.indexOf(ref) : -1;
        n.parentNode = this;
        if (rIdx === -1) this.children.push(n);
        else this.children.splice(rIdx, 0, n);
        return n;
      },
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i !== -1) this.parentNode.children.splice(i, 1);
        }
      },
      set innerHTML(v) { if (!v) this.children = []; },
      get innerHTML() { return ""; },
      closest: (s) => (s === ".editor-scroll" ? scrollEl : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(t, fn) {
        if (el === scrollEl) scrollParentListeners.set(t, fn);
      },
      removeEventListener(t, fn) {
        if (el === scrollEl && scrollParentListeners.get(t) === fn) scrollParentListeners.delete(t);
      },
      focus() {},
      contains: () => false,
    };
    return el;
  }

  const scrollEl = mkEl("div");
  const containerEl = mkEl("div");
  containerEl.parentNode = scrollEl;
  let queuedRaf = [];

  globalThis.CSS = { escape: (s) => s };
  globalThis.requestAnimationFrame = (fn) => { queuedRaf.push(fn); return queuedRaf.length; };
  globalThis.cancelAnimationFrame = () => { queuedRaf = []; };
  globalThis.document = {
    activeElement: null,
    createElement: mkEl,
    createDocumentFragment: () => mkEl("#FRAG"),
    createRange: () => ({ selectNodeContents() {}, setStart() {}, collapse() {} }),
  };
  globalThis.window = { getSelection: () => null };

  try {
    const ed = Object.create(BlockEditor.prototype);
    ed.containerEl = containerEl;
    ed.docGen = 1;
    ed._docRevision = 0;
    ed.isRendering = false;
    ed._indexById = new Map();
    ed._dirtyDomIds = new Set();
    ed._mountedRows = new Map();
    ed._measuredHeights = new Map();
    ed._virtGapSpacers = [];
    ed.collapsedIds = new Set();
    ed.collapsedFrontmatterIds = new Set();
    ed.rawFrontmatterIds = new Set();
    ed.selectedBlockIds = new Set();
    ed.autoDetectedCodeIds = new Set();
    ed.editingMathIds = new Set();
    ed.editingMermaidIds = new Set();
    ed.undoStack = [];
    ed.redoStack = [];
    ed.getPages = () => [];
    ed.getPageLookup = () => new Set();
    ed.closeTableMenu = () => {};
    ed.scheduleFormatBarSync = () => {};
    ed.syncSelectedClasses = () => {};
    ed.cleanupPointerDrag = () => {};
    ed.cleanupTableResizeDrag = () => {};
    ed.cleanupTableColResize = () => {};
    ed.closeSlashMenu = () => {};
    ed.closeBlockMenu = () => {};
    ed.closeColorPopover = () => {};
    ed.closeFormatPopover = () => {};
    ed.closeMathPopover = () => {};
    ed.closeInlineAi = () => {};
    ed.linkAutocomplete = { close() {} };
    ed.hideSelectionToolbar = () => {};
    ed.cleanupMarquee = () => {};
    ed.notifyBlockSelectionChange = () => {};
    ed.updateBlockSelectionBar = () => {};
    ed.onCollapseChange = () => {};
    ed.onImagesRemoved = () => {};
    ed.onImagesRestored = () => {};
    ed.createBlockRow = (b, idx) => {
      const r = mkEl("div");
      r.className = "block-row";
      r.dataset = { id: b.id, idx: String(idx) };
      return r;
    };

    const mkBlocks = (n) =>
      Array.from({ length: n }, (_, i) => ({ id: `blk-${++nextId}`, type: "paragraph", content: `Line ${i}` }));

    // <= 150 uses native path and allocates NO height tree
    ed.loadDocument(mkBlocks(VIRTUALIZE_THRESHOLD), []);
    assert.equal(ed._virt, null);
    assert.equal(ed._mountedRows.size, 150);

    // 151 activates virtualizer and mounts bounded viewport
    ed.blocks.push({ id: "blk-151", type: "paragraph", content: "Cross threshold" });
    ed.render("blk-151", "end");
    assert.ok(ed._virt instanceof HeightFenwick);
    assert.ok(ed._mountedRows.size < 100);
    assert.ok(ed._mountedRows.has("blk-151"));
    assert.ok(scrollParentListeners.has("scroll"));

    // Dropping 151 -> 150 tears down virtualizer and restores full DOM without orphan listener
    ed.blocks.pop();
    ed.render(ed.blocks[0].id, "start");
    assert.equal(ed._virt, null);
    assert.equal(ed._mountedRows.size, 150);
    assert.equal(scrollParentListeners.has("scroll"), false);

    // Old-gen scroll callback ignored after doc switch
    ed.loadDocument(mkBlocks(200), []);
    assert.ok(ed._virt !== null);
    const oldScrollCb = scrollParentListeners.get("scroll");
    ed.disposeVirtualizer();
    assert.equal(ed._virt, null);
    assert.equal(scrollParentListeners.has("scroll"), false);
    oldScrollCb?.();
    assert.equal(queuedRaf.length, 0);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.CSS = prevCss;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});
