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
import { RawEditorController } from "../../ui/app/raw-window.js";
import { BlockEditor } from "../../ui/editor.js";
import { editorCardMethods } from "../../ui/editor/cards.js";
import { editorFormatBarMethods } from "../../ui/editor/format-bar.js";
import { editorSelectionMethods } from "../../ui/editor/selection.js";
import { editorSlashMethods } from "../../ui/editor/slash.js";
import { editorTableMethods } from "../../ui/editor/table.js";
import { installMiniDom } from "./mini-dom.js";

function makeFakeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    dataset: {},
    style: { setProperty() {}, removeProperty() {} },
    hidden: false,
    disabled: false,
    readOnly: false,
    checked: false,
    value: "",
    textContent: "",
    innerHTML: "",
    contentEditable: "inherit",
    children,
    childNodes: children,
    parentNode: null,
    isConnected: true,
    classList: {
      add(...names) {
        for (const n of names) if (n) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      if (child) {
        child.parentNode = el;
        children.push(child);
      }
      return child;
    },
    querySelector(sel) {
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        for (const ch of children) {
          if (ch.className?.split(/\s+/).includes(cls) || ch.classList?.contains(cls)) return ch;
          const nested = ch.querySelector?.(sel);
          if (nested) return nested;
        }
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    closest() {
      return null;
    },
    contains(other) {
      return other === el || children.includes(other);
    },
    focus() {},
    blur() {},
    setSelectionRange() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const ev = {
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        defaultPrevented: false,
        target: el,
        ...event,
      };
      for (const fn of listeners.get(type) || []) {
        fn(ev);
      }
      return ev;
    },
  };
  return el;
}

