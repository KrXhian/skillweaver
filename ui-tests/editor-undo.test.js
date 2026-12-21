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

test("QA-19a: updateMathCard and non-structural math toggles swap only the active card", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevCss = globalThis.CSS;
  const prevRaf = globalThis.requestAnimationFrame;

  const mockState = {
    activeElement: null,
    rafQueue: [],
  };
  const flushRaf = () => {
    while (mockState.rafQueue.length > 0) {
      const fn = mockState.rafQueue.shift();
      fn(16);
    }
  };

  function makeClassList(el) {
    const tokens = () => new Set(String(el.className || "").split(/\s+/).filter(Boolean));
    return {
      add(...cls) {
        const set = tokens();
        for (const c of cls) set.add(c);
        el.className = Array.from(set).join(" ");
      },
      remove(...cls) {
        const set = tokens();
        for (const c of cls) set.delete(c);
        el.className = Array.from(set).join(" ");
      },
      contains(c) {
        return tokens().has(c);
      },
    };
  }

  function matchesSelector(el, sel) {
    if (!el) return false;
    if (sel.startsWith(".block-row[data-id=")) {
      const m = sel.match(/data-id="([^"]*)"/);
      return el.classList.contains("block-row") && m && el.dataset.id === m[1];
    }
    if (sel.includes(".math-card-display[data-latex]")) {
      return (
        el.classList.contains("math-card-display") &&
        el.dataset.latex !== undefined &&
        el.dataset.mathRendered === undefined
      );
    }
    if (sel.startsWith(".")) {
      return el.classList.contains(sel.slice(1));
    }
    return false;
  }

  function makeEl(tagName = "div") {
    const listeners = new Map();
    const el = {
      tagName: String(tagName).toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      _isRoot: false,
      tabIndex: -1,
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
      scrollTop: 0,
      scrollLeft: 0,
      scrollHeight: 48,
      _rect: null,
      getBoundingClientRect() {
        return typeof el._rect === "function" ? el._rect() : el._rect || { top: 200, bottom: 260, height: 60 };
      },
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur._isRoot) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      classList: null,
      setAttribute(name, val) {
        if (name === "class") el.className = String(val);
      },
      appendChild(child) {
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      replaceWith(nextEl) {
        if (!el.parentNode) return;
        const p = el.parentNode;
        const idx = p.children.indexOf(el);
        if (idx !== -1) {
          p.children[idx] = nextEl;
          nextEl.parentNode = p;
          el.parentNode = null;
        }
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        for (const c of el.children) {
          if (matchesSelector(c, sel)) return c;
          const nested = c.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      },
      focus() {
        mockState.activeElement = el;
      },
      setSelectionRange(s, e) {
        el.selectionStart = s;
        el.selectionEnd = e;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(type, extra = {}) {
        const evt = {
          type,
          preventDefaultCalled: false,
          stopPropagationCalled: false,
          preventDefault() {
            this.preventDefaultCalled = true;
          },
          stopPropagation() {
            this.stopPropagationCalled = true;
          },
          ...extra,
        };
        for (const fn of listeners.get(type) || []) {
          fn(evt);
        }
        return evt;
      },
    };
    el.classList = makeClassList(el);
    return el;
  }

  try {
    globalThis.CSS = { escape: (s) => String(s) };
    globalThis.requestAnimationFrame = (fn) => {
      mockState.rafQueue.push(fn);
      return mockState.rafQueue.length;
    };
    globalThis.window = {
      katex: {
        renderToString: (latex) => `<span class="katex">${latex}</span>`,
      },
    };
    globalThis.document = {
      get activeElement() {
        return mockState.activeElement;
      },
      body: makeEl("body"),
      createElement: (tag) => makeEl(tag),
    };
    globalThis.document.body._isRoot = true;

    const scrollEl = makeEl("div");
    scrollEl.className = "editor-scroll";
    scrollEl.scrollTop = 420;
    scrollEl.scrollLeft = 12;
    scrollEl._rect = { top: 0, bottom: 709, height: 709 };
    globalThis.document.body.appendChild(scrollEl);

    const containerEl = makeEl("div");
    containerEl.className = "blocks-container";
    scrollEl.appendChild(containerEl);

    let fullRenderCalls = 0;
    let dirtyCalls = 0;
    let undoSnaps = 0;
    let syncBarCalls = 0;

    const makeEditorHarness = () => {
      const ed = Object.create(BlockEditor.prototype);
      ed.containerEl = containerEl;
      ed.blocks = [
        { id: "p0", type: "paragraph", content: "before" },
        { id: "m1", type: "math", content: "x^2 + y^2 = z^2" },
        { id: "p2", type: "paragraph", content: "after" },
      ];
      ed.editingMathIds = new Set();
      ed.selectedBlockIds = new Set();
      ed.menuTargetBlockId = null;
      ed.docGen = 1;
      ed.isRendering = false;
      ed.createMathCard = BlockEditor.prototype.createMathCard;
      ed.flushPendingRender = () => {};
      ed.syncSelectedClasses = () => {};
      ed.scheduleFormatBarSync = () => {
        syncBarCalls += 1;
      };
      ed.onDirty = () => {
        dirtyCalls += 1;
      };
      ed.pushUndoSnapshot = () => {
        undoSnaps += 1;
      };
      ed.findPreviousVisibleBlock = (idx) => (idx > 0 ? ed.blocks[idx - 1] : null);
      ed.findNextVisibleBlock = (idx) =>
        idx + 1 < ed.blocks.length ? ed.blocks[idx + 1] : null;
      ed.render = () => {
        fullRenderCalls += 1;
      };
      ed.focusBlock = (blockId, caretMode = "end") => {
        const row = containerEl.querySelector(`.block-row[data-id="${blockId}"]`);
        if (!row) return;
        const ta = row.querySelector(".math-textarea");
        if (ta) {
          ta.focus();
          const pos = caretMode === "start" ? 0 : ta.value.length;
          ta.setSelectionRange(pos, pos);
          return;
        }
        const card = row.querySelector(".block-math-card");
        if (card) {
          card.focus();
          return;
        }
        row.focus();
      };
      return ed;
    };

    const ed = makeEditorHarness();
    const row0 = makeEl("div");
    row0.className = "block-row";
    row0.dataset.id = "p0";
    const rowMath = makeEl("div");
    rowMath.className = "block-row";
    rowMath.dataset.id = "m1";
    const row2 = makeEl("div");
    row2.className = "block-row";
    row2.dataset.id = "p2";

    const initialCard = ed.createMathCard(ed.blocks[1], 1);
    rowMath.appendChild(initialCard);
    containerEl.appendChild(row0);
    containerEl.appendChild(rowMath);
    containerEl.appendChild(row2);

    // 1. Display click opens editing in place without touching sibling rows or calling render().
    initialCard.querySelector(".math-card-display").dispatchEvent("click");
    assert.equal(fullRenderCalls, 0);
    assert.equal(containerEl.children[0], row0);
    assert.equal(containerEl.children[1], rowMath);
    assert.equal(containerEl.children[2], row2);
    assert.equal(ed.editingMathIds.has("m1"), true);
    assert.equal(scrollEl.scrollTop, 420);
    assert.equal(scrollEl.scrollLeft, 12);
    const editTa = rowMath.querySelector(".math-textarea");
    assert.ok(editTa);
    assert.equal(mockState.activeElement, editTa);

    // 2. Escape closes back to display mode without dirty/undo on a no-op toggle and keeps row refs.
    editTa.dispatchEvent("keydown", { key: "Escape", defaultPrevented: false });
    assert.equal(fullRenderCalls, 0);
    assert.equal(dirtyCalls, 0);
    assert.equal(undoSnaps, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    const displayCardAfterEsc = rowMath.querySelector(".block-math-card");
    assert.equal(mockState.activeElement, displayCardAfterEsc);
    assert.equal(scrollEl.scrollTop, 420);

    // 3. Enter re-opens, ArrowUp exits and focuses previous sibling block without full render.
    displayCardAfterEsc.dispatchEvent("keydown", { key: "Enter", shiftKey: false });
    const taUp = rowMath.querySelector(".math-textarea");
    taUp.selectionStart = 0;
    taUp.selectionEnd = 0;
    taUp.dispatchEvent("keydown", { key: "ArrowUp" });
    assert.equal(fullRenderCalls, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    assert.equal(mockState.activeElement, row0);

    // 4. Edit btn opens, Done button exits, and ArrowDown navigates to next block cleanly.
    rowMath.querySelector(".math-card-btn");
    const editBtns = rowMath.querySelector(".math-card-actions").children;
    editBtns[editBtns.length - 1].dispatchEvent("click");
    const taDown = rowMath.querySelector(".math-textarea");
    taDown.selectionStart = taDown.value.length;
    taDown.selectionEnd = taDown.value.length;
    taDown.dispatchEvent("keydown", { key: "ArrowDown" });
    assert.equal(fullRenderCalls, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    assert.equal(mockState.activeElement, row2);

    // 5. Done button and Ctrl+Enter close and keep focus on the math card.
    rowMath.querySelector(".math-card-display").dispatchEvent("click");
    rowMath.querySelector(".math-done-btn").dispatchEvent("click");
    assert.equal(fullRenderCalls, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    assert.equal(mockState.activeElement, rowMath.querySelector(".block-math-card"));

    rowMath.querySelector(".math-card-display").dispatchEvent("click");
    rowMath.querySelector(".math-textarea").dispatchEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      shiftKey: false,
      defaultPrevented: false,
    });
    assert.equal(fullRenderCalls, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    assert.equal(mockState.activeElement, rowMath.querySelector(".block-math-card"));

    // 6. Delayed blur on external focus updates only the card and does NOT steal focus back.
    rowMath.querySelector(".math-card-display").dispatchEvent("click");
    const taBlur = rowMath.querySelector(".math-textarea");
    mockState.activeElement = row2;
    taBlur.dispatchEvent("blur");
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(fullRenderCalls, 0);
    assert.equal(ed.editingMathIds.has("m1"), false);
    assert.equal(mockState.activeElement, row2);

    // 7. Document switch while blur timer is pending aborts safely without touching new doc.
    rowMath.querySelector(".math-card-display").dispatchEvent("click");
    const taStaleBlur = rowMath.querySelector(".math-textarea");
    mockState.activeElement = row0;
    taStaleBlur.dispatchEvent("blur");
    ed.docGen += 1;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(ed.editingMathIds.has("m1"), true);
    assert.equal(mockState.activeElement, row0);

    // 8. Missing DOM row safely falls back to full render().
    ed.updateMathCard("missing-block-id");
    ed.blocks.push({ id: "unmounted-math", type: "math", content: "a=b" });
    ed.updateMathCard("unmounted-math", { focusBlockId: "unmounted-math" });
    assert.equal(fullRenderCalls, 1);
    assert.ok(syncBarCalls >= 7);

    // 9. Opening an equation near the bottom edge scrolls only enough to keep the textarea visible,
    // including after rAF autoResize, and top-edge clipped focus scrolls minimally up.
    ed.docGen = 2;
    ed.editingMathIds.clear();
    ed.updateMathCard("m1");
    scrollEl.scrollTop = 420;
    const prevCreate = ed.createMathCard;
    let simScrollOffset = 0;
    const origScrollTopDesc = Object.getOwnPropertyDescriptor(scrollEl, "scrollTop");
    scrollEl._topVal = 420;
    Object.defineProperty(scrollEl, "scrollTop", {
      configurable: true,
      get() {
        return scrollEl._topVal;
      },
      set(v) {
        simScrollOffset = v - 420;
        scrollEl._topVal = v;
      },
    });
    ed.createMathCard = function (block, i) {
      const card = prevCreate.call(this, block, i);
      const ta = card.querySelector(".math-textarea");
      if (ta) {
        ta.scrollHeight = 110;
        ta._rect = () => ({
          top: 720.9 - simScrollOffset,
          bottom: 775.9 + (ta.style.height && parseInt(ta.style.height, 10) > 60 ? 30 : 0) - simScrollOffset,
          height: 55,
        });
      }
      return card;
    };
    const rowBottom = rowMath;
    rowBottom.querySelector(".math-card-display").dispatchEvent("click");
    // Bottom was 775.9 against bottomLimit 709 - 16 = 693 -> scrolled down ~82.9 px synchronously.
    assert.ok(scrollEl.scrollTop > 495 && scrollEl.scrollTop < 515, `unexpected sync scrollTop: ${scrollEl.scrollTop}`);
    flushRaf();
    // After rAF autoResize adds 30 px height, scrollTop advances further so textarea remains visible.
    assert.ok(scrollEl.scrollTop >= 525, `unexpected post-rAF scrollTop: ${scrollEl.scrollTop}`);
    // Top-edge clipped target scrolls up cleanly without moving past topLimit.
    ed.editingMathIds.delete("m1");
    ed.updateMathCard("m1");
    ed.createMathCard = function (block, i) {
      const card = prevCreate.call(this, block, i);
      const ta = card.querySelector(".math-textarea");
      if (ta) {
        ta._rect = () => ({ top: -24, bottom: 32, height: 56 });
      }
      return card;
    };
    const beforeTopScroll = scrollEl.scrollTop;
    rowBottom.querySelector(".math-card-display").dispatchEvent("click");
    assert.equal(scrollEl.scrollTop, beforeTopScroll - 40);
    if (origScrollTopDesc) Object.defineProperty(scrollEl, "scrollTop", origScrollTopDesc);
    ed.createMathCard = prevCreate;
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = prevCss;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
});
