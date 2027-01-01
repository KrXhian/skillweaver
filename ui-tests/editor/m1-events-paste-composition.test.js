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
import { installMiniDom } from "./mini-dom.js";
import { BlockEditor } from "../../ui/editor.js";
import { createEditableBlockState } from "../../ui/editor/events.js";
import { GIANT_BLOCK_CHAR_THRESHOLD, getCaretOffsetInText } from "../../ui/editor/helpers.js";
import { domToInlineMarkdown, inlineMarkdownToHtml } from "../../ui/inline.js";

function makeHarness(blocks, { readOnly = false } = {}) {
  const { doc, body, selection } = installMiniDom();
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === "template") {
      Object.defineProperty(el, "content", {
        get() {
          const frag = doc.createDocumentFragment();
          for (const child of [...el.childNodes]) frag.appendChild(child);
          return frag;
        },
      });
    }
    return el;
  };
  const events = {
    undo: [],
    dirty: [],
    renders: [],
    toasts: [],
    openedLinks: [],
    openedMath: [],
    insertedImages: [],
    cuts: [],
    oversizedEdits: [],
    oversizedGuards: [],
    readOnlyGuards: 0,
    formatBarSyncs: 0,
    typingResets: 0,
  };

  const ed = Object.create(BlockEditor.prototype);
  ed.blocks = blocks.map((b) => structuredClone(b));
  ed._indexById = new Map();
  ed.rebuildIndexMap();
  ed.containerEl = body;
  ed.readOnly = readOnly;
  ed.docGen = 1;
  ed._docRevision = 0;
  ed.isRendering = false;
  ed._dirtyDomIds = new Set();
  ed._isComposing = false;
  ed._composingBlockId = null;
  ed._pendingInlineMarks = null;
  ed._applyingPendingMarks = false;
  ed._pastePlainNext = false;
  ed._pastePlainTimer = null;
  ed.autoDetectedCodeIds = new Set();
  ed.selectedBlockIds = new Set();
  ed.collapsedIds = new Set();
  ed.slashState = { active: false, blockId: null };
  ed.linkAutocomplete = { active: false, inspectCaret: () => {} };
  ed._caretRevealRaf = null;
  ed._caretRevealCleanup = null;
  ed._undoBytes = 0;
  ed._redoBytes = 0;
  ed.undoStack = [];
  ed.redoStack = [];
  ed._mountedRows = new Map();
  ed.getDocContext = () => ({ docGen: ed.docGen, docRev: ed._docRevision });
  ed._isDocContextStillValid = (ctx) => !ctx || ctx.docGen === ed.docGen;
  ed.getPageLookup = () => new Map();
  ed._guardReadOnly = () => {
    if (ed.readOnly) {
      events.readOnlyGuards += 1;
      return true;
    }
    return false;
  };
  ed.onOpenLink = (target) => events.openedLinks.push(target);
  ed.openMathPopoverForElement = (el) => events.openedMath.push(el);
  ed.insertImageFromFile = (file, blockId) => events.insertedImages.push({ name: file.name, blockId });
  ed.cutBlocksToClipboard = (firstId) => events.cuts.push(firstId);
  ed.onToast = (msg, isErr) => events.toasts.push({ msg, isErr });
  ed.resetTypingUndoGroup = () => {
    events.typingResets += 1;
  };
  ed.scheduleFormatBarSync = () => {
    events.formatBarSyncs += 1;
  };
  ed.syncFormatBarState = () => {
    events.formatBarSyncs += 1;
  };
  ed._clearPendingInlineMarks = () => {
    ed._pendingInlineMarks = null;
  };
  ed._syncGiantBlockClass = () => {};
  ed._trimHistoryBudget = () => {};
  ed._getMountedRow = (id) => ed._mountedRows.get(id) || null;
  ed._readBlockContentFromEditable = (el) => domToInlineMarkdown(el);
  ed._renderEditableHtml = (el, md) => {
    el.innerHTML = inlineMarkdownToHtml(md || "", ed.getPageLookup());
  };
  ed.render = (focusId, focusAt) => {
    events.renders.push({ focusId, focusAt, blocks: structuredClone(ed.blocks) });
    ed.rebuildIndexMap();
  };
  ed.recordTextUndo = (id, field, prev, next, opts) => {
    events.undo.push({ id, field, prev, next, coalesce: opts?.coalesce });
  };
  ed.withSpliceUndo = (start, delCount, fn) => {
    fn();
    ed.rebuildIndexMap();
  };
  ed._buildSpliceUndoOps = (index, removed, inserted) => [
    { kind: "splice", index, removed, inserted },
  ];
  ed.estimateTxBytes = () => 64;
  ed.estimateTextReplacementUndoBytes = (prev, next) => (prev.length + next.length) * 2 + 64;
  ed._runWithOversizedDeleteGuard = (indices, fn, meta) => {
    events.oversizedGuards.push({ indices, meta });
    fn();
  };
  ed._runOversizedEditableSelectionEdit = (idx, blockId, info, meta) => {
    events.oversizedEdits.push({ idx, blockId, info, meta });
  };
  ed.onDirty = (mode, meta) => {
    events.dirty.push({ mode: mode || "manual", meta: meta || null });
  };
  ed.captureSelState = () => ({ blockId: ed.blocks[0]?.id || null, offset: 0, selectedIds: null });
  ed.normalizeBlock = (b) => ({ id: b.id || `gen_${Math.random().toString(36).slice(2, 8)}`, ...b });
  ed.hasBlockSelection = () => ed.selectedBlockIds.size > 0;

  const editables = new Map();
  for (const blk of ed.blocks) {
    const row = doc.createElement("div");
    row.className = "block-row";
    row.dataset.id = blk.id;
    const editable = doc.createElement("div");
    editable.className = "block-editable";
    editable.innerHTML = inlineMarkdownToHtml(blk.content || "", ed.getPageLookup());
    const origDispatch = editable.dispatchEvent.bind(editable);
    editable.dispatchEvent = (evt) => {
      if (evt && typeof evt === "object" && !evt.target) {
        try {
          evt.target = editable;
        } catch {
          return origDispatch({ type: evt.type, bubbles: evt.bubbles, target: editable });
        }
      }
      return origDispatch(evt);
    };
    row.appendChild(editable);
    body.appendChild(row);
    ed._mountedRows.set(blk.id, row);
    editables.set(blk.id, editable);
    ed.attachEditableHandlers(editable, blk.id);
  }

  return { ed, doc, body, selection, editables, events };
}

