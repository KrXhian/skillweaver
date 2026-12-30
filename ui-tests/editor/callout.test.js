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
import { EditorFindController } from "../../ui/editor/find.js";
import {
  CALLOUT_TYPES,
  SLASH_ITEMS,
  getCalloutDisplayBody,
  isCalloutBlock,
  joinCalloutContent,
  parseCalloutContent,
  replaceCalloutType,
  stripCalloutPrefix,
} from "../../ui/editor/helpers.js";
import { editorSlashMethods } from "../../ui/editor/slash.js";
import { editorFormatBarMethods } from "../../ui/editor/format-bar.js";
import { editorSelectionMethods } from "../../ui/editor/selection.js";

function makeMinimalEditor(blocks) {
  const mountedRows = new Map();
  const focusCalls = [];
  let dirtyCount = 0;

  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = structuredClone(blocks);
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed._lastFocusedBlockId = ed.blocks[0]?.id || null;
  ed.undoStack = [];
  ed.redoStack = [];
  ed._docRevision = 0;
  ed._typingGroupSeq = 0;
  ed._undoBytes = 0;
  ed._redoBytes = 0;
  ed.selectedBlockIds = new Set();
  ed.collapsedIds = new Set();
  ed.collapsedFrontmatterIds = new Set();
  ed.rawFrontmatterIds = new Set();
  ed.editingMathIds = new Set();
  ed._dirtyGiantIds = new Set();
  ed._dirtyDomIds = new Set();
  ed._mountedRows = mountedRows;
  ed.containerEl = { contains: () => false, dataset: {}, innerHTML: "" };
  ed.calloutMenuEl = null;
  ed._calloutMenuState = null;
  ed._getVirtScrollEl = () => null;
  ed._getMountedRow = (id) => mountedRows.get(id) || null;
  ed._cancelPendingCaretReveal = () => {};
  ed._trimHistoryBudget = () => {};
  ed.syncAllEditableFromDom = () => {};
  ed.closeTableMenu = () => {};
  ed.closeBlockMenu = () => {};
  ed.closeFormatPopover = () => {};
  ed.scheduleFormatBarSync = () => {};
  ed.syncSelectedClasses = () => {};
  ed.onCollapseChange = () => {};
  ed.onDirty = () => {
    dirtyCount += 1;
  };
  ed.render = (focusId = null, caretMode = "end") => {
    if (focusId) focusCalls.push({ focusId, caretMode });
  };

  Object.assign(ed, editorSlashMethods);
  Object.assign(ed, editorFormatBarMethods);

  return { ed, mountedRows, focusCalls, getDirtyCount: () => dirtyCount };
}

test("Callout helper: byte-identical round trip for standard, lowercase, same-line, empty, and unknown tags", () => {
  const untouchedCases = [
    "[!IMPORTANT]\nSome text",
    "[!note]\nLowercase tag body",
    "[!TIP] Same-line text",
    "[!WARNING]\r\nCRLF body",
    "[!CAUTION]",
    "[!NOTE]\n",
    "  [!note]  Indented same-line",
  ];
  for (const raw of untouchedCases) {
    const parsed = parseCalloutContent(raw);
    assert.ok(parsed, `Expected callout match for ${JSON.stringify(raw)}`);
    assert.equal(parsed.prefix + parsed.body, raw);
    assert.equal(joinCalloutContent(parsed, parsed.body), raw);
  }

  // Unknown tags stay plain quotes
  for (const unknown of ["[!FOO]\nBody", "[!CUSTOM] text", "[!NOTE]nospace", "Plain quote"]) {
    assert.equal(parseCalloutContent(unknown), null);
    assert.equal(isCalloutBlock({ type: "quote", content: unknown }), false);
    assert.equal(stripCalloutPrefix(unknown), unknown);
    assert.equal(getCalloutDisplayBody({ type: "quote", content: unknown }), unknown);
  }

  assert.equal(CALLOUT_TYPES.map((t) => t.label).join(","), "Note,Tip,Important,Warning,Caution");
});

test("Callout helper: typing in body preserves tag and separates empty callout with newline", () => {
  const lower = parseCalloutContent("[!note]\nOld text");
  assert.equal(joinCalloutContent(lower, "New text"), "[!note]\nNew text");

  const sameLine = parseCalloutContent("[!TIP] Old");
  assert.equal(joinCalloutContent(sameLine, "Updated"), "[!TIP] Updated");

  const emptyNoSep = parseCalloutContent("[!NOTE]");
  assert.equal(joinCalloutContent(emptyNoSep, "Hello"), "[!NOTE]\nHello");

  const emptied = parseCalloutContent("[!IMPORTANT]\nRemove me");
  assert.equal(joinCalloutContent(emptied, ""), "[!IMPORTANT]");

  assert.equal(replaceCalloutType("[!note]\nBody", "warning"), "[!WARNING]\nBody");
  assert.equal(replaceCalloutType("[!TIP] Inline", "caution"), "[!CAUTION] Inline");
  assert.equal(replaceCalloutType("[!FOO]\nBody", "note"), "[!FOO]\nBody");
});

