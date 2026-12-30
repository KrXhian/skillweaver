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
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { HeightFenwick, HYSTERESIS_MARGIN_PX, OVERSCAN_PX, VIRTUALIZE_THRESHOLD } from "../../ui/editor/virtualizer.js";
import { BlockEditor } from "../../ui/editor.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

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

test("Virtualization hysteresis, spacer skip, LRU row reuse with pinned block 0, and invalidation", () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  let nextId = 0;
  let spacerWrites = 0;
  function mkEl(tag) {
    let _height = "";
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      dataset: {},
      style: {
        setProperty() {},
        removeProperty() {},
        get height() { return _height; },
        set height(v) {
          spacerWrites += 1;
          _height = v;
        },
      },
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
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      contains: () => false,
    };
    return el;
  }

  const scrollEl = mkEl("div");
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

  try {
    let createCalls = 0;
    const ed = Object.create(BlockEditor.prototype);
    ed.containerEl = containerEl;
    ed.docGen = 1;
    ed._docRevision = 0;
    ed.isRendering = false;
    ed._indexById = new Map();
    ed._dirtyDomIds = new Set();
    ed._mountedRows = new Map();
    ed._virtRowPool = new Map();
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
    const lookupRef = new Set();
    ed.getPageLookup = () => lookupRef;
    ed.closeTableMenu = () => {};
    ed.closeCalloutMenu = () => {};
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
      createCalls += 1;
      const r = mkEl("div");
      r.className = "block-row";
      r.dataset = { id: b.id, idx: String(idx) };
      return r;
    };

    const blocks = Array.from({ length: 240 }, (_, i) => ({
      id: `h-${++nextId}`,
      type: "paragraph",
      content: `Paragraph ${i}`,
    }));
    ed.loadDocument(blocks, []);
    // Block 0 stays pinned via _lastFocusedBlockId
    assert.equal(ed._lastFocusedBlockId, blocks[0].id);
    const initialRow1 = ed._mountedRows.get(blocks[1].id);
    assert.ok(initialRow1);

    // 1. Small scroll safely inside hysteresis band -> 0 creates, 0 spacer writes
    const createsAfterLoad = createCalls;
    const writesAfterLoad = spacerWrites;
    const safeScroll = Math.max(10, OVERSCAN_PX - HYSTERESIS_MARGIN_PX - 30);
    scrollEl.scrollTop = safeScroll;
    ed._applyVirtWindow(false);
    assert.equal(createCalls, createsAfterLoad);
    assert.equal(spacerWrites, writesAfterLoad);

    // 2. Scroll down so early rows retire into _virtRowPool (within 40-row cap) while block 0 stays pinned
    scrollEl.scrollTop = 2600;
    ed._applyVirtWindow(false);
    assert.ok(ed._mountedRows.has(blocks[0].id)); // pinned
    assert.ok(!ed._mountedRows.has(blocks[1].id)); // retired
    assert.ok(ed._virtRowPool.has(blocks[1].id)); // pooled

    // Upper rows must still mount when scrolling back near top even with block 0 pinned
    const createsBeforeBackUp = createCalls;
    scrollEl.scrollTop = 0;
    ed._applyVirtWindow(false);
    assert.equal(ed._mountedRows.get(blocks[1].id), initialRow1);
    assert.equal(createCalls, createsBeforeBackUp);

    // 3a. Incrementing _docRevision invalidates pooled rows so stale nodes are not reused
    scrollEl.scrollTop = 2600;
    ed._applyVirtWindow(false);
    assert.ok(ed._virtRowPool.has(blocks[1].id));
    ed._docRevision += 1;
    const createsBeforeRevScroll = createCalls;
    scrollEl.scrollTop = 0;
    ed._applyVirtWindow(false);
    assert.notEqual(ed._mountedRows.get(blocks[1].id), initialRow1);
    assert.ok(createCalls > createsBeforeRevScroll);

    // 3b. Calling render() clears _virtRowPool completely
    scrollEl.scrollTop = 2600;
    ed._applyVirtWindow(false);
    assert.ok(ed._virtRowPool.size > 0);
    ed.render();
    assert.equal(ed._virtRowPool.size, 0);

    // P1: loadDocument resets scrollTop to 0 by default before computing first virtualized window
    scrollEl.scrollTop = 5000;
    const newBlocks = Array.from({ length: 220 }, (_, i) => ({
      id: `n-${i}`,
      type: "paragraph",
      content: `New ${i}`,
    }));
    ed.loadDocument(newBlocks, []);
    assert.equal(scrollEl.scrollTop, 0);
    assert.ok(ed._mountedRows.has("n-0"));
    assert.ok(!ed._mountedRows.has("n-180"));

    // Explicit scrollTop option restores saved per-note scroll position
    scrollEl.scrollHeight = 10000;
    ed.loadDocument(newBlocks, [], { scrollTop: 1200 });
    assert.equal(scrollEl.scrollTop, 1200);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.CSS = prevCss;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("P1-1 regression: passive scroll skips forced sync measure when ResizeObserver is active and guards hidden selection bar", async () => {
  const { readFileSync } = await import("node:fs");
  const editorSrc = readFileSync(new URL("../../ui/editor.js", import.meta.url), "utf8");
  const selSrc = readFileSync(new URL("../../ui/editor/selection.js", import.meta.url), "utf8");
  const cardsSrc = readFileSync(new URL("../../ui/editor/cards.js", import.meta.url), "utf8");

  assert.match(selSrc, /if \(!bar\.hidden\) bar\.hidden = true;/);
  assert.match(editorSrc, /needsMeasure\.length && \(forceFull \|\| extraPinned\?\.length \|\| !this\._virtResizeObserver\)/);
  assert.match(editorSrc, /scheduleMathCacheWarmup\(/);
  assert.match(cardsSrc, /getCachedMathHtml\(block\.content \|\| "", true\)/);
  assert.match(cardsSrc, /else if \(isKatexReady\(\) && !this\._virt\)/);
  assert.match(editorSrc, /const affectsAboveViewport =/);
});

test("Scrolling toggles is-scrolling to suppress hover storms and clears on settle, pointerdown, pointermove, or teardown", () => {
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const timers = new Map();
  let nextTimer = 1;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const classes = new Set();
    const listeners = new Map();
    const scrollEl = {
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
      clientHeight: 600,
      scrollTop: 0,
    };
    const ed = Object.create(BlockEditor.prototype);
    ed.containerEl = {
      parentElement: scrollEl,
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
      },
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    };
    ed.docGen = 1;
    ed._virtDocGen = 1;
    ed._virt = {};
    ed._virtScrollEl = null;
    ed._virtScrollRaf = null;
    ed._isScrolling = false;
    ed._scrollEndTimer = null;
    ed._scrollPointerStart = null;
    ed._virtResizeObserver = null;
    ed._mountedRows = new Map();
    ed._virtRowPool = new Map();
    ed._getVirtContainerWidth = () => 800;

    ed._ensureVirtInfra(1);
    assert.ok(listeners.has("wheel"));
    assert.ok(listeners.has("scroll"));
    assert.ok(listeners.has("pointerdown"));
    assert.ok(listeners.has("pointermove"));

    // 1. Wheel adds is-scrolling and clears after settle timer
    listeners.get("wheel")();
    assert.equal(classes.has("is-scrolling"), true);
    assert.equal(timers.size, 1);
    const firstTimer = [...timers.values()][0];
    assert.equal(firstTimer.ms, 140);
    timers.clear();
    firstTimer.fn();
    assert.equal(classes.has("is-scrolling"), false);

    // 2. Scroll adds is-scrolling; pointermove > 2px clears immediately
    listeners.get("scroll")();
    assert.equal(classes.has("is-scrolling"), true);
    listeners.get("pointermove")({ clientX: 100, clientY: 100 });
    assert.equal(classes.has("is-scrolling"), true);
    listeners.get("pointermove")({ clientX: 101, clientY: 101 });
    assert.equal(classes.has("is-scrolling"), true);
    listeners.get("pointermove")({ clientX: 104, clientY: 100 });
    assert.equal(classes.has("is-scrolling"), false);
    assert.equal(timers.size, 0);

    // 3. pointerdown clears immediately
    listeners.get("wheel")();
    assert.equal(classes.has("is-scrolling"), true);
    listeners.get("pointerdown")();
    assert.equal(classes.has("is-scrolling"), false);
    assert.equal(timers.size, 0);

    // 4. disposeVirtualizer clears scrolling state, pending timer, and listeners
    listeners.get("wheel")();
    assert.equal(classes.has("is-scrolling"), true);
    ed.disposeVirtualizer();
    assert.equal(classes.has("is-scrolling"), false);
    assert.equal(timers.size, 0);
    assert.equal(listeners.size, 0);
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("First-click and hover-scroll regressions: no pointer-events none, clone inline-code, pointermove hover", () => {
  const editorCss = fs.readFileSync(path.join(repoRoot, "ui/styles/editor.css"), "utf8");
  const mathCss = fs.readFileSync(path.join(repoRoot, "ui/styles/math.css"), "utf8");
  const mermaidCss = fs.readFileSync(path.join(repoRoot, "ui/styles/mermaid.css"), "utf8");

  // 1. .blocks-container.is-scrolling must never set pointer-events: none (preserves first click after wheel).
  const scrollingRules = [...editorCss.matchAll(/\.blocks-container\.is-scrolling\s*\{([^}]*)\}/g)];
  for (const m of scrollingRules) {
    assert.doesNotMatch(m[1], /pointer-events\s*:\s*none/);
  }
  assert.match(editorCss, /\.blocks-container\.is-scrolling\s+\.fm-row/);
  assert.match(editorCss, /\.blocks-container\.is-scrolling\s+\.fm-row-delete/);
  assert.match(editorCss, /\.blocks-container\.is-scrolling\s+\.table-expand-btn/);

  // 2. Scroll-churning container :hover rules use .is-hovered driven by pointermove.
  assert.match(editorCss, /\.block-row\.is-hovered\s+\.block-gutter/);
  assert.match(editorCss, /\.fm-row\.is-hovered\s*\{|\n\.fm-row\.is-hovered,/);
  assert.match(editorCss, /\.fm-row\.is-hovered\s+\.fm-row-delete/);
  assert.match(editorCss, /\.block-image-frame\.is-hovered\s+\.image-actions-bar/);
  assert.match(editorCss, /\.table-cell\.is-hovered\s+\.table-col-handle/);
  assert.match(editorCss, /tr\.is-hovered\s+\.table-row-handle/);
  assert.match(editorCss, /\.block-table-wrap\.is-hovered\s+\.table-expand-btn/);
  assert.match(mathCss, /\.block-math-card\.is-hovered\s*\{/);
  assert.match(mathCss, /\.sw-inline-math\.is-hovered\s*\{/);
  assert.match(mermaidCss, /\.block-mermaid-card\.is-hovered\s*\{/);

  // 3. .inline-code uses box-decoration-break: clone to avoid Dawn saveLayer shader stalls.
  const inlineCodeRule = editorCss.match(/\.inline-code\s*\{([^}]*)\}/);
  assert.ok(inlineCodeRule, "Missing .inline-code rule");
  assert.match(inlineCodeRule[1], /-webkit-box-decoration-break:\s*clone;/);
  assert.match(inlineCodeRule[1], /box-decoration-break:\s*clone;/);

  // 4. _markScrolling adds is-scrolling BEFORE removing .is-hovered, and pointermove > 2px re-engages hover.
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const timers = new Map();
  let nextTimer = 1;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimer++;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const order = [];
    const makeEl = (tag, matched = {}) => {
      const cls = new Set();
      return {
        tag,
        classList: {
          add(c) { cls.add(c); order.push(`+${tag}.${c}`); },
          remove(c) { cls.delete(c); order.push(`-${tag}.${c}`); },
          has(c) { return cls.has(c); },
        },
        closest(sel) { return matched[sel] || null; },
      };
    };
    const row = makeEl("row");
    const fmRow = makeEl("fmRow");
    const target = makeEl("target", { ".block-row": row, ".fm-row": fmRow });
    const containerClasses = new Set();
    const scrollListeners = new Map();
    const scrollEl = {
      addEventListener(type, fn) { scrollListeners.set(type, fn); },
      removeEventListener(type, fn) { if (scrollListeners.get(type) === fn) scrollListeners.delete(type); },
      clientHeight: 600,
      scrollTop: 0,
    };
    const ed = Object.create(BlockEditor.prototype);
    ed.containerEl = {
      parentElement: scrollEl,
      contains: () => true,
      classList: {
        add(c) { containerClasses.add(c); order.push(`+container.${c}`); },
        remove(c) { containerClasses.delete(c); order.push(`-container.${c}`); },
      },
      getBoundingClientRect: () => ({ width: 800, height: 600 }),
    };
    ed.docGen = 1;
    ed._virtDocGen = 1;
    ed._virt = {};
    ed._virtScrollEl = null;
    ed._virtScrollRaf = null;
    ed._isScrolling = false;
    ed._scrollEndTimer = null;
    ed._scrollPointerStart = null;
    ed._hoveredEls = new Set();
    ed._virtResizeObserver = null;
    ed._mountedRows = new Map();
    ed._virtRowPool = new Map();
    ed._getVirtContainerWidth = () => 800;
    ed._ensureVirtInfra(1);

    // Hover sets .is-hovered on row and fmRow.
    ed._updateHoverTarget(target);
    assert.equal(row.classList.has("is-hovered"), true);
    assert.equal(fmRow.classList.has("is-hovered"), true);

    // Wheel adds is-scrolling BEFORE removing .is-hovered (prevents transition flicker).
    order.length = 0;
    scrollListeners.get("wheel")();
    assert.equal(order[0], "+container.is-scrolling");
    assert.equal(row.classList.has("is-hovered"), false);
    assert.equal(fmRow.classList.has("is-hovered"), false);

    // Pointer click (pointerdown) while scrolling clears scrolling state cleanly.
    scrollListeners.get("pointerdown")();
    assert.equal(containerClasses.has("is-scrolling"), false);

    // Moving pointer > 2px during scroll clears is-scrolling and immediately updates hover target.
    scrollListeners.get("wheel")();
    assert.equal(containerClasses.has("is-scrolling"), true);
    scrollListeners.get("pointermove")({ clientX: 50, clientY: 50, target });
    scrollListeners.get("pointermove")({ clientX: 55, clientY: 50, target });
    assert.equal(containerClasses.has("is-scrolling"), false);
    assert.equal(row.classList.has("is-hovered"), true);
    assert.equal(fmRow.classList.has("is-hovered"), true);

    // disposeVirtualizer clears hovered elements.
    ed.disposeVirtualizer();
    assert.equal(row.classList.has("is-hovered"), false);
    assert.equal(fmRow.classList.has("is-hovered"), false);
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});
