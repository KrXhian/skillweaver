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
import { createStatusHandlers } from "../../ui/app/status.js";
import { RawEditorController } from "../../ui/app/raw-window.js";

function makeEl(initialText = "") {
  return {
    textContent: initialText,
    title: "",
    hidden: false,
    setAttribute() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

function makeHarness({ rawMode = false, blocks = null, rawEditor = null, rawTextarea = null } = {}) {
  const rafQueue = [];
  let rafIdSeq = 1;
  let rafSchedules = 0;
  let rafCancels = 0;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  const origDoc = globalThis.document;
  const origWin = globalThis.window;

  globalThis.requestAnimationFrame = (fn) => {
    const id = rafIdSeq++;
    rafSchedules += 1;
    rafQueue.push({ id, fn });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    const idx = rafQueue.findIndex((item) => item.id === id);
    if (idx !== -1) {
      rafQueue.splice(idx, 1);
      rafCancels += 1;
    }
  };
  globalThis.document = { hidden: false };

  let selText = "hello";
  let selCollapsed = true;
  const blocksContainer = { contains: () => true };
  globalThis.window = {
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: selCollapsed,
      anchorNode: selCollapsed ? { id: "a" } : { id: "a" },
      focusNode: selCollapsed ? { id: "a" } : { id: "b" },
      anchorOffset: 0,
      focusOffset: selCollapsed ? 0 : selText.length,
      getRangeAt: () => ({ commonAncestorContainer: {} }),
      toString: () => (selCollapsed ? "" : selText),
    }),
  };

  const docBlocks = blocks || [
    { id: "b1", type: "paragraph", content: "hello world" },
    { id: "b2", type: "paragraph", content: "second block text" },
  ];
  let getSelectedBlocksCalls = 0;
  const editor = {
    selectedBlockIds: new Set(),
    getBlocksReadOnly: () => docBlocks,
    getSelectedBlocks: () => {
      getSelectedBlocksCalls += 1;
      return docBlocks.filter((b) => editor.selectedBlockIds.has(b.id)).map((b, idx) => ({ idx, block: b }));
    },
    indexOfBlockId: (id) => docBlocks.findIndex((b) => b.id === id),
  };

  const state = {
    vault: { root_path: "v" },
    currentFile: "note.md",
    currentFolderView: null,
    rawMode,
    readMode: false,
    prefs: { show_token_count: true },
    docMetricsDirty: true,
    cachedDocMetrics: null,
    statusMetricsTimer: null,
    statusSelectionTimer: null,
  };

  const el = {
    statusModeBtn: makeEl(""),
    statusSelectionBadge: makeEl(""),
    statusWords: makeEl(""),
    statusChars: makeEl(""),
    statusTokens: makeEl(""),
    statusReadtime: makeEl(""),
    blocksContainer,
    rawTextarea,
  };

  const handlers = createStatusHandlers({
    state,
    el,
    isGraphFullscreen: () => false,
    editor,
    rawEditor,
    folderView: null,
  });

  const flushRaf = () => {
    const items = rafQueue.splice(0, rafQueue.length);
    for (const item of items) item.fn(16);
  };

  const restore = () => {
    if (state.statusSelectionTimer) clearTimeout(state.statusSelectionTimer);
    if (state.statusMetricsTimer) clearTimeout(state.statusMetricsTimer);
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    globalThis.document = origDoc;
    globalThis.window = origWin;
  };

  return {
    handlers,
    state,
    el,
    editor,
    setSelection(collapsed, text = "hello") {
      selCollapsed = collapsed;
      selText = text;
    },
    counts: () => ({ rafSchedules, rafCancels, pendingRafs: rafQueue.length, getSelectedBlocksCalls }),
    flushRaf,
    restore,
  };
}

test("selection badge: collapsed caret schedules zero timers and zero rAFs", () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.el.statusSelectionBadge.hidden, true);
    h.setSelection(true, "");
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.equal(h.counts().rafSchedules, 0);
    assert.equal(h.state.statusSelectionTimer, null);
  } finally {
    h.restore();
  }
});

test("selection badge: hidden -> visible uses single leading rAF without starving on rapid events", () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    h.setSelection(false, "hello");
    for (let i = 0; i < 20; i++) {
      h.setSelection(false, `hello${i}`);
      h.handlers.scheduleStatusSelectionUpdate(32);
    }
    assert.equal(h.counts().rafSchedules, 1);
    assert.equal(h.counts().rafCancels, 0);
    assert.equal(h.state.statusSelectionTimer, null);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, false);
    assert.equal(h.el.statusSelectionBadge.textContent, "Selection");
    assert.equal(h.el.statusWords.textContent, "1 / 5 words");
  } finally {
    h.restore();
  }
});

test("selection badge: visible -> collapsed cancels trailing throttle timer and clears on leading rAF", () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    h.setSelection(false, "hello");
    h.handlers.scheduleStatusSelectionUpdate(32);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, false);

    // Extending selection while visible queues trailing throttle timer.
    h.setSelection(false, "hello world");
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.notEqual(h.state.statusSelectionTimer, null);

    // Collapsing cancels that trailing timer and queues immediate leading rAF.
    h.setSelection(true, "");
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.equal(h.state.statusSelectionTimer, null);
    assert.equal(h.counts().pendingRafs, 1);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, true);
  } finally {
    h.restore();
  }
});