test("Callout type change is one Undo/Redo step, marks unsaved, and preserves body", () => {
  const { ed, getDirtyCount } = makeMinimalEditor([
    { id: "c1", type: "quote", content: "[!IMPORTANT]\nKeep this **body**" },
  ]);

  assert.equal(ed.setCalloutType("c1", "caution"), true);
  assert.equal(ed.blocks[0].content, "[!CAUTION]\nKeep this **body**");
  assert.equal(ed.undoStack.length, 1);
  assert.equal(getDirtyCount(), 1);

  // Changing to the same type is a no-op
  assert.equal(ed.setCalloutType("c1", "caution"), false);
  assert.equal(ed.undoStack.length, 1);

  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, "[!IMPORTANT]\nKeep this **body**");
  assert.equal(ed.redo(), true);
  assert.equal(ed.blocks[0].content, "[!CAUTION]\nKeep this **body**");
});

test("Callout conversions: turnBlockInto, turnBlocksInto, format bar Callout button, and applyHeadingSelection", () => {
  const { ed, focusCalls } = makeMinimalEditor([
    { id: "c1", type: "quote", content: "[!NOTE]\nMy note text" },
    { id: "c2", type: "quote", content: "[!WARNING] Watch out" },
    { id: "p1", type: "paragraph", content: "Plain paragraph" },
  ]);

  // Turn callout into Text -> tag removed
  ed.turnBlockInto(0, "paragraph");
  assert.equal(ed.blocks[0].type, "paragraph");
  assert.equal(ed.blocks[0].content, "My note text");

  // Turn callout into plain Quote -> tag removed
  ed.turnBlockInto(1, "quote");
  assert.equal(ed.blocks[1].type, "quote");
  assert.equal(ed.blocks[1].content, "Watch out");
  assert.equal(isCalloutBlock(ed.blocks[1]), false);

  // Format bar Callout button inserts Note with cursor in body
  ed._lastFocusedBlockId = "p1";
  focusCalls.length = 0;
  const prevDoc = globalThis.document;
  globalThis.document = { activeElement: null };
  try {
    ed.toggleBlockComponent("callout");
    assert.equal(ed.blocks[2].type, "quote");
    assert.equal(ed.blocks[2].content, "[!NOTE]\nPlain paragraph");
    assert.equal(isCalloutBlock(ed.blocks[2]), true);
    assert.equal(focusCalls[0].focusId, "p1");
    assert.equal(focusCalls[0].caretMode, "end");

    // Multi-block turn into Heading removes callout tag
    ed.blocks.push({ id: "c3", type: "quote", content: "[!TIP]\nMulti tip" });
    ed.rebuildIndexMap();
    ed.turnBlocksInto(["p1", "c3"], "heading", 2);
    assert.equal(ed.blocks[2].type, "heading");
    assert.equal(ed.blocks[2].content, "Plain paragraph");
    assert.equal(ed.blocks[3].type, "heading");
    assert.equal(ed.blocks[3].content, "Multi tip");

    // Format bar heading toggle also strips callout tag
    ed.blocks.push({ id: "c4", type: "quote", content: "[!CAUTION]\nStop" });
    ed.rebuildIndexMap();
    ed.selectedBlockIds = new Set(["c4"]);
    ed.applyHeadingSelection("heading", 3);
    assert.equal(ed.blocks[4].type, "heading");
    assert.equal(ed.blocks[4].content, "Stop");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Callout Enter keeps tag on callout and never creates a second tag; Backspace at start turns into plain quote", () => {
  const { ed } = makeMinimalEditor([
    { id: "c1", type: "quote", content: "[!TIP]\nFirst second" },
  ]);

  // Simulate Enter split calculation using the shared helper directly via parseCalloutContent + joinCalloutContent
  const callout = parseCalloutContent(ed.blocks[0].content);
  const beforeContent = joinCalloutContent(callout, "First ");
  const after = "second";
  assert.equal(beforeContent, "[!TIP]\nFirst ");
  assert.equal(parseCalloutContent(after), null);

  // Empty callout Enter keeps tag and produces plain paragraph below
  const emptyCallout = parseCalloutContent("[!NOTE]");
  assert.equal(joinCalloutContent(emptyCallout, ""), "[!NOTE]");

  // Backspace at start converts to plain quote keeping body text in one Undo
  ed.withBlockUndo("c1", () => {
    ed.blocks[0] = { id: "c1", type: "quote", content: stripCalloutPrefix(ed.blocks[0].content) };
  });
  assert.equal(ed.blocks[0].type, "quote");
  assert.equal(ed.blocks[0].content, "First second");
  assert.equal(isCalloutBlock(ed.blocks[0]), false);
  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].content, "[!TIP]\nFirst second");
});

