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
import {
  GIANT_BLOCK_CHAR_THRESHOLD,
  gcBitAdd,
  getCaretOffsetInText,
} from "../../ui/editor/helpers.js";
import { domToInlineMarkdown, GIANT_CHUNK_CHARS, inlineMarkdownToHtml } from "../../ui/inline.js";

function makeHarness(blocks, { readOnly = false } = {}) {
  const { doc, body, selection } = installMiniDom();
  globalThis.CSS = { escape: (s) => String(s) };
  const log = [];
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
  ed._typingGroupSeq = 0;
  ed._selectAllBlockId = null;
  ed._selectAllAt = 0;
  ed._spaceInlineAiDismissedId = null;
  ed.autoDetectedCodeIds = new Set();
  ed.editingMathIds = new Set();
  ed.selectedBlockIds = new Set();
  ed.collapsedIds = new Set();
  ed.slashState = { active: false, blockId: null };
  ed.linkAutocomplete = {
    active: false,
    isOpen: () => false,
    handleKeyDown: () => false,
    inspectCaret: () => {},
  };
  ed.handleSlashKeyDown = () => false;
  ed.openSlashMenu = (id, _el, q) => { ed.slashState = { active: true, blockId: id, q }; log.push(`slash:${q}`); };
  ed.closeSlashMenu = () => { ed.slashState = { active: false, blockId: null }; log.push("slashClose"); };
  ed.inlineAi = { hasReadyProfile: () => false };
  ed._caretRevealRaf = null;
  ed._caretRevealCleanup = null;
  ed._mountedRows = new Map();
  ed.getDocContext = () => ({ docGen: ed.docGen, docRev: ed._docRevision });
  ed._isDocContextStillValid = () => true;
  ed.getPageLookup = () => new Map();
  ed._guardReadOnly = () => { if (ed.readOnly) { log.push("guardReadOnly"); return true; } return false; };
  ed._clearPendingInlineMarks = () => { ed._pendingInlineMarks = null; log.push("clearPending"); };
  ed.toggleInlineTag = (tag) => log.push(`toggle:${tag}`);
  ed.selectAllBlocks = () => log.push("selectAllBlocks");
  ed.deleteSelectedBlocks = () => log.push("deleteSelected");
  ed.cutBlocksToClipboard = (id) => log.push(`cutBlocks:${id}`);
  ed.focusBlock = (id, at) => log.push(`focus:${id}:${at}`);
  ed.getOversizedEditableEditInfo = () => null;
  ed.estimateTxBytes = () => 64;
  ed._syncGiantBlockClass = () => {};
  ed._markGiantChunkDirty = () => { log.push("giantDirty"); };
  ed._invalidateGiantChunkState = () => { log.push("giantInvalidate"); };
  ed._flushGiantChunkContent = () => { log.push("giantFlush"); };
  ed.onCollapseChange = () => log.push("collapseChange");
  ed.getCollapsedIndices = () => Array.from(ed.collapsedIds);
  ed._readBlockContentFromEditable = (el) => domToInlineMarkdown(el);
  ed._renderEditableHtml = (el, md) => { el.innerHTML = inlineMarkdownToHtml(md || "", ed.getPageLookup()); };
  ed.render = (focusId, focusAt, offset) => {
    log.push(`render:${focusId}:${JSON.stringify(focusAt)}${offset !== undefined ? `:${offset}` : ""}`);
    ed.rebuildIndexMap();
  };
  ed.recordTextUndo = (id, field, prev, next, opts) => {
    log.push(`undo:${id}:${field}:${prev}->${next}:${opts?.coalesce}`);
  };
  ed.recordUndoTransaction = (ops, beforeSel, afterSel, opts) => {
    log.push(`tx:${ops.map((o) => o.kind).join("+")}:${beforeSel?.offset}->${afterSel?.offset}:${opts?.coalesceKey ?? "none"}`);
  };
  ed.withBlockUndo = (_id, fn) => { fn(); ed.rebuildIndexMap(); };
  ed.withSpliceUndo = (_s, _d, fn) => { fn(); ed.rebuildIndexMap(); };
  ed.onDirty = (mode, meta) => log.push(`dirty:${mode || "manual"}:${meta?.blockId || ""}`);
  ed.captureSelState = () => ({ blockId: ed.blocks[0]?.id || null, offset: 0, selectedIds: null });
  ed.hasBlockSelection = () => ed.selectedBlockIds.size > 0;
  ed.computeVisibility = () => {
    const visible = ed.blocks.map(() => true);
    const depths = ed.blocks.map(() => 0);
    let collapsedLevel = null;
    for (let i = 0; i < ed.blocks.length; i++) {
      const b = ed.blocks[i];
      if (b.type === "heading") {
        if (collapsedLevel !== null && b.level <= collapsedLevel) collapsedLevel = null;
        if (collapsedLevel !== null) visible[i] = false;
        else if (ed.collapsedIds.has(b.id)) collapsedLevel = b.level;
        depths[i] = b.level;
      } else if (collapsedLevel !== null) {
        visible[i] = false;
      }
    }
    return { visible, depths };
  };

  const editables = new Map();
  for (const blk of ed.blocks) {
    const row = doc.createElement("div");
    row.className = "block-row";
    row.dataset.id = blk.id;
    const el = doc.createElement("div");
    el.className = "block-editable";
    el.innerHTML = inlineMarkdownToHtml(blk.content || "", ed.getPageLookup());
    row.appendChild(el);
    body.appendChild(row);
    ed._mountedRows.set(blk.id, row);
    editables.set(blk.id, el);
    ed.attachEditableHandlers(el, blk.id);
  }
  return { ed, doc, body, selection, editables, log };
}