function setCaret(doc, selection, node, offset) {
  const r = doc.createRange();
  r.setStart(node, offset);
  r.collapse(true);
  selection.removeAllRanges();
  selection.addRange(r);
}

function makeClipboard({ text = "", html = "", image = null } = {}) {
  return {
    items: image ? [{ type: image.type, getAsFile: () => image }] : [],
    files: image ? [image] : [],
    getData(kind) {
      if (kind === "text/plain") return text;
      if (kind === "text/html") return html;
      return "";
    },
  };
}

function makeEvent(type, props = {}) {
  const ev = {
    type,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.propagationStopped = true;
    },
    ...props,
  };
  return ev;
}

test("attachEditableHandlers attaches all 11 listeners in exact original order", () => {
  const attached = [];
  const fakeEditable = {
    addEventListener(type) {
      attached.push(type);
    },
  };
  const ed = Object.create(BlockEditor.prototype);
  ed.attachEditableHandlers(fakeEditable, "b1");
  assert.deepEqual(attached, [
    "click",
    "cut",
    "paste",
    "compositionstart",
    "compositionend",
    "input",
    "focus",
    "blur",
    "beforeinput",
    "cut",
    "keydown",
  ]);
});

test("createEditableBlockState returns isolated per-block state objects", () => {
  const a = createEditableBlockState();
  const b = createEditableBlockState();
  a.localComposing = true;
  a.forceNonCoalesceNextInput = true;
  a.pendingGiantEdit = { x: 1 };
  a.suppressNextCompositionInput = true;
  assert.equal(b.localComposing, false);
  assert.equal(b.forceNonCoalesceNextInput, false);
  assert.equal(b.pendingGiantEdit, null);
  assert.equal(b.suppressNextCompositionInput, false);

  // Also verify via two attached editables in one BlockEditor instance.
  const { ed, doc, selection, editables } = makeHarness([
    { id: "b1", type: "paragraph", content: "one" },
    { id: "b2", type: "paragraph", content: "two" },
  ]);
  const e1 = editables.get("b1");
  const e2 = editables.get("b2");
  setCaret(doc, selection, e1.firstChild, 1);
  e1.dispatchEvent(makeEvent("compositionstart"));
  assert.equal(ed._composingBlockId, "b1");

  // Input on b2 must NOT be suppressed by b1's localComposing flag.
  e2.firstChild.nodeValue = "twoX";
  setCaret(doc, selection, e2.firstChild, 4);
  e2.dispatchEvent(makeEvent("input", { inputType: "insertText" }));
  assert.equal(ed.blocks[1].content, "twoX");
});

