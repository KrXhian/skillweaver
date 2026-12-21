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
import { EditorFindController } from "../ui/editor/find.js";
import { HeightFenwick } from "../ui/editor/virtualizer.js";

function setupEnv() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  function mkEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      dataset: {},
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; },
        height: "",
      },
      children: [],
      childNodes: [],
      parentNode: null,
      scrollTop: 0,
      clientHeight: 300,
      offsetHeight: 34,
      attributes: {},
      hidden: false,
      focusCalls: 0,
      classList: {
        _s: new Set(),
        add(...c) { c.forEach((x) => this._s.add(x)); el.className = Array.from(this._s).join(" "); },
        remove(...c) { c.forEach((x) => this._s.delete(x)); el.className = Array.from(this._s).join(" "); },
        toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this.add(c); else this.remove(c); },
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
        const i = this.children.indexOf(n);
        if (i !== -1) this.children.splice(i, 1);
        const r = ref ? this.children.indexOf(ref) : -1;
        n.parentNode = this;
        if (r === -1) this.children.push(n);
        else this.children.splice(r, 0, n);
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
      addEventListener() {},
      removeEventListener() {},
      focus() { this.focusCalls += 1; },
      select() {},
      contains: () => false,
    };
    return el;
  }

  const scrollEl = mkEl("div");
  scrollEl.className = "editor-scroll";
  const containerEl = mkEl("div");
  containerEl.parentNode = scrollEl;

  globalThis.CSS = { escape: (s) => s };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.document = {
    activeElement: null,
    createElement: mkEl,
    createDocumentFragment: () => mkEl("#FRAG"),
    createRange: () => ({ selectNodeContents() {}, setStart() {}, collapse() {} }),
  };
  globalThis.window = { getSelection: () => null };

  const ed = Object.create(BlockEditor.prototype);
  ed.containerEl = containerEl;
  ed.docGen = 1;
  ed._docRevision = 0;
  ed.isRendering = false;
  ed._isComposing = false;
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
  ed.getCollapsedIndices = () => [];
  ed.onImagesRemoved = () => {};
  ed.onImagesRestored = () => {};
  ed.createBlockRow = (b, idx, _hc, depth, _lk, numberedSeq) => {
    const r = mkEl("div");
    r.className = "block-row";
    r.dataset = { id: b.id, idx: String(idx), depth: String(depth), indent: String(b.indent || 0), seq: String(numberedSeq) };
    return r;
  };

  return {
    ed,
    scrollEl,
    mkEl,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.CSS = prevCss;
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCaf;
    },
  };
}

test("E4: EditorFindController searches unmounted/folded blocks and reveals + wraps cleanly", () => {
  const { ed, mkEl, restore } = setupEnv();
  try {
    const blocks = [];
    for (let i = 0; i < 240; i++) {
      if (i === 200) {
        blocks.push({ id: "h200", type: "heading", level: 2, content: "Section Target" });
      } else if (i === 210) {
        blocks.push({ id: "b210", type: "paragraph", content: "needle in folded paragraph" });
      } else if (i === 230) {
        blocks.push({ id: "t230", type: "table", rows: [["Col"], ["needle in table"]] });
      } else {
        blocks.push({ id: `p${i}`, type: "paragraph", content: `Ordinary row ${i}` });
      }
    }
    ed.loadDocument(blocks, [200]); // Collapse heading at 200 (hides 210 and 230)
    assert.ok(ed._virt instanceof HeightFenwick);
    assert.equal(ed._mountedRows.has("b210"), false);

    const barEl = mkEl("div");
    const countEl = mkEl("span");
    const find = new EditorFindController(ed, { barEl, countEl });
    find.setQuery("needle");
    assert.equal(find.matches.length, 2);
    assert.equal(find.matches[0].blockId, "b210");
    assert.equal(find.matches[1].blockId, "t230");
    assert.equal(countEl.textContent, "1 / 2");

    // Revealing folded/unmounted match at 210 unfolds h200 and mounts b210
    assert.equal(ed.collapsedIds.has("h200"), false);
    assert.equal(ed._mountedRows.has("b210"), true);

    // Next wraps around after last match
    find.next();
    assert.equal(countEl.textContent, "2 / 2");
    assert.equal(ed._mountedRows.has("t230"), true);
    find.next();
    assert.equal(countEl.textContent, "1 / 2");
    find.prev();
    assert.equal(countEl.textContent, "2 / 2");

    // IME composition protection: revealBlock does not steal focus when _isComposing is true
    let focusedCalled = false;
    ed.focusBlock = () => { focusedCalled = true; };
    ed._isComposing = true;
    ed.revealBlock(10, { focus: true });
    assert.equal(focusedCalled, false);
  } finally {
    restore();
  }
});

test("E4: Multi-viewport Shift+Click selection persists across unmounted blocks and restores on remount", () => {
  const { ed, scrollEl, restore } = setupEnv();
  try {
    const blocks = Array.from({ length: 220 }, (_, i) => ({
      id: `b-${i}`,
      type: "paragraph",
      content: `Row ${i}`,
    }));
    ed.loadDocument(blocks, []);

    // Fast path: syncSelectedClasses returns without touching rows when nothing is selected
    let queried = false;
    ed.containerEl.querySelectorAll = () => { queried = true; return []; };
    ed.syncSelectedClasses();
    assert.equal(queried, false);

    // Shift+Click from mounted row 2 to row 180 (unmounted across viewports)
    ed.toggleBlockSelection("b-2", false);
    ed.toggleBlockSelection("b-180", true);
    assert.equal(ed.selectedBlockIds.size, 179);
    assert.ok(ed.selectedBlockIds.has("b-2"));
    assert.ok(ed.selectedBlockIds.has("b-100"));
    assert.ok(ed.selectedBlockIds.has("b-180"));

    // Scroll to row 100 -> remounts b-100 with .block-selected class restored
    scrollEl.scrollTop = ed._virt.prefixSum(100);
    ed._applyVirtWindow();
    const row100 = ed._getMountedRow("b-100");
    assert.ok(row100);
    assert.equal(row100.classList.contains("block-selected"), true);
  } finally {
    restore();
  }
});

test("E4: Model-based numberedSeq preserves explicit starts, gaps, and nesting across full document", () => {
  const { ed, restore } = setupEnv();
  try {
    const blocks = [];
    for (let i = 0; i < 160; i++) {
      blocks.push({ id: `p${i}`, type: "paragraph", content: `Filler ${i}` });
    }
    blocks[155] = { id: "n1", type: "numbered_list", start: 5, indent: 0, content: "Five" };
    blocks[156] = { id: "n2", type: "numbered_list", indent: 2, content: "Nested 1" };
    blocks[157] = { id: "n3", type: "numbered_list", indent: 2, content: "Nested 2" };
    blocks[158] = { id: "n4", type: "numbered_list", indent: 0, content: "Six" };
    ed.loadDocument(blocks, []);
    const seq = ed._visCache.numberedSeq;
    assert.equal(seq[155], 5);
    assert.equal(seq[156], 1);
    assert.equal(seq[157], 2);
    assert.equal(seq[158], 6);
  } finally {
    restore();
  }
});