test("Callout Find-in-note and jumpToTextMatch use body offsets without hidden tag shift", () => {
  const { ed } = makeMinimalEditor([
    { id: "c1", type: "quote", content: "[!IMPORTANT]\nFind alpha here" },
    { id: "q1", type: "quote", content: "[!FOO]\nKeep alpha literal" },
  ]);

  const revealed = [];
  ed.revealBlock = (idx, opts) => {
    revealed.push({ idx, opts });
    return true;
  };

  const finder = new EditorFindController(ed);
  const matches = finder.setQuery("alpha", { jump: true });
  assert.equal(matches.length, 2);
  // In callout body "Find alpha here", "alpha" starts at index 5 (not shifted by "[!IMPORTANT]\n")
  assert.equal(matches[0].blockId, "c1");
  assert.equal(matches[0].offset, 5);
  // Unknown tag "[!FOO]\nKeep alpha literal" keeps full literal string offset (12)
  assert.equal(matches[1].blockId, "q1");
  assert.equal(matches[1].offset, 12);

  // Hidden tag text must not produce a phantom match in block view
  assert.equal(finder.setQuery("IMPORTANT", { jump: false }).length, 0);

  // jumpToTextMatch also uses body offset for callouts
  revealed.length = 0;
  assert.equal(ed.jumpToTextMatch("alpha"), true);
  assert.equal(revealed[0].idx, 0);
  assert.equal(revealed[0].opts.highlightMatch.offset, 5);
});