test("click handles inline math and wiki links in edit mode and Read Mode", () => {
  const { doc, body, editables, events } = makeHarness([
    { id: "b1", type: "paragraph", content: "[[Target|Label]]" },
  ]);
  const editable = editables.get("b1");
  const mathSpan = doc.createElement("span");
  mathSpan.className = "sw-inline-math";
  editable.appendChild(mathSpan);
  const linkSpan = editable.querySelector(".page-link");
  assert.ok(linkSpan);

  // Edit mode: link opens, Ctrl+click link ignored, math opens popover.
  editable.dispatchEvent(makeEvent("click", { target: linkSpan, ctrlKey: false }));
  assert.deepEqual(events.openedLinks, ["Target"]);
  editable.dispatchEvent(makeEvent("click", { target: linkSpan, ctrlKey: true }));
  assert.deepEqual(events.openedLinks, ["Target"]);
  editable.dispatchEvent(makeEvent("click", { target: mathSpan }));
  assert.equal(events.openedMath.length, 1);

  // Read Mode: link still opens, math popover is blocked by Read Mode guard.
  const rm = makeHarness([{ id: "r1", type: "paragraph", content: "[[ReadTarget|Label]]" }], {
    readOnly: true,
  });
  const rmEditable = rm.editables.get("r1");
  const rmMath = rm.doc.createElement("span");
  rmMath.className = "sw-inline-math";
  rmEditable.appendChild(rmMath);
  const rmLink = rmEditable.querySelector(".page-link");
  rmEditable.dispatchEvent(makeEvent("click", { target: rmLink }));
  assert.deepEqual(rm.events.openedLinks, ["ReadTarget"]);
  rmEditable.dispatchEvent(makeEvent("click", { target: rmMath }));
  assert.equal(rm.events.openedMath.length, 0);
  assert.equal(rm.events.readOnlyGuards, 1);
  assert.ok(body);
});

test("focus toggles spellcheck off for giant blocks and blur always disables it", () => {
  const { editables } = makeHarness([
    { id: "normal", type: "paragraph", content: "short" },
    { id: "giant", type: "paragraph", content: "long" },
  ]);
  const normal = editables.get("normal");
  const giant = editables.get("giant");
  giant.classList.add("is-giant-block");

  normal.dispatchEvent(makeEvent("focus"));
  assert.equal(normal.spellcheck, true);
  assert.equal(normal.getAttribute("spellcheck"), "true");

  normal.dispatchEvent(makeEvent("blur", { relatedTarget: giant }));
  assert.equal(normal.spellcheck, false);
  assert.equal(normal.getAttribute("spellcheck"), "false");

  giant.dispatchEvent(makeEvent("focus"));
  assert.equal(giant.spellcheck, false);
  assert.equal(giant.getAttribute("spellcheck"), "false");
});

test("cut respects Read Mode guard, multi-block cut, oversized cut, and leaves normal cut native", () => {
  // Read Mode blocks cut in first listener.
  const rm = makeHarness([{ id: "b1", type: "paragraph", content: "hello" }], { readOnly: true });
  const rmCut = makeEvent("cut");
  rm.editables.get("b1").dispatchEvent(rmCut);
  assert.equal(rmCut.defaultPrevented, true);
  assert.equal(rm.events.readOnlyGuards, 1);

  // Normal single-block cut stays unprevented for native cut.
  const h = makeHarness([{ id: "b1", type: "paragraph", content: "hello world" }]);
  const normalCut = makeEvent("cut");
  h.editables.get("b1").dispatchEvent(normalCut);
  assert.equal(normalCut.defaultPrevented, false);

  // Multi-block selection cut runs through second cut listener.
  h.ed.selectedBlockIds.add("b1");
  const multiCut = makeEvent("cut");
  h.editables.get("b1").dispatchEvent(multiCut);
  assert.equal(multiCut.defaultPrevented, true);
  assert.deepEqual(h.events.cuts, ["b1"]);

  // Oversized selection cut delegates to _runOversizedEditableSelectionEdit.
  h.ed.selectedBlockIds.clear();
  h.ed.getOversizedEditableEditInfo = () => ({ estimatedBytes: 9999999 });
  const bigCut = makeEvent("cut");
  h.editables.get("b1").dispatchEvent(bigCut);
  assert.equal(bigCut.defaultPrevented, true);
  assert.equal(h.events.oversizedEdits.length, 1);
  assert.equal(h.events.oversizedEdits[0].meta.action, "cut_text");
});

