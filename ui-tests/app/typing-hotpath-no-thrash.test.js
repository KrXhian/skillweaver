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
import { createStatusHandlers } from "../../ui/app/status.js";
import { editorFormatBarMethods } from "../../ui/editor/format-bar.js";

function makeTrackedEl(initialText = "") {
  let _text = initialText;
  let _title = "";
  let _hidden = false;
  const attrs = new Map();
  const classes = new Set();
  let textWrites = 0;
  let titleWrites = 0;
  let hiddenWrites = 0;
  let colorDeletes = 0;
  let bgDeletes = 0;
  const datasetData = {};
  const dataset = new Proxy(datasetData, {
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
    deleteProperty(target, prop) {
      if (prop === "color") colorDeletes++;
      if (prop === "bg") bgDeletes++;
      delete target[prop];
      return true;
    },
  });
  return {
    dataset,
    disabled: false,
    get textContent() { return _text; },
    set textContent(v) { textWrites++; _text = String(v); },
    get title() { return _title; },
    set title(v) { titleWrites++; _title = String(v); },
    get hidden() { return _hidden; },
    set hidden(v) { hiddenWrites++; _hidden = Boolean(v); },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, f) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    counts: () => ({ textWrites, titleWrites, hiddenWrites, colorDeletes, bgDeletes }),
    resetCounts: () => {
      textWrites = 0;
      titleWrites = 0;
      hiddenWrites = 0;
      colorDeletes = 0;
      bgDeletes = 0;
    },
  };
}

test("P1-1/P1-2: syncFormatBarState skips no-op label and color dataset writes", () => {
  globalThis.window = {
    getSelection: () => ({ rangeCount: 0, isCollapsed: true }),
  };
  globalThis.Node = { ELEMENT_NODE: 1 };

  const fmtHeadingLabel = makeTrackedEl("Text");
  const fmtColorBtn = makeTrackedEl("");
  const fmtHeadingBtn = makeTrackedEl("");
  const fmtUndoBtn = makeTrackedEl("");
  const fmtRedoBtn = makeTrackedEl("");
  const ctx = {
    formatBarEl: { hidden: false },
    undoStack: [],
    redoStack: [],
    fmtUndoBtn,
    fmtRedoBtn,
    fmtBoldBtn: makeTrackedEl(""),
    fmtItalicBtn: makeTrackedEl(""),
    fmtStrikeBtn: makeTrackedEl(""),
    fmtCodeBtn: makeTrackedEl(""),
    fmtHighlightBtn: makeTrackedEl(""),
    fmtLinkBtn: makeTrackedEl(""),
    fmtMathBtn: makeTrackedEl(""),
    fmtColorBtn,
    fmtHeadingBtn,
    fmtHeadingLabel,
    fmtBulletBtn: makeTrackedEl(""),
    fmtNumberedBtn: makeTrackedEl(""),
    fmtTodoBtn: makeTrackedEl(""),
    fmtCodeBlockBtn: makeTrackedEl(""),
    fmtMathBlockBtn: makeTrackedEl(""),
    fmtTableBtn: makeTrackedEl(""),
    fmtMoreBtn: makeTrackedEl(""),
    selectedBlockIds: new Set(),
    containerEl: { contains: () => false },
    getActiveOrFallbackBlock: () => ({ idx: 0, block: { id: "h1", type: "heading", level: 1, content: "Section" } }),
  };

  editorFormatBarMethods.syncFormatBarState.call(ctx);
  assert.equal(fmtHeadingLabel.textContent, "H1");
  fmtHeadingLabel.resetCounts();
  fmtColorBtn.resetCounts();

  // Subsequent keystrokes while still on H1 with no inline color must perform zero DOM writes/deletes.
  editorFormatBarMethods.syncFormatBarState.call(ctx);
  editorFormatBarMethods.syncFormatBarState.call(ctx);
  assert.equal(fmtHeadingLabel.counts().textWrites, 0);
  assert.equal(fmtColorBtn.counts().colorDeletes, 0);
  assert.equal(fmtColorBtn.counts().bgDeletes, 0);
});