test("selection badge: continuous extension while visible throttles without resetting timer", async () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    h.setSelection(false, "hello");
    h.handlers.scheduleStatusSelectionUpdate(32);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, false);

    h.setSelection(false, "hello one");
    h.handlers.scheduleStatusSelectionUpdate(25);
    const firstTimer = h.state.statusSelectionTimer;
    assert.notEqual(firstTimer, null);

    // Subsequent events MUST keep the existing timer handle instead of restarting it.
    h.setSelection(false, "hello one two");
    h.handlers.scheduleStatusSelectionUpdate(25);
    assert.equal(h.state.statusSelectionTimer, firstTimer);

    await new Promise((r) => setTimeout(r, 45));
    assert.equal(h.el.statusWords.textContent, "3 / 5 words");
    assert.equal(h.state.statusSelectionTimer, null);
  } finally {
    h.restore();
  }
});

test("selection badge: direct updateStatusBarMetrics cancels pending rAF and timer (no stale callback)", () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    h.setSelection(false, "hello");
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.equal(h.counts().pendingRafs, 1);

    // Simulate switching to another note with collapsed selection.
    h.setSelection(true, "");
    h.state.currentFile = "other.md";
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.counts().pendingRafs, 0);
    assert.equal(h.counts().rafCancels, 1);
    assert.equal(h.state.statusSelectionTimer, null);
    assert.equal(h.el.statusSelectionBadge.hidden, true);
  } finally {
    h.restore();
  }
});

test("selection badge: full block selection reuses cachedDocMetrics without cloning blocks", () => {
  const h = makeHarness();
  try {
    h.handlers.updateStatusBarMetrics();
    h.editor.selectedBlockIds = new Set(["b1", "b2"]);
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.el.statusSelectionBadge.hidden, false);
    assert.equal(h.el.statusSelectionBadge.textContent, "2 blocks");
    assert.equal(h.el.statusWords.textContent, "5 / 5 words");
    assert.equal(h.counts().getSelectedBlocksCalls, 0);

    // Partial block selection also reuses incMetrics cache without calling getSelectedBlocks().
    h.editor.selectedBlockIds = new Set(["b2"]);
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.el.statusSelectionBadge.textContent, "1 block");
    assert.equal(h.el.statusWords.textContent, "3 / 5 words");
    assert.equal(h.counts().getSelectedBlocksCalls, 0);
  } finally {
    h.restore();
  }
});

test("selection badge: Raw Mode hasNonCollapsedSelection avoids getSelectedText when textarea/selectAllFull available", () => {
  let getSelectedTextCalls = 0;
  const rawTextarea = { selectionStart: 0, selectionEnd: 5, value: "hello world" };
  const rawEditor = {
    _windowed: false,
    _selectAllFull: false,
    getValue: () => "hello world",
    getSelectedText: () => {
      getSelectedTextCalls += 1;
      return rawTextarea.value.slice(rawTextarea.selectionStart, rawTextarea.selectionEnd);
    },
  };
  const h = makeHarness({ rawMode: true, rawEditor, rawTextarea });
  try {
    h.handlers.updateStatusBarMetrics();
    getSelectedTextCalls = 0;
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.equal(getSelectedTextCalls, 0);
    assert.equal(h.counts().pendingRafs, 0); // already visible, so uses non-starving throttle timer

    // Windowed selectAllFull short-circuits without calling getSelectedText.
    rawTextarea.selectionEnd = 0;
    rawEditor._windowed = true;
    rawEditor._selectAllFull = true;
    h.handlers.scheduleStatusSelectionUpdate(32);
    assert.equal(getSelectedTextCalls, 0);
  } finally {
    h.restore();
  }
});

test("P0/P2 regression: real RawEditorController + status handlers match full counts and hide badge on programmatic collapse", () => {
  const listeners = new Map();
  const ta = {
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    scrollTop: 0,
    focus() {},
    setSelectionRange(a, b) {
      this.selectionStart = a;
      this.selectionEnd = b;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    emit(type, ev = {}) {
      for (const fn of listeners.get(type) || []) {
        fn({ preventDefault() {}, ...ev });
      }
    },
  };
  const rawEditor = new RawEditorController({ textarea: ta });
  const doc = "## Section 0001\n\n**bold** [[Other|label]] " + "a".repeat(100000) + "\n\n";
  rawEditor.setValue(doc);
  assert.equal(rawEditor.isWindowed(), true);

  const h = makeHarness({ rawMode: true, rawEditor, rawTextarea: ta });
  try {
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.el.statusSelectionBadge.hidden, true);
    const totalCharsText = `${doc.length.toLocaleString()} chars`;
    assert.equal(h.el.statusChars.textContent, totalCharsText);

    // Ctrl+A shows identical selected and total counts.
    rawEditor.selectAll();
    h.handlers.scheduleStatusSelectionUpdate(32);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, false);
    assert.equal(
      h.el.statusChars.textContent,
      `${doc.length.toLocaleString()} / ${doc.length.toLocaleString()} chars`
    );
    const [selW, totW] = h.el.statusWords.textContent.replace(" words", "").split(" / ");
    assert.equal(selW, totW);
    const [selT, totT] = h.el.statusTokens.textContent.replace(" tokens", "").split(" / ");
    assert.equal(selT, totT);

    // Programmatic collapse without keydown or mouseup hides badge on next rAF.
    ta.setSelectionRange(0, 0);
    h.handlers.scheduleStatusSelectionUpdate(32);
    h.flushRaf();
    assert.equal(h.el.statusSelectionBadge.hidden, true);
    assert.equal(h.el.statusChars.textContent, totalCharsText);

    // Partial selection after Ctrl+A shows exact partial count.
    rawEditor.selectAll();
    h.handlers.scheduleStatusSelectionUpdate(32);
    h.flushRaf();
    ta.setSelectionRange(0, 10);
    h.handlers.updateStatusBarMetrics();
    assert.equal(h.el.statusSelectionBadge.hidden, false);
    assert.equal(
      h.el.statusChars.textContent,
      `10 / ${doc.length.toLocaleString()} chars`
    );
  } finally {
    h.restore();
  }
});