test("paste handles plain text (non-coalescing), table, markdown, image, Ctrl+Shift+V, full selection, Read Mode, and stale async cancel", async () => {
  // Read Mode blocks paste.
  const rm = makeHarness([{ id: "b1", type: "paragraph", content: "hello" }], { readOnly: true });
  const rmPaste = makeEvent("paste", { clipboardData: makeClipboard({ text: "x" }) });
  await rm.ed._handleEditablePaste(rm.editables.get("b1"), "b1", createEditableBlockState(), rmPaste);
  assert.equal(rmPaste.defaultPrevented, true);
  assert.equal(rm.events.readOnlyGuards, 1);

  // Clipboard image paste delegates to insertImageFromFile.
  const imgH = makeHarness([{ id: "b1", type: "paragraph", content: "hello" }]);
  const fakeImg = { name: "clip.png", type: "image/png" };
  await imgH.ed._handleEditablePaste(
    imgH.editables.get("b1"),
    "b1",
    createEditableBlockState(),
    makeEvent("paste", { clipboardData: makeClipboard({ image: fakeImg }) })
  );
  assert.deepEqual(imgH.events.insertedImages, [{ name: "clip.png", blockId: "b1" }]);

  // Plain text paste sets forceNonCoalesceNextInput so input records coalesce: false.
  const plainH = makeHarness([{ id: "b1", type: "paragraph", content: "hello " }]);
  const pe = plainH.editables.get("b1");
  setCaret(plainH.doc, plainH.selection, pe.firstChild, 6);
  const pPaste = makeEvent("paste", { clipboardData: makeClipboard({ text: "world", html: "<b>world</b>" }) });
  pe.dispatchEvent(pPaste);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(plainH.ed.blocks[0].content, "hello world");
  assert.equal(plainH.events.undo.length, 1);
  assert.equal(plainH.events.undo[0].coalesce, false);

  // Paste over full selection replaces content cleanly with non-coalesced undo.
  const allH = makeHarness([{ id: "b1", type: "paragraph", content: "old text" }]);
  const ae = allH.editables.get("b1");
  const allRange = allH.doc.createRange();
  allRange.selectNodeContents(ae);
  allH.selection.removeAllRanges();
  allH.selection.addRange(allRange);
  await allH.ed._handleEditablePaste(
    ae,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", { clipboardData: makeClipboard({ text: "new text" }) })
  );
  assert.equal(allH.ed.blocks[0].content, "new text");
  assert.equal(allH.events.undo[0].coalesce, false);

  // Markdown table paste creates a table block replacing empty paragraph.
  const tblH = makeHarness([{ id: "b1", type: "paragraph", content: "" }]);
  const te = tblH.editables.get("b1");
  setCaret(tblH.doc, tblH.selection, te, 0);
  await tblH.ed._handleEditablePaste(
    te,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", {
      clipboardData: makeClipboard({ text: "| A | B |\n| --- | --- |\n| 1 | 2 |" }),
    })
  );
  assert.equal(tblH.ed.blocks[0].type, "table");
  assert.deepEqual(tblH.ed.blocks[0].rows, [
    ["A", "B"],
    ["1", "2"],
  ]);

  // Ctrl+Shift+V (_pastePlainNext) skips table parsing and inserts literal text.
  const cpH = makeHarness([{ id: "b1", type: "paragraph", content: "" }]);
  const ce = cpH.editables.get("b1");
  setCaret(cpH.doc, cpH.selection, ce, 0);
  cpH.ed._pastePlainNext = true;
  await cpH.ed._handleEditablePaste(
    ce,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", {
      clipboardData: makeClipboard({ text: "| A | B |\n| --- | --- |\n| 1 | 2 |" }),
    })
  );
  assert.equal(cpH.ed.blocks[0].type, "paragraph");
  assert.equal(cpH.ed._pastePlainNext, false);

  // Multi-paragraph markdown paste uses onParseMarkdown; stale docGen cancels it.
  const mdH = makeHarness([{ id: "b1", type: "paragraph", content: "" }]);
  const me = mdH.editables.get("b1");
  setCaret(mdH.doc, mdH.selection, me, 0);
  mdH.ed.onParseMarkdown = async () => [
    { type: "paragraph", content: "first" },
    { type: "bullet_list", content: "item" },
  ];
  await mdH.ed._handleEditablePaste(
    me,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", { clipboardData: makeClipboard({ text: "first\n\n- item" }) })
  );
  assert.equal(mdH.ed.blocks.length, 2);
  assert.equal(mdH.ed.blocks[0].content, "first");
  assert.equal(mdH.ed.blocks[1].type, "bullet_list");

  const staleH = makeHarness([{ id: "b1", type: "paragraph", content: "" }]);
  const se = staleH.editables.get("b1");
  setCaret(staleH.doc, staleH.selection, se, 0);
  staleH.ed.onParseMarkdown = async () => {
    staleH.ed.docGen += 1;
    return [{ type: "paragraph", content: "should not land" }];
  };
  await staleH.ed._handleEditablePaste(
    se,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", { clipboardData: makeClipboard({ text: "a\n\nb" }) })
  );
  assert.equal(staleH.ed.blocks[0].content, "");

  // Giant paragraph paste keeps block content intact when inline paste runs.
  const gText = "a".repeat(GIANT_BLOCK_CHAR_THRESHOLD + 5);
  const gH = makeHarness([{ id: "b1", type: "paragraph", content: gText }]);
  const ge = gH.editables.get("b1");
  setCaret(gH.doc, gH.selection, ge.firstChild, 10);
  await gH.ed._handleEditablePaste(
    ge,
    "b1",
    createEditableBlockState(),
    makeEvent("paste", { clipboardData: makeClipboard({ text: "Z" }) })
  );
  assert.equal(gH.ed.blocks[0].content.length, gText.length + 1);
  assert.equal(gH.ed.blocks[0].content[10], "Z");
});