function setCaret(doc, sel, node, off) {
  const r = doc.createRange();
  r.setStart(node, off);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

function ev(type, props = {}) {
  const e = {
    type,
    key: "",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() { e.defaultPrevented = true; },
    stopPropagation() { e.propagationStopped = true; },
    ...props,
  };
  return e;
}

test("typing input triggers convert paragraphs for heading, code, divider, todo, bullet, numbered, quote, and slash", () => {
  const cases = [
    ["# Title", (b) => b.type === "heading" && b.level === 1 && b.content === "Title"],
    ["```js ", (b) => b.type === "code" && b.language === "javascript"],
    ["--- ", (b) => b.type === "divider"],
    ["- [x] done", (b) => b.type === "todo" && b.checked === true && b.content === "done"],
    ["- item", (b) => b.type === "bullet_list" && b.content === "item"],
    ["1. first", (b) => b.type === "numbered_list" && b.content === "first"],
    ["> note", (b) => b.type === "quote" && b.content === "note"],
  ];
  for (const [text, check] of cases) {
    const h = makeHarness([{ id: "p1", type: "paragraph", content: "" }]);
    const el = h.editables.get("p1");
    el.textContent = text;
    setCaret(h.doc, h.selection, el.firstChild, text.length);
    el.dispatchEvent(ev("input", { inputType: "insertText" }));
    assert.equal(check(h.ed.blocks[0]), true, `Trigger failed for ${JSON.stringify(text)}: ${JSON.stringify(h.ed.blocks[0])}`);
  }

  // Slash trigger
  const sH = makeHarness([{ id: "p1", type: "paragraph", content: "" }]);
  const sel = sH.editables.get("p1");
  sel.textContent = "/head";
  setCaret(sH.doc, sH.selection, sel.firstChild, 5);
  sel.dispatchEvent(ev("input", { inputType: "insertText" }));
  assert.equal(sH.ed.slashState.active, true);
  assert.equal(sH.ed.slashState.q, "head");

  // Read Mode blocks input
  const rH = makeHarness([{ id: "p1", type: "paragraph", content: "keep" }], { readOnly: true });
  const rel = rH.editables.get("p1");
  rel.textContent = "changed";
  rel.dispatchEvent(ev("input", { inputType: "insertText" }));
  assert.equal(rH.ed.blocks[0].content, "keep");
  assert.ok(rH.log.includes("guardReadOnly"));
});

test("typing beforeinput + input giant-block single-chunk fast path updates Fenwick state and coalesces undo", () => {
  const totalChars = GIANT_BLOCK_CHAR_THRESHOLD + 20;
  const fullText = "x".repeat(totalChars);
  const h = makeHarness([{ id: "g1", type: "paragraph", content: fullText }]);
  const el = h.editables.get("g1");
  el.classList.add("is-giant-block");
  el.innerHTML = "";
  const chunks = [];
  const texts = [];
  for (let off = 0, ci = 0; off < fullText.length; off += GIANT_CHUNK_CHARS, ci++) {
    const piece = fullText.slice(off, off + GIANT_CHUNK_CHARS);
    const ch = h.doc.createElement("span");
    ch.className = "sw-giant-chunk";
    ch._swChunkIdx = ci;
    ch.textContent = piece;
    el.appendChild(ch);
    chunks.push(ch);
    texts.push(piece);
  }
  const bit = new Array(chunks.length + 1).fill(0);
  texts.forEach((t, i) => gcBitAdd(bit, i, t.length));
  el._swGiantChunks = {
    chunks,
    texts,
    bit,
    totalLen: fullText.length,
    content: fullText,
    dirty: false,
  };

  const chunk = chunks[0];
  setCaret(h.doc, h.selection, chunk.firstChild, 10);
  el.dispatchEvent(ev("beforeinput", { inputType: "insertText", data: "Z" }));
  chunk.firstChild.nodeValue = `${texts[0].slice(0, 10)}Z${texts[0].slice(10)}`;
  setCaret(h.doc, h.selection, chunk.firstChild, 11);
  el.dispatchEvent(ev("input", { inputType: "insertText" }));

  assert.equal(el._swGiantChunks.totalLen, totalChars + 1);
  assert.equal(el._swGiantChunks.texts[0][10], "Z");
  assert.ok(h.log.includes("giantDirty"));
  assert.ok(h.log.some((entry) => entry.startsWith("tx:text:10->11:g1:content:")));
});

test("keys priority order, shortcuts, Ctrl+A twice, Tab/Shift+Tab, and arrows over collapsed heading", () => {
  // Composing blocks Ctrl+B
  const cH = makeHarness([{ id: "p1", type: "paragraph", content: "hi" }]);
  const cel = cH.editables.get("p1");
  cel.dispatchEvent(ev("compositionstart"));
  cel.dispatchEvent(ev("keydown", { key: "b", ctrlKey: true }));
  assert.ok(!cH.log.includes("toggle:STRONG"));

  // Shortcuts: Ctrl+B, I, Shift+X, E, Shift+V
  const sH = makeHarness([{ id: "p1", type: "paragraph", content: "hi" }]);
  const sel = sH.editables.get("p1");
  setCaret(sH.doc, sH.selection, sel.firstChild, 1);
  sel.dispatchEvent(ev("keydown", { key: "b", ctrlKey: true }));
  sel.dispatchEvent(ev("keydown", { key: "i", ctrlKey: true }));
  sel.dispatchEvent(ev("keydown", { key: "x", ctrlKey: true, shiftKey: true }));
  sel.dispatchEvent(ev("keydown", { key: "e", ctrlKey: true }));
  sel.dispatchEvent(ev("keydown", { key: "v", ctrlKey: true, shiftKey: true }));
  assert.deepEqual(
    sH.log.filter((l) => l.startsWith("toggle:")),
    ["toggle:STRONG", "toggle:EM", "toggle:DEL", "toggle:CODE"]
  );
  assert.equal(sH.ed._pastePlainNext, true);
  if (sH.ed._pastePlainTimer) clearTimeout(sH.ed._pastePlainTimer);

  // Ctrl+A once selects block contents, twice selects all blocks
  const aH = makeHarness([{ id: "p1", type: "paragraph", content: "hello" }, { id: "p2", type: "paragraph", content: "world" }]);
  const ael = aH.editables.get("p1");
  setCaret(aH.doc, aH.selection, ael.firstChild, 2);
  ael.dispatchEvent(ev("keydown", { key: "a", ctrlKey: true }));
  assert.ok(!aH.log.includes("selectAllBlocks"));
  ael.dispatchEvent(ev("keydown", { key: "a", ctrlKey: true }));
  assert.ok(aH.log.includes("selectAllBlocks"));

  // Tab and Shift+Tab on bullet list; no-op on heading
  const tH = makeHarness([
    { id: "h1", type: "heading", level: 1, content: "Title" },
    { id: "l1", type: "bullet_list", content: "Item" },
  ]);
  const hel = tH.editables.get("h1");
  const lel = tH.editables.get("l1");
  setCaret(tH.doc, tH.selection, hel.firstChild, 0);
  const hTab = ev("keydown", { key: "Tab" });
  hel.dispatchEvent(hTab);
  assert.equal(hTab.defaultPrevented, false);

  setCaret(tH.doc, tH.selection, lel.firstChild, 2);
  lel.dispatchEvent(ev("keydown", { key: "Tab" }));
  assert.equal(tH.ed.blocks[1].indent, 2);
  lel.dispatchEvent(ev("keydown", { key: "Tab", shiftKey: true }));
  assert.equal(tH.ed.blocks[1].indent, undefined);

  // ArrowDown / ArrowUp skip collapsed heading children
  const arH = makeHarness([
    { id: "h1", type: "heading", level: 1, content: "Top" },
    { id: "hidden", type: "paragraph", content: "inside" },
    { id: "after", type: "heading", level: 1, content: "below" },
  ]);
  arH.ed.collapsedIds.add("h1");
  const h1El = arH.editables.get("h1");
  setCaret(arH.doc, arH.selection, h1El.firstChild, 3);
  h1El.dispatchEvent(ev("keydown", { key: "ArrowDown" }));
  assert.ok(arH.log.includes("focus:after:start"));
  const afterEl = arH.editables.get("after");
  setCaret(arH.doc, arH.selection, afterEl.firstChild, 0);
  afterEl.dispatchEvent(ev("keydown", { key: "ArrowUp" }));
  assert.ok(arH.log.includes("focus:h1:end"));
});

test("key-enter handles split, list continuation, empty list unwrap, Shift+Enter, math, code, divider, and table", () => {
  // Middle split
  const h = makeHarness([{ id: "p1", type: "paragraph", content: "hello world" }]);
  const el = h.editables.get("p1");
  setCaret(h.doc, h.selection, el.firstChild, 5);
  el.dispatchEvent(ev("keydown", { key: "Enter" }));
  assert.equal(h.ed.blocks.length, 2);
  assert.equal(h.ed.blocks[0].content, "hello");
  assert.equal(h.ed.blocks[1].content, " world");

  // Shift+Enter keeps soft newline unprevented
  const sh = makeHarness([{ id: "p1", type: "paragraph", content: "soft" }]);
  const shel = sh.editables.get("p1");
  setCaret(sh.doc, sh.selection, shel.firstChild, 2);
  const shEv = ev("keydown", { key: "Enter", shiftKey: true });
  shel.dispatchEvent(shEv);
  assert.equal(shEv.defaultPrevented, false);

  // Empty bullet list -> paragraph
  const elH = makeHarness([{ id: "l1", type: "bullet_list", content: "" }]);
  const lel = elH.editables.get("l1");
  setCaret(elH.doc, elH.selection, lel, 0);
  lel.dispatchEvent(ev("keydown", { key: "Enter" }));
  assert.equal(elH.ed.blocks[0].type, "paragraph");

  // Non-empty todo continues with unchecked todo
  const tdH = makeHarness([{ id: "t1", type: "todo", checked: true, content: "task" }]);
  const tel = tdH.editables.get("t1");
  setCaret(tdH.doc, tdH.selection, tel.firstChild, 4);
  tel.dispatchEvent(ev("keydown", { key: "Enter" }));
  assert.equal(tdH.ed.blocks[1].type, "todo");
  assert.equal(tdH.ed.blocks[1].checked, false);

  // $$ -> math, ```py -> code, --- -> divider + paragraph, | A | B | -> table
  for (const [md, verify] of [
    ["$$", (bs) => bs[0].type === "math"],
    ["```py", (bs) => bs[0].type === "code" && bs[0].language === "py"],
    ["---", (bs) => bs[0].type === "divider" && bs[1]?.type === "paragraph"],
    ["| A | B |", (bs) => bs[0].type === "table" && bs[0].rows[0][0] === "A"],
  ]) {
    const kH = makeHarness([{ id: "p1", type: "paragraph", content: md }]);
    const kel = kH.editables.get("p1");
    setCaret(kH.doc, kH.selection, kel.firstChild, md.length);
    kel.dispatchEvent(ev("keydown", { key: "Enter" }));
    assert.equal(verify(kH.ed.blocks), true, `Enter trigger failed for ${md}: ${JSON.stringify(kH.ed.blocks)}`);
  }
});

test("key-backspace handles page-link delete, block unwrap, merge with previous paragraph, and non-text prev block", () => {
  // Preceding .page-link removal
  const linkH = makeHarness([{ id: "p1", type: "paragraph", content: "[[Target|Lbl]] tail" }]);
  const linkEl = linkH.editables.get("p1");
  const afterLink = linkEl.lastChild;
  setCaret(linkH.doc, linkH.selection, afterLink, 0);
  linkEl.dispatchEvent(ev("keydown", { key: "Backspace" }));
  assert.equal(linkH.ed.blocks[0].content, " tail");

  // Offset 0 heading -> paragraph
  const hH = makeHarness([{ id: "h1", type: "heading", level: 2, content: "Heading" }]);
  const hel = hH.editables.get("h1");
  setCaret(hH.doc, hH.selection, hel.firstChild, 0);
  hel.dispatchEvent(ev("keydown", { key: "Backspace" }));
  assert.equal(hH.ed.blocks[0].type, "paragraph");
  assert.equal(hH.ed.blocks[0].content, "Heading");

  // Offset 0 paragraph merges with previous paragraph
  const mH = makeHarness([
    { id: "p1", type: "paragraph", content: "alpha" },
    { id: "p2", type: "paragraph", content: "beta" },
  ]);
  const p2El = mH.editables.get("p2");
  setCaret(mH.doc, mH.selection, p2El.firstChild, 0);
  p2El.dispatchEvent(ev("keydown", { key: "Backspace" }));
  assert.equal(mH.ed.blocks.length, 1);
  assert.equal(mH.ed.blocks[0].content, "alphabeta");

  // Offset 0 empty paragraph after image removes empty paragraph and focuses image
  const iH = makeHarness([
    { id: "img1", type: "image", src: "a.png", alt: "" },
    { id: "p2", type: "paragraph", content: "" },
  ]);
  const iEl = iH.editables.get("p2");
  setCaret(iH.doc, iH.selection, iEl, 0);
  iEl.dispatchEvent(ev("keydown", { key: "Backspace" }));
  assert.equal(iH.ed.blocks.length, 1);
  assert.ok(iH.log.includes("render:img1:\"end\""));
  assert.equal(getCaretOffsetInText(iEl), 0);
});