function withFakeDocument(fn) {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.document = {
    createElement: (tag) => makeFakeElement(tag),
    activeElement: null,
  };
  globalThis.requestAnimationFrame = () => 0;
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

function makeEditorForReadMode(blocks) {
  const blockedMessages = [];
  let dirtyCount = 0;
  let renderCount = 0;
  let collapseChanges = 0;
  const containerEl = makeFakeElement("div");

  const ed = Object.create(BlockEditor.prototype);
  ed.readOnly = false;
  ed.onReadOnlyBlocked = (msg) => blockedMessages.push(msg ?? "default");
  ed.containerEl = containerEl;
  ed.blocks = structuredClone(blocks);
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed._lastFocusedBlockId = ed.blocks[0]?.id || null;
  ed.undoStack = [{ ops: [] }];
  ed.redoStack = [{ ops: [] }];
  ed._docRevision = 0;
  ed.selectedBlockIds = new Set([ed.blocks[0]?.id].filter(Boolean));
  ed.collapsedIds = new Set();
  ed.collapsedFrontmatterIds = new Set();
  ed.rawFrontmatterIds = new Set();
  ed.editingMathIds = new Set();
  ed.editingMermaidIds = new Set();
  ed.autoDetectedCodeIds = new Set();
  ed._dirtyGiantIds = new Set();
  ed._dirtyDomIds = new Set();
  ed._mountedRows = new Map();
  ed._virtRowPool = new Map();
  ed.slashState = { active: false, blockId: null, selectedIndex: 0, filtered: [] };
  ed.slashPopoverEl = makeFakeElement("div");
  ed.blockMenuEl = makeFakeElement("div");
  ed.tableMenuEl = makeFakeElement("div");
  ed.colorPopoverEl = makeFakeElement("div");
  ed.formatPopoverEl = makeFakeElement("div");
  ed.mathPopoverEl = makeFakeElement("div");
  ed.selectionToolbarEl = makeFakeElement("div");
  ed.blockSelectionBarEl = makeFakeElement("div");
  ed.blockSelectionCountEl = makeFakeElement("span");
  ed.docGen = 1;
  ed.getPageLookup = () => new Map();
  ed._renderEditableHtml = (el, content) => {
    el.innerHTML = content;
  };
  ed.attachEditableHandlers = () => {};
  ed.syncAllEditableFromDom = () => {};
  ed.closeSlashMenu = () => {};
  ed.closeBlockMenu = () => {};
  ed.closeTableMenu = () => {};
  ed.closeColorPopover = () => {};
  ed.closeFormatPopover = () => {};
  ed.closeMathPopover = () => {};
  ed.closeCalloutMenu = () => {};
  ed.closeInlineAi = () => {};
  ed.linkAutocomplete = { close() {} };
  ed.hideSelectionToolbar = () => {};
  ed.cleanupPointerDrag = () => {};
  ed.cleanupTableResizeDrag = () => {};
  ed.cleanupTableColResize = () => {};
  ed.cleanupTableReorderDrag = () => {};
  ed.cleanupMarquee = () => {};
  ed.clearBlockSelection = () => {
    ed.selectedBlockIds.clear();
  };
  ed.scheduleFormatBarSync = () => {};
  ed.onCollapseChange = () => {
    collapseChanges += 1;
  };
  ed.onDirty = () => {
    dirtyCount += 1;
  };
  ed.render = () => {
    renderCount += 1;
  };
  ed.computeVisibility = () => ({
    visible: ed.blocks.map(() => true),
    hiddenCounts: ed.blocks.map(() => 0),
    depths: ed.blocks.map(() => 0),
    numberedSeq: ed.blocks.map(() => 1),
  });

  Object.assign(
    ed,
    editorCardMethods,
    editorTableMethods,
    editorSelectionMethods,
    editorSlashMethods,
    editorFormatBarMethods
  );

  return {
    ed,
    containerEl,
    blockedMessages,
    getDirtyCount: () => dirtyCount,
    getRenderCount: () => renderCount,
    getCollapseChanges: () => collapseChanges,
  };
}

test("Read Mode: locks BlockEditor mutation entrypoints and notifies callback without mutating blocks", async () => {
  const blocks = [
    { id: "b1", type: "paragraph", content: "Hello world" },
    { id: "b2", type: "quote", content: "[!NOTE]\nCallout text" },
  ];
  const { ed, containerEl, blockedMessages, getDirtyCount } = makeEditorForReadMode(blocks);
  ed.setReadOnly(true);

  assert.equal(ed.readOnly, true);
  assert.equal(containerEl.classList.contains("is-read-mode"), true);
  assert.equal(ed.selectedBlockIds.size, 0);

  assert.equal(ed.undo(), false);
  assert.equal(ed.redo(), false);
  ed.insertParagraphBefore(0);
  ed.insertParagraphAfter(0);
  ed.duplicateBlock(0);
  ed.moveBlock(0, 1);
  ed.deleteBlock(0);
  ed.focusBottomOrCreate();
  ed.adjustBlockIndent(0, 2);
  ed.toggleInlineTag("STRONG");
  ed.turnBlockInto(0, "heading", 2);
  ed.turnBlocksInto(["b1", "b2"], "paragraph");
  assert.equal(ed.openCalloutMenu("b2", makeFakeElement("button")), false);
  assert.equal(ed.setCalloutType("b2", "warning"), false);
  ed.openInlineAi({ blockId: "b1" });
  const inlineRes = await ed.applyInlineAiResult({ markdown: "AI rewrite" });
  assert.deepEqual(inlineRes, { ok: false, blocked: true });

  const aiRes = ed.applyAiEdits([
    { op: "replace", block_id: "b1", block: { type: "paragraph", content: "Changed" } },
  ]);
  assert.equal(aiRes.ok, false);
  assert.equal(aiRes.blocked, true);
  assert.equal(aiRes.error, undefined);

  assert.equal(
    ed.appendBlocks([{ id: "x", type: "paragraph", content: "Appended" }]),
    false
  );

  assert.equal(ed.blocks.length, 2);
  assert.equal(ed.blocks[0].content, "Hello world");
  assert.equal(ed.blocks[1].content, "[!NOTE]\nCallout text");
  assert.equal(getDirtyCount(), 0);
  assert.ok(blockedMessages.length >= 16);
});

test("Read Mode: keeps editable DOM locked while to-do checkboxes and heading/frontmatter toggles work", () => {
  withFakeDocument(() => {
    const { ed, blockedMessages, getDirtyCount, getCollapseChanges } = makeEditorForReadMode([
      { id: "h1", type: "heading", level: 1, content: "Section" },
      { id: "t1", type: "todo", checked: false, content: "Ship v1.6.6" },
      { id: "p1", type: "paragraph", content: "Body" },
      { id: "fm1", type: "frontmatter", raw: "---\ntitle: Spec\npublished: false\n---" },
      { id: "tbl1", type: "table", rows: [["A", "B"], ["1", "2"]], alignments: ["", ""] },
      { id: "code1", type: "code", language: "js", content: "const x = 1;" },
      { id: "raw1", type: "raw_markdown", raw: "<div>raw</div>" },
      { id: "img1", type: "image", src: "https://example.com/a.png", alt: "Caption" },
    ]);
    ed.setReadOnly(true);

    // Paragraph editable is non-editable
    const pRow = ed.createBlockRow(ed.blocks[2], 2, 0, 0, new Map(), 1);
    const pEd = pRow.querySelector(".block-editable");
    assert.equal(pEd.contentEditable, "false");

    // To-do checkbox stays tickable and marks dirty
    const todoRow = ed.createBlockRow(ed.blocks[1], 1, 0, 0, new Map(), 1);
    const todoChk = todoRow.querySelector(".block-todo-checkbox");
    todoChk.checked = true;
    todoChk.dispatch("change");
    assert.equal(ed.blocks[1].checked, true);
    assert.equal(todoRow.classList.contains("block-todo-checked"), true);
    assert.equal(getDirtyCount(), 1);

    // Heading collapse toggle stays interactive without marking dirty
    const hRow = ed.createBlockRow(ed.blocks[0], 0, 0, 0, new Map(), 1);
    const hToggle = hRow.querySelector(".heading-toggle");
    hToggle.dispatch("mousedown");
    assert.equal(ed.collapsedIds.has("h1"), true);
    assert.equal(getCollapseChanges(), 1);
    assert.equal(getDirtyCount(), 1);

    // Frontmatter collapse toggle stays interactive, property edits and boolean checkbox are blocked
    const fmCard = ed.createFrontmatterCard(ed.blocks[3]);
    const fmToggle = fmCard.querySelector(".fm-toggle-pill");
    fmToggle.dispatch("click");
    assert.equal(ed.collapsedFrontmatterIds.has("fm1"), true);
    fmToggle.dispatch("click");
    assert.equal(ed.collapsedFrontmatterIds.has("fm1"), false);

    const fmBool = fmCard.querySelector(".fm-bool-check");
    const boolClickEv = fmBool.dispatch("click");
    assert.equal(boolClickEv.defaultPrevented, true);
    assert.match(ed.blocks[3].raw, /published: false/);

    const fmKeyInput = fmCard.querySelector(".fm-key-input");
    assert.equal(fmKeyInput.readOnly, true);
    const fmValInput = fmCard.querySelector(".fm-value-input");
    assert.equal(fmValInput.readOnly, true);

    const beforeBlocked = blockedMessages.length;
    const fmModeBtn = fmCard.querySelector(".fm-mode-btn");
    fmModeBtn.dispatch("click");
    assert.ok(blockedMessages.length > beforeBlocked);

    // Table cell is non-editable in Read Mode
    const tblCard = ed.createTableCard(ed.blocks[4], 4, new Map());
    const cellEd = tblCard.querySelector(".table-cell-editable");
    assert.equal(cellEd.contentEditable, "false");

    // Code block textarea & language select locked
    const codeCard = ed.createCodeCard(ed.blocks[5], 5);
    assert.equal(codeCard.querySelector(".code-lang-select").disabled, true);
    assert.equal(codeCard.querySelector(".code-textarea").readOnly, true);

    // Raw markdown block textarea locked
    const rawCard = ed.createRawCard(ed.blocks[6], 6);
    assert.equal(rawCard.querySelector(".raw-markdown-textarea").readOnly, true);

    // Image caption input locked
    const imgCard = ed.createImageCard(ed.blocks[7], 7);
    assert.equal(imgCard.querySelector(".block-image-caption").readOnly, true);
  });
});

test("Read Mode: persists globally on BlockEditor until explicitly turned off", () => {
  const { ed } = makeEditorForReadMode([{ id: "a", type: "paragraph", content: "Note A" }]);
  ed.setReadOnly(true);
  // Simulate switching notes by replacing blocks
  ed.blocks = [{ id: "b", type: "paragraph", content: "Note B" }];
  ed.rebuildIndexMap();
  assert.equal(ed.readOnly, true);
  assert.equal(ed.appendBlocks([{ id: "c", type: "paragraph", content: "Blocked" }]), false);
  ed.setReadOnly(false);
  assert.equal(ed.readOnly, false);
});

test("Read Mode: RawEditorController locks textarea, edits, paste, cut, undo, redo and notifies callback", () => {
  const ta = makeFakeElement("textarea");
  let blocked = 0;
  let changed = 0;
  const ctrl = new RawEditorController({
    textarea: ta,
    onChange: () => {
      changed += 1;
    },
    onReadOnlyBlocked: () => {
      blocked += 1;
    },
  });
  ctrl.setValue("hello world");
  ctrl._pushUndoOp({ start: 5, removed: "", inserted: " world" }, { breakGroup: true });
  ctrl.setReadOnly(true);

  assert.equal(ta.readOnly, true);
  assert.equal(ta.classList.contains("is-read-mode"), true);

  assert.equal(ta.dispatch("paste").defaultPrevented, true);
  assert.equal(ta.dispatch("cut").defaultPrevented, true);
  assert.equal(ta.dispatch("keydown", { key: "a" }).defaultPrevented, true);
  assert.equal(ta.dispatch("keydown", { key: "z", ctrlKey: true }).defaultPrevented, true);
  assert.equal(ta.dispatch("keydown", { key: "c", ctrlKey: true }).defaultPrevented, false);
  assert.equal(ctrl.undo(), false);
  assert.equal(ctrl.redo(), false);

  assert.equal(ctrl.getValue(), "hello world");
  assert.equal(changed, 0);
  assert.ok(blocked >= 6);
});

test("Read Mode: static wiring places button in topbar, guards Frobbly AI writes, and hides format bar", () => {
  const repo = process.cwd();
  const html = fs.readFileSync(path.join(repo, "ui/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(repo, "ui/app.js"), "utf8");

  const topbarRightStart = html.indexOf('<div class="topbar-right">');
  const readBtnIdx = html.indexOf('id="btn-toggle-read-mode"');
  const graphBtnIdx = html.indexOf('id="btn-toggle-graph"');
  assert.ok(topbarRightStart !== -1 && readBtnIdx > topbarRightStart && readBtnIdx < graphBtnIdx);
  assert.match(html, /id="menu-toggle-read-mode"/);

  assert.match(
    appJs,
    /onApplyEdits:\s*async\s*\(ops,\s*sourceFile\s*=\s*null\)\s*=>\s*\{\s*if\s*\(state\.readMode\)/
  );
  assert.match(
    appJs,
    /onInsertMarkdown:\s*async\s*\(md\)\s*=>\s*\{\s*if\s*\(state\.readMode\)/
  );
  assert.match(
    appJs,
    /el\.editorFormatBar\.hidden\s*=\s*Boolean\(state\.readMode\)/
  );

  // Keep .block-gutter occupying 46px in Read Mode so headings/body align under .doc-header.
  const editorCss = fs.readFileSync(path.join(repo, "ui/styles/editor.css"), "utf8");
  assert.match(
    editorCss,
    /\.blocks-container\.is-read-mode\s+\.block-gutter\s*\{[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/
  );
  assert.doesNotMatch(
    editorCss,
    /\.blocks-container\.is-read-mode\s+\.block-gutter\s*,[^}]*display:\s*none;/
  );
});

test("Item 8: Tab and Shift+Tab move focus normally with zero toast in Read Mode across cards, tables, and blocks", () => {
  const repo = process.cwd();
  const cardsSrc = fs.readFileSync(path.join(repo, "ui/editor/cards.js"), "utf8");
  const appSrc = fs.readFileSync(path.join(repo, "ui/app.js"), "utf8");
  const tableSrc = fs.readFileSync(path.join(repo, "ui/editor/table.js"), "utf8");

  // isReadOnlyEditKey must NOT count Tab as an edit key
  const fnMatch = cardsSrc.match(/function isReadOnlyEditKey\(e\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Missing isReadOnlyEditKey");
  assert.doesNotMatch(fnMatch[0], /"Tab"/, "Tab must not be treated as a Read Mode edit key");

  // Image card, code card, and app block-selection Tab handlers bail early in Read Mode
  assert.match(cardsSrc, /if \(e\.key === "Tab" && !e\.ctrlKey && !e\.metaKey && !e\.altKey\) \{\s*if \(this\.readOnly\) return;/);
  assert.match(cardsSrc, /if \(e\.key === "Tab"\) \{\s*if \(this\.readOnly\) return;\s*e\.preventDefault\(\);/);
  assert.match(appSrc, /if \(e\.key === "Tab" && !e\.ctrlKey && !e\.metaKey && !e\.altKey\) \{\s*if \(state\.readMode\) return;/);
  // Table cell keydown returns early in Read Mode without intercepting Tab
  assert.match(tableSrc, /if \(this\.readOnly\) \{[\s\S]*?return;\s*\}/);

  // Runtime check on editable paragraph & bullet list in Read Mode: Tab/Shift+Tab do not preventDefault, toast, or mutate indent/outdent.
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  const prevNf = globalThis.NodeFilter;
  const prevRange = globalThis.Range;
  try {
    const { doc, body, selection } = installMiniDom();
    const editBlocked = [];
    const ed = Object.create(BlockEditor.prototype);
    ed.blocks = [
      { id: "p1", type: "paragraph", content: "hello", outdent: 1 },
      { id: "l1", type: "bullet_list", content: "item", indent: 2 },
    ];
    ed._indexById = new Map([["p1", 0], ["l1", 1]]);
    ed.readOnly = true;
    ed.selectedBlockIds = new Set();
    ed.slashState = { active: false };
    ed.linkAutocomplete = { handleKeyDown: () => false, isOpen: () => false };
    ed.handleSlashKeyDown = () => false;
    ed._guardReadOnly = () => { editBlocked.push("blocked"); return true; };
    ed.getOversizedEditableEditInfo = () => null;
    ed.computeVisibility = () => ({ depths: [0, 0], visible: [true, true] });
    ed.withBlockUndo = (_id, fn) => fn();
    ed.render = () => {};
    ed.onDirty = () => {};
    ed.onCollapseChange = () => {};
    ed.getCollapsedIndices = () => [];
    for (const blk of ed.blocks) {
      const el = doc.createElement("div");
      el.className = "block-editable";
      el.textContent = blk.content;
      body.appendChild(el);
      ed.attachEditableHandlers(el, blk.id);
      const r = doc.createRange();
      r.setStart(el.firstChild, 0);
      r.collapse(true);
      selection.removeAllRanges();
      selection.addRange(r);
      for (const shiftKey of [false, true]) {
        const ev = {
          type: "keydown",
          key: "Tab",
          shiftKey,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          defaultPrevented: false,
          preventDefault() { ev.defaultPrevented = true; },
          stopPropagation() {},
        };
        el.dispatchEvent(ev);
        assert.equal(ev.defaultPrevented, false, `Editable Tab (shift=${shiftKey}) must not be prevented in Read Mode for ${blk.type}`);
      }
    }
    assert.equal(editBlocked.length, 0, "Editable Tab in Read Mode must not call _guardReadOnly");
    assert.equal(ed.blocks[0].outdent, 1, "Paragraph outdent must remain unchanged in Read Mode");
    assert.equal(ed.blocks[1].indent, 2, "List indent must remain unchanged in Read Mode");
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Node = prevNode;
    globalThis.NodeFilter = prevNf;
    globalThis.Range = prevRange;
  }

  // Runtime check on image card & code card in Read Mode: Tab and Shift+Tab do not preventDefault or call _guardReadOnly
  withFakeDocument(() => {
    const blocks = [
      { id: "b1", type: "image", src: "pic.png", alt: "Sample" },
      { id: "b2", type: "code", language: "js", content: "const x = 1;" },
      { id: "b3", type: "math", content: "E = mc^2" },
      { id: "b4", type: "raw", content: "<div>raw</div>" },
      { id: "b5", type: "frontmatter", raw: "---\ntitle: Test\n---\n" },
    ];
    const { ed, blockedMessages } = makeEditorForReadMode(blocks);
    ed.readOnly = true;
    ed._guardReadOnly = () => {
      if (ed.readOnly) {
        blockedMessages.push("blocked");
        return true;
      }
      return false;
    };
    ed.getAssetUrl = () => "file:///pic.png";
    ed.editingMathIds = new Set();
    ed.editingMermaidIds = new Set();
    ed.collapsedFrontmatterIds = new Set();
    ed.rawFrontmatterIds = new Set();

    const imgCard = ed.createImageCard(blocks[0], 0);
    const codeCard = ed.createCodeCard(blocks[1], 1);
    const codeTa = codeCard.querySelector(".code-editor");
    const rawCard = ed.createRawCard(blocks[3], 3);
    const rawTa = rawCard.querySelector(".raw-textarea");

    for (const target of [imgCard, codeTa, rawTa]) {
      if (!target) continue;
      for (const shiftKey of [false, true]) {
        const ev = target.dispatch("keydown", { key: "Tab", shiftKey });
        assert.equal(ev.defaultPrevented, false, `Tab (shift=${shiftKey}) must not be prevented in Read Mode`);
      }
    }
    assert.equal(blockedMessages.length, 0, "Tab in Read Mode must not show Read Mode toast");
  });
});

test("P1 regression: Raw Markdown Read Mode allows Tab and Shift+Tab with zero toast and unchanged content", () => {
  const ta = makeFakeElement("textarea");
  let blocked = 0;
  let changed = 0;
  const ctrl = new RawEditorController({
    textarea: ta,
    onReadOnlyBlocked: () => { blocked += 1; },
    onChange: () => { changed += 1; },
  });
  ctrl.setValue("alpha title\n\nexample text\n");
  ctrl.setReadOnly(true);

  for (const shiftKey of [false, true]) {
    const ev = ta.dispatch("keydown", { key: "Tab", shiftKey });
    assert.equal(ev.defaultPrevented, false, `Raw Tab (shift=${shiftKey}) must not be prevented in Read Mode`);
  }
  assert.equal(blocked, 0, "Raw Tab/Shift+Tab in Read Mode must not trigger edit-blocked toast");
  assert.equal(changed, 0);
  assert.equal(ctrl.getValue(), "alpha title\n\nexample text\n");

  // Other edit keys remain blocked
  assert.equal(ta.dispatch("keydown", { key: "Backspace" }).defaultPrevented, true);
  assert.equal(blocked, 1);
});