test("Callout in Turn into menu: option order, check marks, conversions, no-op on existing callouts, and Read Mode block", () => {
  const { ed, getDirtyCount } = makeMinimalEditor([
    { id: "p1", type: "paragraph", content: "Paragraph body" },
    { id: "h1", type: "heading", level: 2, content: "Heading body" },
    { id: "l1", type: "bullet_list", content: "List body" },
    { id: "q1", type: "quote", content: "Plain quote" },
    { id: "c1", type: "quote", content: "[!TIP]\nKeep tip" },
  ]);
  Object.assign(ed, editorSelectionMethods);
  ed.syncSelectedClasses = () => {};

  // Verify TURN_INTO_OPTIONS places Callout immediately after Quote and check mark behavior
  let submenuHtml = "";
  const mockSubmenu = {
    hidden: true,
    innerHTML: "",
    style: {},
    getBoundingClientRect: () => ({ width: 200, height: 300 }),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  Object.defineProperty(mockSubmenu, "innerHTML", {
    get: () => submenuHtml,
    set: (v) => {
      submenuHtml = v;
    },
  });
  ed.turnIntoMenuEl = mockSubmenu;
  ed.blockMenuEl = { getBoundingClientRect: () => ({ left: 10, right: 200, top: 10, bottom: 200 }) };
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 1200, innerHeight: 800 };
  try {
    const triggerBtn = { getBoundingClientRect: () => ({ top: 20, bottom: 44 }) };
    ed.openTurnIntoSubmenu({ triggerBtn, activeType: "callout", activeLevel: 0, onPick: () => {} });
    const quoteIdx = submenuHtml.indexOf(">Quote<");
    const calloutIdx = submenuHtml.indexOf(">Callout<");
    assert.ok(quoteIdx >= 0 && calloutIdx > quoteIdx, "Callout should appear after Quote");
    assert.match(submenuHtml, /class="popover-item selected"[^>]*>(?:(?!<\/button>)[\s\S])*?>Callout<(?:(?!<\/button>)[\s\S])*?turn-into-check/);
    assert.doesNotMatch(submenuHtml, /class="popover-item selected"[^>]*>(?:(?!<\/button>)[\s\S])*?>Quote</);

    // Plain quote checks Quote only
    ed.openTurnIntoSubmenu({ triggerBtn, activeType: "quote", activeLevel: 0, onPick: () => {} });
    assert.match(submenuHtml, /class="popover-item selected"[^>]*>(?:(?!<\/button>)[\s\S])*?>Quote<(?:(?!<\/button>)[\s\S])*?turn-into-check/);
    assert.doesNotMatch(submenuHtml, /class="popover-item selected"[^>]*>(?:(?!<\/button>)[\s\S])*?>Callout</);

    // Mixed callout + plain quote yields empty shared type (no check mark on either)
    ed.openTurnIntoSubmenu({ triggerBtn, activeType: "", activeLevel: 0, onPick: () => {} });
    assert.doesNotMatch(submenuHtml, /turn-into-check/);
  } finally {
    globalThis.window = prevWin;
  }

  // Turning existing Tip callout into Callout (single) is a complete no-op
  const undoBefore = ed.undoStack.length;
  const dirtyBefore = getDirtyCount();
  ed.turnBlockInto(4, "callout");
  assert.equal(ed.blocks[4].content, "[!TIP]\nKeep tip");
  assert.equal(ed.undoStack.length, undoBefore);
  assert.equal(getDirtyCount(), dirtyBefore);

  // Turning existing Tip callout into Callout via multi-block helper is also a no-op
  ed.turnBlocksInto(["c1"], "callout");
  assert.equal(ed.blocks[4].content, "[!TIP]\nKeep tip");
  assert.equal(ed.undoStack.length, undoBefore);
  assert.equal(getDirtyCount(), dirtyBefore);

  // Mixed multi-block turn into Callout preserves Tip, converts others, and undoes in one step
  ed.turnBlocksInto(["p1", "h1", "l1", "q1", "c1"], "callout");
  assert.equal(ed.blocks[0].type, "quote");
  assert.equal(ed.blocks[0].content, "[!NOTE]\nParagraph body");
  assert.equal(ed.blocks[1].type, "quote");
  assert.equal(ed.blocks[1].content, "[!NOTE]\nHeading body");
  assert.equal(ed.blocks[2].type, "quote");
  assert.equal(ed.blocks[2].content, "[!NOTE]\nList body");
  assert.equal(ed.blocks[3].type, "quote");
  assert.equal(ed.blocks[3].content, "[!NOTE]\nPlain quote");
  assert.equal(ed.blocks[4].type, "quote");
  assert.equal(ed.blocks[4].content, "[!TIP]\nKeep tip");
  assert.equal(ed.undoStack.length, undoBefore + 1);

  assert.equal(ed.undo(), true);
  assert.equal(ed.blocks[0].type, "paragraph");
  assert.equal(ed.blocks[1].type, "heading");
  assert.equal(ed.blocks[2].type, "bullet_list");
  assert.equal(ed.blocks[3].content, "Plain quote");
  assert.equal(ed.blocks[4].content, "[!TIP]\nKeep tip");

  // Single conversions from callout to paragraph and quote strip [!TIP]
  ed.turnBlockInto(4, "paragraph");
  assert.equal(ed.blocks[4].type, "paragraph");
  assert.equal(ed.blocks[4].content, "Keep tip");
  ed.undo();
  ed.turnBlockInto(4, "quote");
  assert.equal(ed.blocks[4].type, "quote");
  assert.equal(ed.blocks[4].content, "Keep tip");
  assert.equal(isCalloutBlock(ed.blocks[4]), false);
  ed.undo();

  // Blocked in Read Mode
  let blockedCalls = 0;
  ed.readOnly = true;
  ed._guardReadOnly = () => {
    blockedCalls += 1;
    return true;
  };
  const dirtyRo = getDirtyCount();
  ed.turnBlockInto(0, "callout");
  ed.turnBlocksInto(["p1", "q1"], "callout");
  assert.equal(blockedCalls, 2);
  assert.equal(ed.blocks[0].type, "paragraph");
  assert.equal(getDirtyCount(), dirtyRo);
});

test("Callout slash item: positioned after Quote, matches callout/note/tip/warning, creates empty [!NOTE]", () => {
  const quoteIdx = SLASH_ITEMS.findIndex((i) => i.id === "quote");
  const calloutIdx = SLASH_ITEMS.findIndex((i) => i.id === "callout");
  assert.ok(quoteIdx >= 0 && calloutIdx === quoteIdx + 1, "Callout slash item should be right after Quote");
  const item = SLASH_ITEMS[calloutIdx];
  for (const q of ["callout", "note", "tip", "warning"]) {
    const matches =
      item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q);
    assert.equal(matches, true, `Slash item should match "${q}"`);
  }

  const { ed, focusCalls, getDirtyCount } = makeMinimalEditor([
    { id: "p1", type: "paragraph", content: "/callout" },
  ]);
  ed.slashState = { active: true, blockId: "p1", filtered: [item], selectedIndex: 0 };
  ed.closeSlashMenu = () => {
    ed.slashState.active = false;
  };
  ed.commitSlashItem(0);
  assert.equal(ed.blocks[0].type, "quote");
  assert.equal(ed.blocks[0].content, "[!NOTE]");
  assert.equal(isCalloutBlock(ed.blocks[0]), true);
  assert.equal(focusCalls[0].focusId, "p1");
  assert.equal(focusCalls[0].caretMode, "start");
  assert.equal(getDirtyCount(), 1);
});