test("P1-1/P1-2: updateStatusBarMetrics skips redundant DOM writes and scheduleStatusSelectionUpdate ignores collapsed caret", async () => {
  let mockSel = {
    rangeCount: 1,
    isCollapsed: true,
    anchorNode: {},
    focusNode: {},
    anchorOffset: 0,
    focusOffset: 0,
    getRangeAt: () => ({ commonAncestorContainer: {} }),
    toString: () => "",
  };
  globalThis.window = {
    getSelection: () => mockSel,
  };

  const statusModeBtn = makeTrackedEl("");
  const statusSelectionBadge = makeTrackedEl("");
  const statusWords = makeTrackedEl("");
  const statusChars = makeTrackedEl("");
  const statusTokens = makeTrackedEl("");
  const statusReadtime = makeTrackedEl("");
  const blocksContainer = { contains: () => true };

  const blocks = [{ id: "b1", type: "paragraph", content: "hello world" }];
  const state = {
    vault: { root_path: "v" },
    currentFile: "note.md",
    currentFolderView: null,
    rawMode: false,
    readMode: false,
    prefs: { show_token_count: true },
    docMetricsDirty: true,
    cachedDocMetrics: null,
    statusMetricsTimer: null,
    statusSelectionTimer: null,
  };

  const handlers = createStatusHandlers({
    state,
    el: {
      statusModeBtn,
      statusSelectionBadge,
      statusWords,
      statusChars,
      statusTokens,
      statusReadtime,
      blocksContainer,
    },
    isGraphFullscreen: () => false,
    editor: {
      selectedBlockIds: new Set(),
      getBlocksReadOnly: () => blocks,
      getSelectedBlocks: () => [],
      indexOfBlockId: () => 0,
    },
    rawEditor: null,
    folderView: null,
  });

  handlers.updateStatusBarMetrics();
  statusModeBtn.resetCounts();
  statusWords.resetCounts();
  statusChars.resetCounts();
  statusTokens.resetCounts();
  statusReadtime.resetCounts();

  // Calling again with unchanged metrics must perform zero textContent writes.
  handlers.updateStatusBarMetrics();
  assert.equal(statusModeBtn.counts().textWrites, 0);
  assert.equal(statusWords.counts().textWrites, 0);
  assert.equal(statusChars.counts().textWrites, 0);
  assert.equal(statusTokens.counts().textWrites, 0);
  assert.equal(statusReadtime.counts().textWrites, 0);

  // Collapsed caret selectionchange must NOT schedule a timer.
  handlers.scheduleStatusSelectionUpdate(10);
  assert.equal(state.statusSelectionTimer, null);

  // Non-collapsed selection MUST schedule a timer and update the selection badge.
  mockSel = {
    rangeCount: 1,
    isCollapsed: false,
    anchorNode: { id: "a" },
    focusNode: { id: "b" },
    anchorOffset: 0,
    focusOffset: 5,
    getRangeAt: () => ({ commonAncestorContainer: {} }),
    toString: () => "hello",
  };
  handlers.scheduleStatusSelectionUpdate(5);
  assert.notEqual(state.statusSelectionTimer, null);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(statusSelectionBadge.hidden, false);
  assert.equal(statusSelectionBadge.textContent, "Selection");

  // Collapsing back MUST schedule a timer to clear the now-visible selection badge.
  mockSel = {
    rangeCount: 1,
    isCollapsed: true,
    anchorNode: { id: "a" },
    focusNode: { id: "a" },
    anchorOffset: 5,
    focusOffset: 5,
    getRangeAt: () => ({ commonAncestorContainer: {} }),
    toString: () => "",
  };
  handlers.scheduleStatusSelectionUpdate(5);
  assert.notEqual(state.statusSelectionTimer, null);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(statusSelectionBadge.hidden, true);
});

test("P1-3: editor.css avoids single-corner border-radius on table header cells", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(path.resolve(here, "../../ui/styles/editor.css"), "utf8");
  const thCornerBlocks = css.match(/\.table-cell-th(?::[a-z-]+)?\s*\{[^}]*border-(?:top|bottom)-(?:left|right)-radius[^}]*\}/gi) || [];
  assert.equal(thCornerBlocks.length, 0);
  const blockTableMatch = css.match(/\.block-table\s*\{([^}]*)\}/);
  assert.ok(blockTableMatch, ".block-table rule must exist");
  assert.match(blockTableMatch[1], /border-radius:\s*0\s*;/);
});