test("composition handles normal commit, cancel, blur mid-composition, and pending bold marks", () => {
  // Normal commit records non-coalesced undo and suppresses immediate insertCompositionText input.
  const h = makeHarness([{ id: "b1", type: "paragraph", content: "hi " }]);
  const el = h.editables.get("b1");
  setCaret(h.doc, h.selection, el.firstChild, 3);
  el.dispatchEvent(makeEvent("compositionstart"));
  assert.equal(h.ed._isComposing, true);
  el.firstChild.nodeValue = "hi 日本";
  setCaret(h.doc, h.selection, el.firstChild, 5);
  el.dispatchEvent(makeEvent("compositionend", { data: "日本" }));
  assert.equal(h.ed._isComposing, false);
  assert.equal(h.ed.blocks[0].content, "hi 日本");
  assert.equal(h.events.undo.length, 1);
  assert.equal(h.events.undo[0].coalesce, false);

  // Cancelled composition restores previous DOM/caret without dirtying.
  const cancelH = makeHarness([{ id: "b1", type: "paragraph", content: "keep" }]);
  const cel = cancelH.editables.get("b1");
  setCaret(cancelH.doc, cancelH.selection, cel.firstChild, 4);
  cel.dispatchEvent(makeEvent("compositionstart"));
  cel.firstChild.nodeValue = "keepTEMP";
  cel.dispatchEvent(makeEvent("compositionend", { data: "" }));
  assert.equal(cancelH.ed.blocks[0].content, "keep");
  assert.equal(cel.textContent, "keep");
  assert.equal(getCaretOffsetInText(cel), 4);
  assert.equal(cancelH.events.dirty.length, 0);

  // Blur mid-composition restores previous content and clears _isComposing.
  const blurH = makeHarness([{ id: "b1", type: "paragraph", content: "orig" }]);
  const bel = blurH.editables.get("b1");
  setCaret(blurH.doc, blurH.selection, bel.firstChild, 4);
  bel.dispatchEvent(makeEvent("compositionstart"));
  bel.firstChild.nodeValue = "origDraft";
  bel.dispatchEvent(makeEvent("blur", { relatedTarget: blurH.doc.createElement("div") }));
  assert.equal(blurH.ed._isComposing, false);
  assert.equal(blurH.ed._composingBlockId, null);
  assert.equal(bel.textContent, "orig");
  assert.equal(blurH.ed.blocks[0].content, "orig");

  // Pending bold marks captured at compositionstart are applied on commit.
  const boldH = makeHarness([{ id: "b1", type: "paragraph", content: "hi " }]);
  const boldEl = boldH.editables.get("b1");
  setCaret(boldH.doc, boldH.selection, boldEl.firstChild, 3);
  boldH.ed._pendingInlineMarks = { editable: boldEl, marks: { STRONG: true } };
  boldEl.dispatchEvent(makeEvent("compositionstart"));
  assert.equal(boldH.ed._pendingInlineMarks, null);
  boldEl.firstChild.nodeValue = "hi 漢";
  setCaret(boldH.doc, boldH.selection, boldEl.firstChild, 4);
  boldEl.dispatchEvent(makeEvent("compositionend", { data: "漢" }));
  assert.equal(boldH.ed.blocks[0].content, "hi **漢**");
});
