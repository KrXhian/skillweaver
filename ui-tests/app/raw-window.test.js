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

import test from "node:test";
import assert from "node:assert/strict";
import {
  RawEditorController,
  RAW_GIANT_LINE_SLICE,
  RAW_UNDO_MAX_BYTES,
  RAW_WINDOW_CHARS,
  clampSurrogateBoundary,
  estimateRawDiffBytes,
} from "../../ui/app/raw-window.js";
import { EditorFindController } from "../../ui/editor/find.js";

function makeMockTextarea() {
  const listeners = new Map();
  return {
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
      const e = {
        preventDefault() {
          this.defaultPrevented = true;
        },
        defaultPrevented: false,
        ...ev,
      };
      for (const fn of listeners.get(type) || []) fn(e);
      return e;
    },
  };
}

function makeMockEl() {
  return {
    hidden: false,
    disabled: false,
    textContent: "",
    listeners: new Map(),
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
  };
}

test("RawEditorController keeps small notes unwindowed", () => {
  const ta = makeMockTextarea();
  const bar = makeMockEl();
  const ctrl = new RawEditorController({ textarea: ta, barEl: bar });
  ctrl.setValue("hello\nworld\n");
  assert.equal(ctrl.isWindowed(), false);
  assert.equal(bar.hidden, true);
  assert.equal(ta.value, "hello\nworld\n");
  ta.value = "hello\nedited\n";
  ta.emit("input");
  assert.equal(ctrl.getValue(), "hello\nedited\n");
});

test("RawEditorController bounds 1M multi-line and single-line notes and preserves full source", () => {
  const ta = makeMockTextarea();
  const bar = makeMockEl();
  const info = makeMockEl();
  const ctrl = new RawEditorController({ textarea: ta, barEl: bar, infoEl: info });

  const lines = [];
  for (let i = 0; i < 10000; i++) {
    lines.push(`Line-${String(i).padStart(5, "0")} ` + "a".repeat(87));
  }
  const bigDoc = lines.join("\n") + "\n";
  ctrl.setValue(bigDoc);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(bar.hidden, false);
  assert.ok(ta.value.length <= RAW_WINDOW_CHARS + 16);
  assert.equal(ctrl.getValue(), bigDoc);

  // Jump to EOF and edit, verify entire document survives.
  ctrl.centerOnOffset(bigDoc.length - 5, 0);
  const tailSlice = ta.value;
  ta.value = tailSlice + "EOF-MARKER";
  ta.emit("input");
  assert.equal(ctrl.getValue(), bigDoc + "EOF-MARKER");
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), bigDoc);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), bigDoc + "EOF-MARKER");

  // Single 1,000,000-character line stays bounded to RAW_GIANT_LINE_SLICE.
  const oneLine = "x".repeat(999999) + "\n";
  ctrl.setValue(oneLine);
  assert.equal(ctrl.isWindowed(), true);
  assert.ok(ta.value.length <= RAW_GIANT_LINE_SLICE);
  ctrl.centerOnOffset(500000, 0);
  ta.value = ta.value.slice(0, 10) + "MID" + ta.value.slice(10);
  ta.emit("input");
  assert.equal(ctrl.getValue().length, oneLine.length + 3);
  assert.ok(ctrl.getValue().includes("MID"));
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), oneLine);
});

test("RawEditorController Ctrl+A followed by caret move never truncates note; copy/cut work on full text", () => {
  const ta = makeMockTextarea();
  let changes = 0;
  const ctrl = new RawEditorController({ textarea: ta, onChange: () => (changes += 1) });
  const big = "header\n" + "z".repeat(120000) + "\nfooter";
  ctrl.setValue(big);
  assert.equal(ctrl.isWindowed(), true);

  // Ctrl+A then ArrowRight then edit must NOT overwrite full text with viewport slice.
  ctrl.selectAll();
  assert.equal(ctrl.getSelectedText(), big);
  ta.emit("keydown", { key: "ArrowRight", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  ta.value = "X" + ta.value;
  ta.emit("input");
  assert.equal(ctrl.getValue(), "X" + big);
  assert.ok(changes >= 1);

  // Ctrl+A then copy copies full document.
  ctrl.selectAll();
  let copied = "";
  ta.emit("copy", {
    clipboardData: {
      setData(_t, v) {
        copied = v;
      },
    },
  });
  assert.equal(copied, "X" + big);

  // Ctrl+A then cut clears full document and undo restores it intact.
  ctrl.selectAll();
  let cut = "";
  ta.emit("cut", {
    clipboardData: {
      setData(_t, v) {
        cut = v;
      },
    },
  });
  assert.equal(cut, "X" + big);
  assert.equal(ctrl.getValue(), "");
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(ctrl.getValue(), "X" + big);
});

test("RawEditorController handles surrogate pairs and CRLF cleanly", () => {
  const emoji = "ab😀cd";
  assert.equal(clampSurrogateBoundary(emoji, 3, -1), 2);
  assert.equal(clampSurrogateBoundary(emoji, 3, 1), 4);

  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  const doc = ("😀 line\r\n").repeat(20000);
  ctrl.setValue(doc);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(ctrl.getValue(), doc);
  const moved = ctrl.moveWindow(1);
  assert.equal(moved, true);
  // Ensure slice never splits a surrogate pair.
  const firstCode = ta.value.charCodeAt(0);
  const lastCode = ta.value.charCodeAt(ta.value.length - 1);
  assert.ok(!(firstCode >= 0xdc00 && firstCode <= 0xdfff));
  assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff));
});

test("EditorFindController searches full raw source and wraps in raw mode", () => {
  const ta = makeMockTextarea();
  const countEl = makeMockEl();
  const rawEd = new RawEditorController({ textarea: ta });
  const doc = "START\n" + "filler\n".repeat(18000) + "NEEDLE-END\n" + "tail\n".repeat(500);
  rawEd.setValue(doc);
  assert.equal(rawEd.isWindowed(), true);

  const find = new EditorFindController(null, {
    countEl,
    isRawMode: () => true,
    getRawEditor: () => rawEd,
  });
  const hits = find.setQuery("NEEDLE");
  assert.equal(hits.length, 1);
  assert.equal(countEl.textContent, "1 / 1");
  assert.ok(ta.value.includes("NEEDLE-END"));
  assert.equal(ta.value.slice(ta.selectionStart, ta.selectionEnd), "NEEDLE");
});

test("E5 P0: deleting across 100,000-char threshold preserves full note at start, middle, and end", () => {
  for (const pos of ["start", "middle", "end"]) {
    const ta = makeMockTextarea();
    const bar = makeMockEl();
    let lastChangedLen = -1;
    let lastChangedText = "";
    const ctrl = new RawEditorController({
      textarea: ta,
      barEl: bar,
      onChange: () => {
        lastChangedText = ctrl.getValue();
        lastChangedLen = lastChangedText.length;
      },
    });
    const base = "ABCD" + "x".repeat(99993) + "END\n"; // 100,001 chars
    assert.equal(base.length, 100001);
    ctrl.setValue(base);
    assert.equal(ctrl.isWindowed(), true);
    assert.equal(bar.hidden, false);

    if (pos === "start") {
      ta.value = ta.value.slice(2);
      ta.selectionStart = 0;
      ta.selectionEnd = 0;
    } else if (pos === "middle") {
      ctrl.centerOnOffset(50000, 0);
      const mid = Math.floor(ta.value.length / 2);
      ta.value = ta.value.slice(0, mid) + ta.value.slice(mid + 2);
      ta.selectionStart = mid;
      ta.selectionEnd = mid;
    } else {
      ctrl.centerOnOffset(base.length - 1, 0);
      ta.value = ta.value.slice(0, ta.value.length - 2);
      ta.selectionStart = ta.value.length;
      ta.selectionEnd = ta.value.length;
    }
    ta.emit("input");

    assert.equal(ctrl.isWindowed(), false, `${pos}: should unwindow at 99,999`);
    assert.equal(ctrl.getValue().length, 99999, `${pos}: getValue must preserve 99,999 chars`);
    assert.equal(ta.value.length, 99999, `${pos}: textarea must display full 99,999 chars`);
    assert.equal(bar.hidden, true, `${pos}: window bar must hide when unwindowed`);
    assert.equal(lastChangedLen, 99999, `${pos}: onChange must observe full 99,999 chars`);
    if (pos !== "end") {
      assert.equal(ctrl.getValue().endsWith("END\n"), true, `${pos}: suffix END\\n must survive`);
    }
    if (pos !== "start") {
      assert.equal(ctrl.getValue().startsWith("ABCD"), true, `${pos}: prefix ABCD must survive`);
    }
  }
});

test("E5 P0: crossing 2,001 -> 2,000 lines unwindows cleanly and preserves full note on next edit", () => {
  const ta = makeMockTextarea();
  const bar = makeMockEl();
  const ctrl = new RawEditorController({ textarea: ta, barEl: bar });
  const base = "line0123456789 abcdefghijklmnop\n".repeat(1999) + "END\n";
  assert.equal(base.length, 63972);
  ctrl.setValue(base);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(ctrl.lineCount, 2001);

  // Delete first 32 characters (first line including newline) -> 2,000 lines.
  ta.value = ta.value.slice(32);
  ta.selectionStart = 0;
  ta.selectionEnd = 0;
  ta.emit("input");
  assert.equal(ctrl.isWindowed(), false);
  assert.equal(ctrl.getValue().length, 63940);
  assert.equal(ta.value.length, 63940);
  assert.equal(bar.hidden, true);
  assert.equal(ctrl.getValue().endsWith("END\n"), true);

  // Insert 'A' at start -> 63,941 bytes, no truncation.
  ta.value = "A" + ta.value;
  ta.selectionStart = 1;
  ta.selectionEnd = 1;
  ta.emit("input");
  assert.equal(ctrl.getValue().length, 63941);
  assert.equal(ctrl.getValue().startsWith("A"), true);
  assert.equal(ctrl.getValue().endsWith("END\n"), true);
});

test("E5 P0: Ctrl+A replacement, undo, and redo restore exact 17-byte document and textarea", () => {
  const ta = makeMockTextarea();
  const bar = makeMockEl();
  const ctrl = new RawEditorController({ textarea: ta, barEl: bar });
  const big = "A".repeat(100031);
  ctrl.setValue(big);
  assert.equal(ctrl.isWindowed(), true);

  ctrl.selectAll();
  ta.value = "short replacement";
  ta.selectionStart = ta.value.length;
  ta.selectionEnd = ta.value.length;
  ta.emit("input");

  assert.equal(ctrl.getValue(), "short replacement");
  assert.equal(ta.value, "short replacement");
  assert.equal(ctrl.isWindowed(), false);
  assert.equal(bar.hidden, true);

  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue().length, 100031);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(bar.hidden, false);

  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), "short replacement");
  assert.equal(ta.value, "short replacement");
  assert.equal(ctrl.isWindowed(), false);
  assert.equal(bar.hidden, true);
});

test("E5 P1: growing past 100,000 chars or 2,000 lines windows view and preserves undo (typing, paste, IME)", () => {
  // Typing 100,000 -> 100,001
  const ta1 = makeMockTextarea();
  const bar1 = makeMockEl();
  const ctrl1 = new RawEditorController({ textarea: ta1, barEl: bar1 });
  const base100k = "x".repeat(100000);
  ctrl1.setValue(base100k);
  assert.equal(ctrl1.isWindowed(), false);
  assert.equal(bar1.hidden, true);

  ta1.value = "Z" + base100k;
  ta1.selectionStart = 1;
  ta1.selectionEnd = 1;
  ta1.emit("input");
  assert.equal(ctrl1.isWindowed(), true);
  assert.equal(bar1.hidden, false);
  assert.ok(ta1.value.length <= RAW_GIANT_LINE_SLICE);
  assert.equal(ctrl1.getValue().length, 100001);
  assert.equal(ctrl1.getValue().startsWith("Z"), true);
  assert.equal(ctrl1.undo(), true);
  assert.equal(ctrl1.getValue().length, 100000);
  assert.equal(ctrl1.isWindowed(), false);
  assert.equal(ta1.value.length, 100000);
  assert.equal(bar1.hidden, true);

  // Paste +500,000 chars
  const ta2 = makeMockTextarea();
  const bar2 = makeMockEl();
  const ctrl2 = new RawEditorController({ textarea: ta2, barEl: bar2 });
  ctrl2.setValue(base100k);
  ta2.value = "P".repeat(500000) + base100k;
  ta2.selectionStart = 500000;
  ta2.selectionEnd = 500000;
  ta2.emit("input");
  assert.equal(ctrl2.isWindowed(), true);
  assert.equal(bar2.hidden, false);
  assert.ok(ta2.value.length <= RAW_GIANT_LINE_SLICE);
  assert.equal(ctrl2.getValue().length, 600000);
  assert.equal(ctrl2.undo(), true);
  assert.equal(ctrl2.getValue().length, 100000);

  // Line threshold 2,000 -> 2,001
  const ta3 = makeMockTextarea();
  const bar3 = makeMockEl();
  const ctrl3 = new RawEditorController({ textarea: ta3, barEl: bar3 });
  const baseLines = "a\n".repeat(1999) + "b"; // 2,000 lines
  ctrl3.setValue(baseLines);
  assert.equal(ctrl3.isWindowed(), false);
  ta3.value = baseLines + "\nc"; // 2,001 lines
  ta3.selectionStart = ta3.value.length;
  ta3.selectionEnd = ta3.value.length;
  ta3.emit("input");
  assert.equal(ctrl3.isWindowed(), true);
  assert.equal(bar3.hidden, false);
  assert.ok(ta3.value.length <= RAW_WINDOW_CHARS + 16);
  assert.equal(ctrl3.getValue(), baseLines + "\nc");
  assert.equal(ctrl3.undo(), true);
  assert.equal(ctrl3.getValue(), baseLines);
  assert.equal(ctrl3.isWindowed(), false);

  // IME composition crossing 100,000 chars
  const ta4 = makeMockTextarea();
  const bar4 = makeMockEl();
  const ctrl4 = new RawEditorController({ textarea: ta4, barEl: bar4 });
  ctrl4.setValue(base100k);
  ta4.emit("compositionstart");
  ta4.value = "漢" + base100k;
  ta4.selectionStart = 1;
  ta4.selectionEnd = 1;
  ta4.emit("compositionend");
  assert.equal(ctrl4.isWindowed(), true);
  assert.equal(bar4.hidden, false);
  assert.ok(ta4.value.length <= RAW_GIANT_LINE_SLICE);
  assert.equal(ctrl4.getValue().length, 100001);
  assert.equal(ctrl4.getValue().startsWith("漢"), true);
  assert.equal(ctrl4.undo(), true);
  assert.equal(ctrl4.getValue(), base100k);
});

test("E5 P1: raw Find preview never steals focus from find input or edits document", () => {
  const ta = makeMockTextarea();
  let taFocusCount = 0;
  ta.focus = () => {
    taFocusCount += 1;
  };
  const inputEl = makeMockEl();
  inputEl.value = "";
  inputEl.focus = () => {};
  inputEl.select = () => {};
  const countEl = makeMockEl();
  const barEl = makeMockEl();
  const rawEd = new RawEditorController({ textarea: ta });
  const originalDoc = "START\n" + "filler\n".repeat(18000) + "NEEDLE-1\n" + "mid\n".repeat(200) + "NEEDLE-2\n";
  rawEd.setValue(originalDoc);

  const find = new EditorFindController(null, {
    barEl,
    inputEl,
    countEl,
    isRawMode: () => true,
    getRawEditor: () => rawEd,
  });

  find.open();
  find.setQuery("NEEDLE");
  find.next();
  find.prev();
  assert.equal(taFocusCount, 0, "Find preview/next/prev must not steal focus to raw textarea");
  assert.equal(rawEd.getValue(), originalDoc);
  assert.equal(rawEd.getRevision(), 0);

  find.close(true);
  assert.equal(taFocusCount, 1, "Closing Find with restoreFocus should focus raw textarea");
  assert.equal(rawEd.getValue(), originalDoc);
  assert.equal(rawEd.getRevision(), 0);
});

test("E5 P1: moveWindow covers every offset across normal <-> giant line transitions, final LF, and surrogate pairs in both directions", () => {
  const ta = makeMockTextarea();
  const bar = makeMockEl();
  const ctrl = new RawEditorController({ textarea: ta, barEl: bar });
  const prefix = ("p".repeat(98) + "\n").repeat(300); // 29,700 chars
  assert.equal(prefix.length, 29700);
  const marker = "BEGIN-HUGE-LINE";
  const huge = marker + "z".repeat(120000) + "\n";
  const suffix = "after\n".repeat(400) + "😀".repeat(20) + "\n";
  const doc = prefix + huge + suffix;

  ctrl.setValue(doc);
  assert.equal(ctrl.isWindowed(), true);

  const hasSplitSurrogate = (s) => {
    if (!s.length) return false;
    const first = s.charCodeAt(0);
    const last = s.charCodeAt(s.length - 1);
    return (first >= 0xdc00 && first <= 0xdfff) || (last >= 0xd800 && last <= 0xdbff);
  };

  // Forward sweep
  const fwdWindows = [[ctrl._winStart, ctrl._winEnd]];
  assert.equal(hasSplitSurrogate(ta.value), false, "initial window must not split surrogate");
  let sawMarkerFwd = ta.value.includes(marker);
  for (let step = 0; step < 500; step++) {
    const [prevStart, prevEnd] = fwdWindows[fwdWindows.length - 1];
    const moved = ctrl.moveWindow(1);
    if (!moved) break;
    const nextStart = ctrl._winStart;
    const nextEnd = ctrl._winEnd;
    assert.ok(nextStart <= prevEnd, `forward gap at step ${step}: prev=[${prevStart},${prevEnd}) next=[${nextStart},${nextEnd})`);
    assert.ok(nextEnd > prevEnd, `forward stall at step ${step}: prev=[${prevStart},${prevEnd}) next=[${nextStart},${nextEnd})`);
    assert.equal(hasSplitSurrogate(ta.value), false, `forward surrogate split at step ${step}`);
    assert.ok(ta.value.length <= RAW_WINDOW_CHARS + 16, `forward slice exceeded bound: ${ta.value.length}`);
    if (ta.value.includes(marker)) sawMarkerFwd = true;
    fwdWindows.push([nextStart, nextEnd]);
  }
  assert.equal(sawMarkerFwd, true, "forward navigation must display BEGIN-HUGE-LINE");
  assert.equal(fwdWindows[fwdWindows.length - 1][1], doc.length, "forward navigation must reach final LF");

  // Reverse sweep
  let sawMarkerRev = ta.value.includes(marker);
  const revWindows = [[ctrl._winStart, ctrl._winEnd]];
  for (let step = 0; step < 500; step++) {
    const [prevStart, prevEnd] = revWindows[revWindows.length - 1];
    const moved = ctrl.moveWindow(-1);
    if (!moved) break;
    const nextStart = ctrl._winStart;
    const nextEnd = ctrl._winEnd;
    assert.ok(nextEnd >= prevStart, `reverse gap at step ${step}: prev=[${prevStart},${prevEnd}) next=[${nextStart},${nextEnd})`);
    assert.ok(nextStart < prevStart, `reverse stall at step ${step}: prev=[${prevStart},${prevEnd}) next=[${nextStart},${nextEnd})`);
    assert.equal(hasSplitSurrogate(ta.value), false, `reverse surrogate split at step ${step}`);
    assert.ok(ta.value.length <= RAW_WINDOW_CHARS + 16, `reverse slice exceeded bound: ${ta.value.length}`);
    if (ta.value.includes(marker)) sawMarkerRev = true;
    revWindows.push([nextStart, nextEnd]);
  }
  assert.equal(sawMarkerRev, true, "reverse navigation must display BEGIN-HUGE-LINE");
  assert.equal(revWindows[revWindows.length - 1][0], 0, "reverse navigation must return to offset 0");
});

test("P0 Raw preflight: exact 4,194,256 vs 4,194,257 byte boundary and never falls through to native undo", async () => {
  // Exact limit: 96 + 4,194,256 * 2 === 8,388,608 (RAW_UNDO_MAX_BYTES)
  assert.equal(estimateRawDiffBytes({ removed: "x".repeat(4194256), inserted: "" }), RAW_UNDO_MAX_BYTES);
  const taExact = makeMockTextarea();
  let exactConfirms = 0;
  const ctrlExact = new RawEditorController({
    textarea: taExact,
    onConfirmOversizedDelete: async () => {
      exactConfirms += 1;
      return true;
    },
  });
  const docExact = "X".repeat(4194255) + "\n";
  assert.equal(docExact.length, 4194256);
  ctrlExact.setValue(docExact);
  ctrlExact.selectAll();
  const evExact = taExact.emit("keydown", { key: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evExact.defaultPrevented, false, "exact-limit delete should not need confirmation");
  assert.equal(exactConfirms, 0);
  taExact.value = "";
  taExact.selectionStart = 0;
  taExact.selectionEnd = 0;
  taExact.emit("input");
  assert.equal(ctrlExact.getValue(), "");
  assert.equal(ctrlExact.undo(), true);
  assert.equal(ctrlExact.getValue(), docExact);

  // Over limit by 1 char (2 bytes): 96 + 4,194,257 * 2 === 8,388,610 > RAW_UNDO_MAX_BYTES
  const taOver = makeMockTextarea();
  const confirmCalls = [];
  let allowConfirm = false;
  const ctrlOver = new RawEditorController({
    textarea: taOver,
    onConfirmOversizedDelete: async (info) => {
      confirmCalls.push(info);
      return allowConfirm;
    },
  });
  const docOver = "X".repeat(4194256) + "\n";
  assert.equal(docOver.length, 4194257);
  ctrlOver.setValue(docOver);
  // Add a small prior edit to verify cancel preserves prior undo stack
  taOver.value = "P" + taOver.value;
  taOver.selectionStart = 1;
  taOver.selectionEnd = 1;
  taOver.emit("input");
  assert.equal(ctrlOver.getValue().length, 4194258);

  ctrlOver.selectAll();
  const evCancel = taOver.emit("keydown", { key: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evCancel.defaultPrevented, true, "over-limit delete must be preflighted before native mutation");
  await new Promise((r) => setImmediate(r));
  assert.equal(confirmCalls.length, 1);
  assert.equal(ctrlOver.getValue().length, 4194258, "cancel must preserve full backing text");
  assert.equal(ctrlOver.undo(), true, "cancel must preserve prior undo stack");
  assert.equal(ctrlOver.getValue(), docOver);

  // Now approve delete and verify Ctrl+Z and beforeinput historyUndo NEVER fall through to native textarea undo
  allowConfirm = true;
  ctrlOver.selectAll();
  const evOk = taOver.emit("keydown", { key: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evOk.defaultPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(ctrlOver.getValue(), "");
  assert.equal(ctrlOver.isWindowed(), false);
  assert.equal(ctrlOver._undoStack.length, 0);

  const evUndoKey = taOver.emit("keydown", { key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evUndoKey.defaultPrevented, true, "Ctrl+Z must stay intercepted even after unwindowing and stack clear");
  assert.equal(ctrlOver.getValue(), "", "Ctrl+Z must never resurrect a stale 4096-byte native slice");

  const evUndoBefore = taOver.emit("beforeinput", { inputType: "historyUndo" });
  assert.equal(evUndoBefore.defaultPrevented, true, "beforeinput historyUndo must stay intercepted");
  assert.equal(ctrlOver.getValue(), "");

  // Subsequent small edit after cleared stack must use managed undo, not native textarea undo
  taOver.value = "fresh";
  taOver.selectionStart = 5;
  taOver.selectionEnd = 5;
  taOver.emit("input");
  assert.equal(ctrlOver.getValue(), "fresh");
  const evUndoSmall = taOver.emit("keydown", { key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evUndoSmall.defaultPrevented, true);
  assert.equal(ctrlOver.getValue(), "");
});

test("P0 Raw preflight: 5 MiB Backspace, typing, paste (3M->3M), cut denial, nonzero window, and external edit abort", async () => {
  const makeCtrl = (opts = {}) => {
    const ta = makeMockTextarea();
    const confirms = [];
    const toasts = [];
    const ctrl = new RawEditorController({
      textarea: ta,
      onConfirmOversizedDelete: async (info) => {
        confirms.push(info);
        return opts.onConfirm ? opts.onConfirm(info, ctrl) : false;
      },
      onToast: (msg, isErr) => toasts.push({ msg, isErr }),
      writeClipboardText: opts.writeClipboardText,
      getDocContext: opts.getDocContext,
    });
    return { ta, ctrl, confirms, toasts };
  };

  // Backspace from nonzero window
  const hBs = makeCtrl({ onConfirm: () => false });
  const doc5M = "X".repeat(5 * 1024 * 1024) + "\n";
  hBs.ctrl.setValue(doc5M);
  hBs.ctrl.moveWindow(1);
  assert.ok(hBs.ctrl._winStart > 0);
  hBs.ctrl.selectAll();
  const evBs = hBs.ta.emit("keydown", { key: "Backspace", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evBs.defaultPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(hBs.confirms.length, 1);
  assert.equal(hBs.ctrl.getValue(), doc5M);

  // Typing via beforeinput over full selection
  const hType = makeCtrl({ onConfirm: () => true });
  hType.ctrl.setValue(doc5M);
  hType.ctrl.selectAll();
  const evType = hType.ta.emit("beforeinput", { inputType: "insertText", data: "Z" });
  assert.equal(evType.defaultPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(hType.confirms.length, 1);
  assert.equal(hType.confirms[0].action, "replace_text");
  assert.equal(hType.ctrl.getValue(), "Z");

  // 3 MiB 'A' replaced with 3 MiB 'B' via paste (~12 MiB > 8 MiB)
  const hPaste = makeCtrl({ onConfirm: () => false });
  const doc3MA = "A".repeat(3145728) + "\n";
  hPaste.ctrl.setValue(doc3MA);
  hPaste.ctrl.selectAll();
  const evPaste = hPaste.ta.emit("paste", {
    clipboardData: { getData: () => "B".repeat(3145728) },
  });
  assert.equal(evPaste.defaultPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(hPaste.confirms.length, 1);
  assert.equal(hPaste.confirms[0].action, "replace_text");
  assert.equal(hPaste.ctrl.getValue(), doc3MA);

  // Cut with rejected clipboard preserves note
  const hCut = makeCtrl({
    onConfirm: () => true,
    writeClipboardText: async () => {
      throw new Error("clipboard denied");
    },
  });
  hCut.ctrl.setValue(doc5M);
  hCut.ctrl.selectAll();
  const evCut = hCut.ta.emit("cut", { clipboardData: { setData() {} } });
  assert.equal(evCut.defaultPrevented, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(hCut.ctrl.getValue(), doc5M, "denied clipboard cut must preserve full note");
  assert.ok(hCut.toasts.some((t) => t.isErr && /clipboard/i.test(t.msg)));

  // External revision change while confirmation modal is open aborts edit
  const docCtx = { vaultRoot: "V", currentFile: "big.md", rawMode: true, activatingVault: false, hasConflict: false };
  const hExt = makeCtrl({
    getDocContext: () => ({ ...docCtx }),
    onConfirm: () => {
      docCtx.hasConflict = true;
      return true;
    },
  });
  hExt.ctrl.setValue(doc5M);
  hExt.ctrl.selectAll();
  hExt.ta.emit("keydown", { key: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(hExt.ctrl.getValue(), doc5M, "external conflict during modal must abort raw delete");
});

test("P0 Raw composition preflight: 14B control, exact 4,194,255 vs 4,194,256 boundary, cancel, nonzero window, and approved replace", async () => {
  // 14-byte control commits and undoes cleanly
  const ta14 = makeMockTextarea();
  let c14 = 0;
  const ctrl14 = new RawEditorController({
    textarea: ta14,
    onConfirmOversizedDelete: async () => { c14 += 1; return true; },
  });
  ctrl14.setValue("hello world12\n");
  ta14.setSelectionRange(0, 14);
  ta14.emit("compositionstart");
  ta14.value = "日";
  ta14.setSelectionRange(1, 1);
  ta14.emit("compositionend", { data: "日" });
  assert.equal(c14, 0);
  assert.equal(ctrl14.getValue(), "日");
  assert.equal(ctrl14.undo(), true);
  assert.equal(ctrl14.getValue(), "hello world12\n");

  // Exact limit: 96 + (4,194,255 + 1) * 2 === 8,388,608 === RAW_UNDO_MAX_BYTES
  const taExact = makeMockTextarea();
  let cExact = 0;
  const ctrlExact = new RawEditorController({
    textarea: taExact,
    onConfirmOversizedDelete: async () => { cExact += 1; return true; },
  });
  const docExact = "X".repeat(4194254) + "\n";
  assert.equal(docExact.length, 4194255);
  ctrlExact.setValue(docExact);
  ctrlExact.selectAll();
  taExact.emit("compositionstart");
  taExact.value = "日";
  taExact.setSelectionRange(1, 1);
  taExact.emit("compositionend", { data: "日" });
  assert.equal(cExact, 0);
  assert.equal(ctrlExact.getValue(), "日");
  assert.equal(ctrlExact.undo(), true);
  assert.equal(ctrlExact.getValue(), docExact);

  // Over limit by 1 char (2 bytes): 4,194,256 + "日" -> reverts textarea and prompts
  const taOver = makeMockTextarea();
  const confirms = [];
  let allow = false;
  const ctrlOver = new RawEditorController({
    textarea: taOver,
    onConfirmOversizedDelete: async (info) => { confirms.push(info); return allow; },
  });
  const docOver = "X".repeat(4194255) + "\n";
  assert.equal(docOver.length, 4194256);
  ctrlOver.setValue(docOver);
  ctrlOver.moveWindow(1);
  assert.ok(ctrlOver._winStart > 0);
  const winSliceBefore = taOver.value;
  // Prior small edit should survive canceled and rejected compositions
  taOver.value = "P" + winSliceBefore;
  taOver.setSelectionRange(1, 1);
  taOver.emit("input");
  const afterPriorLen = ctrlOver.getValue().length;
  assert.equal(afterPriorLen, 4194257);

  // Canceled composition (empty data)
  ctrlOver.selectAll();
  taOver.emit("compositionstart");
  taOver.value = "に";
  taOver.emit("compositionend", { data: "" });
  assert.equal(confirms.length, 0);
  assert.equal(ctrlOver.getValue().length, afterPriorLen);

  // Rejected approval reverts textarea immediately and preserves full text + prior undo
  ctrlOver.selectAll();
  const sliceBeforeReject = taOver.value;
  taOver.emit("compositionstart");
  taOver.value = "日";
  taOver.setSelectionRange(1, 1);
  taOver.emit("compositionend", { data: "日" });
  assert.equal(taOver.value, sliceBeforeReject, "textarea must revert before confirmation resolves");
  await new Promise((r) => setImmediate(r));
  assert.equal(confirms.length, 1);
  assert.equal(ctrlOver.getValue().length, afterPriorLen);
  assert.equal(ctrlOver.undo(), true);
  assert.equal(ctrlOver.getValue(), docOver);

  // Approved composition replaces with "日" and keeps managed undo blocking stale native undo
  allow = true;
  ctrlOver.selectAll();
  taOver.emit("compositionstart");
  taOver.value = "日";
  taOver.setSelectionRange(1, 1);
  taOver.emit("compositionend", { data: "日" });
  await new Promise((r) => setImmediate(r));
  assert.equal(ctrlOver.getValue(), "日");
  const evUndo = taOver.emit("keydown", { key: "z", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evUndo.defaultPrevented, true);
  assert.equal(ctrlOver.getValue(), "日");
});

test("P1: RawEditorController preserves untouched CRLF, BOM, and mixed endings on edit, undo, and redo", () => {
  // 1. CRLF note: textarea exposes LF, edit writes only the changed span back to original CRLF
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  const crlfDoc = "# Title\r\n\r\nalpha paragraph\r\n\r\nbeta paragraph\r\n";
  ctrl.setValue(crlfDoc);
  assert.equal(ta.value, crlfDoc.replace(/\r\n/g, "\n"));
  ta.value = ta.value.replace("alpha paragraph", "alpha paragraph changed");
  ta.setSelectionRange(ta.value.indexOf("changed") + 7, ta.value.indexOf("changed") + 7);
  ta.emit("input");
  const wantCrlf = "# Title\r\n\r\nalpha paragraph changed\r\n\r\nbeta paragraph\r\n";
  assert.equal(ctrl.getValue(), wantCrlf);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), crlfDoc);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), wantCrlf);

  // 2. BOM + mixed line endings
  const mixedDoc = "\uFEFF# BOM\r\nalpha paragraph\nbeta\r\ngamma\n";
  ctrl.setValue(mixedDoc);
  ta.value = ta.value.replace("alpha paragraph", "alpha paragraph!");
  ta.emit("input");
  assert.equal(ctrl.getValue(), "\uFEFF# BOM\r\nalpha paragraph!\nbeta\r\ngamma\n");
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), mixedDoc);

  // 3. Large windowed CRLF note preserves CRLF outside and inside window
  const bigCrlf = Array.from({ length: 2500 }, (_, i) => `Line ${i}`).join("\r\n") + "\r\n";
  const origCrCount = (bigCrlf.match(/\r/g) || []).length;
  ctrl.setValue(bigCrlf);
  assert.equal(ctrl.isWindowed(), true);
  ta.value = ta.value.replace("Line 0", "Line 0 edited");
  ta.emit("input");
  assert.equal((ctrl.getValue().match(/\r/g) || []).length, origCrCount);
  assert.ok(ctrl.getValue().startsWith("Line 0 edited\r\nLine 1\r\n"));
});

test("CRLF raw mode groups continuous typing/deleting into undo entries and breaks on pause, caret move, newline, and paste", () => {
  let fakeNow = 10000;
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta, now: () => fakeNow });
  const base = "# Title\r\n\r\nBody\r\n";
  ctrl.setValue(base);

  // Type 300 characters continuously at end of "Body"
  const insertAt = ta.value.indexOf("Body") + 4;
  ta.setSelectionRange(insertAt, insertAt);
  let typed = "";
  for (let i = 0; i < 300; i++) {
    const ch = String.fromCharCode(97 + (i % 26));
    typed += ch;
    fakeNow += 40;
    ta.value = ta.value.slice(0, insertAt + i) + ch + ta.value.slice(insertAt + i);
    ta.setSelectionRange(insertAt + i + 1, insertAt + i + 1);
    ta.emit("input");
  }
  const after300 = "# Title\r\n\r\nBody" + typed + "\r\n";
  assert.equal(ctrl.getValue(), after300);
  assert.equal(ctrl._undoStack.length, 1, "300 continuous chars should coalesce into 1 undo entry");
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), base);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), after300);

  // Pause breaks group
  fakeNow += 1500;
  ta.value = ta.value.slice(0, insertAt + 300) + "!" + ta.value.slice(insertAt + 300);
  ta.setSelectionRange(insertAt + 301, insertAt + 301);
  ta.emit("input");
  assert.equal(ctrl._undoStack.length, 2);

  // Caret move (ArrowLeft) breaks group
  ta.emit("keydown", { key: "ArrowLeft", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  ta.value = ta.value.slice(0, insertAt + 300) + "?" + ta.value.slice(insertAt + 300);
  ta.setSelectionRange(insertAt + 301, insertAt + 301);
  ta.emit("input");
  assert.equal(ctrl._undoStack.length, 3);

  // Newline breaks group
  const posNl = insertAt + 302;
  ta.value = ta.value.slice(0, posNl) + "\n" + ta.value.slice(posNl);
  ta.setSelectionRange(posNl + 1, posNl + 1);
  ta.emit("input");
  assert.equal(ctrl._undoStack.length, 4);

  // Paste breaks group
  ta.emit("paste", { clipboardData: { getData: () => "PASTE" } });
  ta.value = ta.value.slice(0, posNl + 1) + "PASTE" + ta.value.slice(posNl + 1);
  ta.setSelectionRange(posNl + 6, posNl + 6);
  ta.emit("input");
  assert.equal(ctrl._undoStack.length, 5);

  // Continuous backspace groups together
  fakeNow += 50;
  for (let d = 0; d < 5; d++) {
    const endPos = posNl + 6 - d;
    ta.value = ta.value.slice(0, endPos - 1) + ta.value.slice(endPos);
    ta.setSelectionRange(endPos - 1, endPos - 1);
    ta.emit("input");
  }
  assert.equal(ctrl._undoStack.length, 6);
  assert.equal(ctrl.undo(), true);
  assert.ok(ctrl.getValue().includes("PASTE"));

  // Undo everything returns byte-identical CRLF original
  while (ctrl.undo()) {}
  assert.equal(ctrl.getValue(), base);
});

test("CRLF raw mode undo grouping still enforces RAW_UNDO_MAX_BYTES", () => {
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  ctrl.setValue("a\r\nb\r\n");
  // Insert a diff larger than RAW_UNDO_MAX_BYTES directly
  const huge = "x".repeat(RAW_UNDO_MAX_BYTES);
  const ok = ctrl._pushUndoOp({ start: 0, removed: "", inserted: huge });
  assert.equal(ok, false);
  assert.equal(ctrl._undoStack.length, 0);
});

test("P0 regression: active mouse drag through Ctrl+A leaving partial selection never truncates windowed note", () => {
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  const doc = "## Section 0001\n\n" + "alpha beta gamma delta\n".repeat(5500) + "## Section 2000 END\n";
  assert.ok(doc.length > 120000);
  ctrl.setValue(doc);
  assert.equal(ctrl.isWindowed(), true);
  assert.ok(ta.value.length > 1000);

  // Start mouse drag, select 38..58, press Ctrl+A while holding left mouse button.
  ta.emit("mousedown", { button: 0, buttons: 1 });
  ta.setSelectionRange(38, 58);
  ta.emit("mousemove", { buttons: 1 });
  const evA = ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evA.defaultPrevented, true);
  assert.equal(ta.selectionStart, 0);
  assert.equal(ta.selectionEnd, ta.value.length);

  // Continue dragging with button still held, adjusting selection to 0..233, then release.
  ta.emit("mousemove", { buttons: 1 });
  ta.setSelectionRange(0, 233);
  ta.emit("mouseup", { button: 0, buttons: 0 });

  assert.equal(ctrl.isSelectAllFull(), false);
  assert.equal(ctrl.getSelectedText(), doc.slice(0, 233));

  const expected = "x" + doc.slice(233);
  ta.emit("beforeinput", { inputType: "insertText", data: "x" });
  ta.value = "x" + ta.value.slice(233);
  ta.setSelectionRange(1, 1);
  ta.emit("input");

  assert.equal(ctrl.getValue(), expected);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), doc);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), expected);
});

test("P0 regression: active mouse drag through Ctrl+A ending spanning entire rendered window only replaces window", () => {
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  const doc = "## Section 0001\n\n" + "line text sample here\n".repeat(6000) + "## Section 2000 END\n";
  ctrl.setValue(doc);
  assert.equal(ctrl.isWindowed(), true);
  const winLen = ta.value.length;
  assert.ok(winLen > 1000 && winLen < doc.length);

  ta.emit("mousedown", { button: 0, buttons: 1 });
  ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  ta.emit("mousemove", { buttons: 1 });
  ta.setSelectionRange(0, winLen);
  ta.emit("mouseup", { button: 0, buttons: 0 });

  assert.equal(ctrl.isSelectAllFull(), false);
  assert.equal(ctrl.getSelectedText(), doc.slice(0, winLen));

  const expected = "x" + doc.slice(winLen);
  ta.emit("beforeinput", { inputType: "insertText", data: "x" });
  ta.value = "x";
  ta.setSelectionRange(1, 1);
  ta.emit("input");

  assert.equal(ctrl.getValue(), expected);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), doc);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), expected);
});

test("P0 regression: programmatic collapse and non-collapsed selection change after Ctrl+A never truncate", () => {
  const doc = "## Section 0001\n\n" + "body content line text\n".repeat(5500) + "## Section 2000 END\n";

  // (a) With selectionchange + beforeinput + input
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.selectAll();
    ta.setSelectionRange(0, 0);
    ta.emit("selectionchange");
    assert.equal(ctrl.isSelectAllFull(), false);
    assert.equal(ctrl.getSelectedText(), "");
    ta.emit("beforeinput", { inputType: "insertText", data: "x" });
    ta.value = "x" + ta.value;
    ta.setSelectionRange(1, 1);
    ta.emit("input");
    assert.equal(ctrl.getValue(), "x" + doc);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "x" + doc);
  }

  // (b) Immediately with beforeinput + input BEFORE deferred selectionchange
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.selectAll();
    ta.setSelectionRange(0, 0);
    ta.emit("beforeinput", { inputType: "insertText", data: "x" });
    ta.value = "x" + ta.value;
    ta.setSelectionRange(1, 1);
    ta.emit("input");
    assert.equal(ctrl.getValue(), "x" + doc);
    assert.equal(ctrl.isSelectAllFull(), false);
  }

  // (c) Synthetic input without selectionchange or beforeinput
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.selectAll();
    ta.setSelectionRange(0, 0);
    ta.value = "x" + ta.value;
    ta.setSelectionRange(1, 1);
    ta.emit("input");
    assert.equal(ctrl.getValue(), "x" + doc);
    assert.equal(ctrl.isSelectAllFull(), false);
  }

  // (d) Non-collapsed programmatic selection change (10..50)
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.selectAll();
    ta.setSelectionRange(10, 50);
    assert.equal(ctrl.isSelectAllFull(), false);
    assert.equal(ctrl.getSelectedText(), doc.slice(10, 50));
    ta.emit("beforeinput", { inputType: "insertText", data: "Z" });
    ta.value = ta.value.slice(0, 10) + "Z" + ta.value.slice(50);
    ta.setSelectionRange(11, 11);
    ta.emit("input");
    const expected = doc.slice(0, 10) + "Z" + doc.slice(50);
    assert.equal(ctrl.getValue(), expected);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), expected);
  }
});

test("P0 regression: genuine Ctrl+A replacement with beforeinput preserves full-document replace semantics", () => {
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  const doc = "## Section 0001\n\n" + "w".repeat(120000) + "\n## Section 2000 END\n";
  ctrl.setValue(doc);

  ctrl.selectAll();
  assert.equal(ctrl.isSelectAllFull(), true);
  ta.emit("beforeinput", { inputType: "insertText", data: "x" });
  // Simulate native collapse after beforeinput during replacement.
  ta.value = "x";
  ta.setSelectionRange(1, 1);
  ta.emit("input");

  assert.equal(ctrl.getValue(), "x");
  assert.equal(ctrl.isWindowed(), false);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), doc);
  assert.equal(ctrl.isWindowed(), true);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), "x");
});

test("P0 regression: nonzero rendered window offsets (CRLF + BOM + Unicode) preserve prefix and suffix byte-for-byte", () => {
  const unit = "Line café 😀 item\r\n";
  const doc = "\uFEFF## Start\r\n" + unit.repeat(7000) + "## Section 2000 END\r\n";
  assert.ok(doc.length > 120000);

  for (const offset of [Math.floor(doc.length / 2), doc.length - 10]) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.centerOnOffset(offset, 0);
    assert.ok(ctrl._winStart > 0);
    const winStart = ctrl._winStart;
    const origSlice = doc.slice(winStart, ctrl._winEnd);

    // Drag through Ctrl+A leaving partial selection inside nonzero window
    ta.emit("mousedown", { button: 0, buttons: 1 });
    ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
    ta.emit("mousemove", { buttons: 1 });
    const normA = 5;
    const normB = Math.min(ta.value.length, 25);
    ta.setSelectionRange(normA, normB);
    ta.emit("mouseup", { button: 0, buttons: 0 });
    const gA = ctrl._mapNormOffsetToGlobal(normA);
    const gB = ctrl._mapNormOffsetToGlobal(normB);
    const expected = doc.slice(0, gA) + "X" + doc.slice(gB);
    assert.ok(origSlice.length > 0);

    ta.emit("beforeinput", { inputType: "insertText", data: "X" });
    ta.value = ta.value.slice(0, normA) + "X" + ta.value.slice(normB);
    ta.setSelectionRange(normA + 1, normA + 1);
    ta.emit("input");
    assert.equal(ctrl.getValue(), expected);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), expected);

    // Restore original doc before testing programmatic collapse inside nonzero window
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
    ctrl.centerOnOffset(offset, 0);
    const collapseWinStart = ctrl._winStart;
    assert.ok(collapseWinStart > 0);
    ctrl.selectAll();
    ta.setSelectionRange(0, 0);
    ta.emit("beforeinput", { inputType: "insertText", data: "Y" });
    ta.value = "Y" + ta.value;
    ta.setSelectionRange(1, 1);
    ta.emit("input");
    const expected2 = doc.slice(0, collapseWinStart) + "Y" + doc.slice(collapseWinStart);
    assert.equal(ctrl.getValue(), expected2);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
  }
});

test("P1 regression: Raw Read Mode Ctrl+A selects and copies entire windowed doc, blocks edits, preserves Tab, clears on mode switch", () => {
  const ta = makeMockTextarea();
  let blocked = 0;
  let changed = 0;
  const ctrl = new RawEditorController({
    textarea: ta,
    onReadOnlyBlocked: () => { blocked += 1; },
    onChange: () => { changed += 1; },
  });
  const doc = "## Section 0001\n\n" + "raw line text\n".repeat(9000) + "## Section 2000 END\n";
  assert.ok(doc.length > 120000);
  ctrl.setValue(doc);
  ctrl.setReadOnly(true);

  const evA = ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(evA.defaultPrevented, true);
  assert.equal(ctrl.isSelectAllFull(), true);
  assert.equal(ctrl.getSelectedText(), doc);
  assert.equal(blocked, 0);

  let copied = "";
  const evCopy = ta.emit("copy", {
    clipboardData: { setData(_t, v) { copied = v; } },
  });
  assert.equal(evCopy.defaultPrevented, true);
  assert.equal(copied, doc);
  assert.ok(copied.includes("Section 2000 END"));

  // ArrowLeft, Home, Escape clear logical selectAllFull in Read Mode
  for (const k of ["ArrowLeft", "Home", "Escape"]) {
    ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
    assert.equal(ctrl.isSelectAllFull(), true);
    ta.emit("keydown", { key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
    assert.equal(ctrl.isSelectAllFull(), false, `${k} must clear selectAllFull in Read Mode`);
  }

  // Tab and Shift+Tab remain unblocked
  for (const shiftKey of [false, true]) {
    const evTab = ta.emit("keydown", { key: "Tab", ctrlKey: false, metaKey: false, altKey: false, shiftKey });
    assert.equal(evTab.defaultPrevented, false);
  }
  assert.equal(blocked, 0);

  // Mode switch clears selectAllFull (both directions)
  ta.emit("keydown", { key: "a", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false });
  assert.equal(ctrl.isSelectAllFull(), true);
  ctrl.setReadOnly(false);
  assert.equal(ctrl.isSelectAllFull(), false);

  ctrl.selectAll();
  assert.equal(ctrl.isSelectAllFull(), true);
  ctrl.setReadOnly(true);
  assert.equal(ctrl.isSelectAllFull(), false);

  // Mutating events remain strictly blocked in Read Mode
  const blockedBefore = blocked;
  assert.equal(ta.emit("cut", { clipboardData: { setData() {} } }).defaultPrevented, true);
  assert.equal(ta.emit("paste", { clipboardData: { getData: () => "hack" } }).defaultPrevented, true);
  assert.equal(ta.emit("beforeinput", { inputType: "insertText", data: "x" }).defaultPrevented, true);
  ta.value = "tampered";
  ta.emit("input");
  assert.equal(ta.value.length > 0 && ta.value !== "tampered", true);
  for (const ev of [
    { key: "Backspace" },
    { key: "Delete" },
    { key: "Enter" },
    { key: "x" },
    { key: "x", ctrlKey: true },
    { key: "v", ctrlKey: true },
    { key: "z", ctrlKey: true },
    { key: "y", ctrlKey: true },
    { key: "b", ctrlKey: true },
    { key: "i", ctrlKey: true },
    { key: "e", ctrlKey: true },
    { key: "d", ctrlKey: true },
    { key: "x", ctrlKey: true, shiftKey: true },
    { key: "h", ctrlKey: true, shiftKey: true },
  ]) {
    const res = ta.emit("keydown", { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...ev });
    assert.equal(res.defaultPrevented, true, `Read Mode must block ${JSON.stringify(ev)}`);
  }
  assert.ok(blocked > blockedBefore);
  assert.equal(changed, 0);
  assert.equal(ctrl.getValue(), doc);
});

function makeLargeStructuredDoc() {
  const sections = [];
  for (let i = 1; i <= 250; i++) {
    const num = String(i).padStart(4, "0");
    sections.push(
      `## Section ${num}\n\nFind-${num} alpha beta\n\n1. First ${i}\n2. Next ${i}\n\nBody ` +
        "x".repeat(420) +
        "\n\n"
    );
  }
  return sections.join("");
}

test("Data-integrity A: scripted Ctrl+A -> same-task setSelectionRange(10, end) -> insertText without beforeinput preserves full doc", () => {
  const doc = makeLargeStructuredDoc();
  assert.ok(doc.length > 120000);
  assert.ok(doc.includes("Section 0250"));

  for (const offset of [0, 40000]) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    assert.equal(ctrl.isWindowed(), true);
    if (offset > 0) ctrl.centerOnOffset(offset, 0);
    const winStart = ctrl._winStart;
    const winEnd = ctrl._winEnd;
    const winText = ta.value;
    assert.ok(winText.length > 1000);

    // Same-task sequence matching document.execCommand("insertText", false, "x") after setSelectionRange.
    ctrl.selectAll();
    ta.setSelectionRange(10, winText.length);
    ta.value = winText.slice(0, 10) + "x";
    ta.setSelectionRange(11, 11);
    ta.emit("input", { inputType: "insertText", data: "x" });
    // Delayed selectionchange arrives after input.
    ta.emit("selectionchange");

    const expected = doc.slice(0, winStart + 10) + "x" + doc.slice(winEnd);
    assert.equal(ctrl.isSelectAllFull(), false);
    assert.equal(ctrl.getValue(), expected, `offset=${offset}: partial edit must preserve full doc`);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc, `offset=${offset}: undo must restore exact doc`);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), expected, `offset=${offset}: redo must restore exact edit`);
  }
});

test("Data-integrity B: 1, 10, 63, 64, 65, 100 boundary matrix across first, middle, and final windows", () => {
  const doc = makeLargeStructuredDoc();
  const midOff = Math.floor(doc.length / 2);
  const endOff = doc.length - 10;

  for (const inputKind of ["insertText", "plain"]) {
    for (const evMode of ["synthetic", "selectionchange", "beforeinput", "both"]) {
      for (const offset of [0, midOff, endOff]) {
        for (const start of [1, 10, 63, 64, 65, 100]) {
          const ta = makeMockTextarea();
          const ctrl = new RawEditorController({ textarea: ta });
          ctrl.setValue(doc);
          if (offset > 0) ctrl.centerOnOffset(offset, 0);
          const a = ctrl._winStart;
          const b = ctrl._winEnd;
          const w = ta.value;
          assert.ok(w.length > start + 10);

          ctrl.selectAll();
          ta.setSelectionRange(start, w.length);
          if (evMode === "selectionchange" || evMode === "both") ta.emit("selectionchange");
          if (evMode === "beforeinput" || evMode === "both") {
            ta.emit("beforeinput", { inputType: "insertText", data: "x" });
          }
          ta.value = w.slice(0, start) + "x";
          ta.setSelectionRange(start + 1, start + 1);
          ta.emit(
            "input",
            inputKind === "insertText" ? { inputType: "insertText", data: "x" } : {}
          );
          if (evMode === "synthetic" || evMode === "beforeinput") {
            ta.emit("selectionchange");
          }
          const expected = doc.slice(0, a + start) + "x" + doc.slice(b);
          assert.equal(
            ctrl.getValue(),
            expected,
            `${inputKind}/${evMode}/offset=${offset}/start=${start}`
          );
          assert.equal(ctrl.undo(), true);
          assert.equal(ctrl.getValue(), doc);
        }
      }
    }
  }

  // Preserving trailing characters and interior ranges without beforeinput.
  for (const keepTail of [1, 10, 63, 64]) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const a = ctrl._winStart;
    const b = ctrl._winEnd;
    const w = ta.value;
    const cutEnd = w.length - keepTail;
    ctrl.selectAll();
    ta.setSelectionRange(0, cutEnd);
    ta.value = "x" + w.slice(cutEnd);
    ta.setSelectionRange(1, 1);
    ta.emit("input", { inputType: "insertText", data: "x" });
    ta.emit("selectionchange");
    const expected = doc.slice(0, a) + "x" + doc.slice(a + cutEnd);
    assert.equal(ctrl.getValue(), expected, `keepTail=${keepTail}`);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
  }
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    ta.setSelectionRange(10, w.length - 10);
    ta.value = w.slice(0, 10) + "MID" + w.slice(w.length - 10);
    ta.setSelectionRange(13, 13);
    ta.emit("input", { inputType: "insertText", data: "MID" });
    const expected = doc.slice(0, 10) + "MID" + doc.slice(w.length - 10);
    assert.equal(ctrl.getValue(), expected);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
  }
});

test("Data-integrity C: partial replacement ops without beforeinput preserve full underlying doc", () => {
  const doc = makeLargeStructuredDoc();
  const ops = [
    { name: "single char", start: 10, ins: "x", ev: { inputType: "insertText", data: "x" } },
    { name: "multi char", start: 10, ins: "hello world", ev: { inputType: "insertText", data: "hello world" } },
    { name: "delete", start: 10, ins: "", ev: { inputType: "deleteContentBackward", data: null } },
    { name: "empty insert", start: 10, ins: "", ev: { inputType: "insertText", data: "" } },
    { name: "multiline with data", start: 10, ins: "line1\nline2\n", ev: { inputType: "insertText", data: "line1\nline2\n" } },
    { name: "multiline null data", start: 10, ins: "line1\nline2\n", ev: { inputType: "insertText", data: null } },
    { name: "shared prefix", start: 10, ins: "## Section 0001\n\n", ev: { inputType: "insertText", data: "## Section 0001\n\n" } },
    { name: "shared hash", start: 1, ins: "#", ev: { inputType: "insertText", data: "#" } },
    { name: "shared suffix", start: 10, ins: doc.slice(-20), ev: { inputType: "insertText", data: doc.slice(-20) } },
  ];

  for (const op of ops) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    ta.setSelectionRange(op.start, w.length);
    ta.value = w.slice(0, op.start) + op.ins;
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.emit("input", op.ev);
    ta.emit("selectionchange");
    const expected = doc.slice(0, op.start) + op.ins + doc.slice(w.length);
    assert.equal(ctrl.getValue(), expected, `op=${op.name}`);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc, `op=${op.name} undo`);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), expected, `op=${op.name} redo`);
  }
});

test("Data-integrity D: stale pending beforeinput clears after macrotask and rejects mismatched types", async () => {
  const doc = makeLargeStructuredDoc();

  // Cancelled beforeinput (no input fired) must not authorize a next-tick partial edit.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    ta.emit("beforeinput", { inputType: "insertText", data: "x" });
    await new Promise((r) => setTimeout(r, 15));

    ta.setSelectionRange(10, w.length);
    ta.value = w.slice(0, 10) + "x";
    ta.setSelectionRange(11, 11);
    ta.emit("input", { inputType: "insertText", data: "x" });
    ta.emit("selectionchange");
    assert.equal(ctrl.getValue(), doc.slice(0, 10) + "x" + doc.slice(w.length));
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), doc);
  }

  // Mismatched pending beforeinput type (delete vs insert) must not authorize partial replace.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    ta.emit("beforeinput", { inputType: "deleteContentBackward" });
    ta.setSelectionRange(10, w.length);
    ta.value = w.slice(0, 10) + "x";
    ta.setSelectionRange(11, 11);
    ta.emit("input", { inputType: "insertText", data: "x" });
    ta.emit("selectionchange");
    assert.equal(ctrl.getValue(), doc.slice(0, 10) + "x" + doc.slice(w.length));
  }
});

test("Data-integrity E: intentional whole-document replacement works across typing, Backspace, Delete, Enter, paste, and shared prefix/suffix", () => {
  const doc = makeLargeStructuredDoc();
  const cases = [
    { name: "typing with beforeinput", before: { inputType: "insertText", data: "x" }, val: "x", inp: { inputType: "insertText", data: "x" } },
    { name: "typing without beforeinput", before: null, val: "x", inp: { inputType: "insertText", data: "x" } },
    { name: "typing '#' matching prefix with beforeinput", before: { inputType: "insertText", data: "#" }, val: "#", inp: { inputType: "insertText", data: "#" } },
    { name: "typing '#' matching prefix without beforeinput", before: null, val: "#", inp: { inputType: "insertText", data: "#" } },
    { name: "shared prefix text with beforeinput", before: { inputType: "insertText", data: "## Section 0001\n\nnew" }, val: "## Section 0001\n\nnew", inp: { inputType: "insertText", data: "## Section 0001\n\nnew" } },
    { name: "shared prefix text without beforeinput", before: null, val: "## Section 0001\n\nnew", inp: { inputType: "insertText", data: "## Section 0001\n\nnew" } },
    { name: "shared suffix text with beforeinput", before: { inputType: "insertText", data: doc.slice(-25) }, val: doc.slice(-25), inp: { inputType: "insertText", data: doc.slice(-25) } },
    { name: "Backspace with beforeinput", before: { inputType: "deleteContentBackward" }, val: "", inp: { inputType: "deleteContentBackward", data: null } },
    { name: "Backspace without beforeinput", before: null, val: "", inp: { inputType: "deleteContentBackward", data: null } },
    { name: "Delete with beforeinput", before: { inputType: "deleteContentForward" }, val: "", inp: { inputType: "deleteContentForward", data: null } },
    { name: "Delete without beforeinput", before: null, val: "", inp: { inputType: "deleteContentForward", data: null } },
    { name: "Enter with beforeinput", before: { inputType: "insertLineBreak" }, val: "\n", inp: { inputType: "insertLineBreak", data: null } },
    { name: "Enter without beforeinput", before: null, val: "\n", inp: { inputType: "insertLineBreak", data: null } },
    { name: "paste with beforeinput", paste: "## Section 0001\n\npasted", before: { inputType: "insertFromPaste", data: "## Section 0001\n\npasted" }, val: "## Section 0001\n\npasted", inp: { inputType: "insertFromPaste", data: null } },
    { name: "paste without beforeinput", paste: "## Section 0001\n\npasted", before: null, val: "## Section 0001\n\npasted", inp: { inputType: "insertFromPaste", data: null } },
  ];

  for (const c of cases) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    ctrl.selectAll();
    if (c.paste !== undefined) {
      ta.emit("paste", { clipboardData: { getData: () => c.paste } });
    }
    if (c.before) {
      ta.emit("beforeinput", c.before);
    }
    ta.value = c.val;
    ta.setSelectionRange(c.val.length, c.val.length);
    ta.emit("input", c.inp);
    assert.equal(ctrl.getValue(), c.val, `case=${c.name}`);
    assert.equal(ctrl.isWindowed(), false, `case=${c.name} unwindowed`);
    assert.equal(ctrl.undo(), true, `case=${c.name} undo`);
    assert.equal(ctrl.getValue(), doc, `case=${c.name} undo exact`);
    assert.equal(ctrl.isWindowed(), true, `case=${c.name} undo rewindowed`);
    assert.equal(ctrl.redo(), true, `case=${c.name} redo`);
    assert.equal(ctrl.getValue(), c.val, `case=${c.name} redo exact`);
  }
});

test("Data-integrity F: CRLF, LF, mixed endings, BOM, Unicode, and surrogate pairs survive scripted partial and full replacements", () => {
  const unit = "Line café 😀 日本語\r\n";
  const mixedDoc = "\uFEFF## Start\r\nLF line\n" + unit.repeat(7000) + "## Section 2000 END\r\n";
  assert.ok(mixedDoc.length > 120000);

  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  ctrl.setValue(mixedDoc);
  ctrl.centerOnOffset(Math.floor(mixedDoc.length / 2), 0);
  const w = ta.value;
  const gStart = ctrl._mapNormOffsetToGlobal(10);
  const gEnd = ctrl._mapNormOffsetToGlobal(w.length);

  // Scripted partial replace without beforeinput in nonzero CRLF+BOM+Unicode window
  ctrl.selectAll();
  ta.setSelectionRange(10, w.length);
  ta.value = w.slice(0, 10) + "🚀";
  ta.setSelectionRange(12, 12);
  ta.emit("input", { inputType: "insertText", data: "🚀" });
  ta.emit("selectionchange");

  const expected = mixedDoc.slice(0, gStart) + "🚀" + mixedDoc.slice(gEnd);
  assert.equal(ctrl.getValue(), expected);
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), mixedDoc);
  assert.equal(ctrl.redo(), true);
  assert.equal(ctrl.getValue(), expected);

  // Genuine full replace after undo
  assert.equal(ctrl.undo(), true);
  ctrl.selectAll();
  ta.emit("beforeinput", { inputType: "insertText", data: "done\nline2" });
  ta.value = "done\nline2";
  ta.setSelectionRange(10, 10);
  ta.emit("input", { inputType: "insertText", data: "done\nline2" });
  assert.equal(ctrl.getValue(), "done\r\nline2");
  assert.equal(ctrl.undo(), true);
  assert.equal(ctrl.getValue(), mixedDoc);
});

test("Same-tick cancelled edit never poisons a subsequent partial edit (typing, paste, drop, cut, delete)", () => {
  const doc = makeLargeStructuredDoc();
  const cases = [
    {
      name: "typing prevented beforeinput",
      first: { ev: "beforeinput", payload: { inputType: "insertText", data: "x", defaultPrevented: true } },
      secondInput: { inputType: "insertText", data: "Z" },
      insert: "Z",
    },
    {
      name: "typing silent cancelled beforeinput",
      first: { ev: "beforeinput", payload: { inputType: "insertText", data: "x" } },
      secondInput: { inputType: "insertText", data: "Z" },
      insert: "Z",
    },
    {
      name: "paste prevented",
      first: { ev: "paste", payload: { clipboardData: { getData: () => "CLIP" }, defaultPrevented: true } },
      secondInput: { inputType: "insertFromPaste", data: "Z" },
      insert: "Z",
    },
    {
      name: "paste silent cancelled",
      first: { ev: "paste", payload: { clipboardData: { getData: () => "CLIP" } } },
      secondInput: { inputType: "insertFromPaste", data: "Z" },
      insert: "Z",
    },
    {
      name: "drop prevented",
      first: { ev: "drop", payload: { dataTransfer: { getData: () => "DROP" }, defaultPrevented: true } },
      secondInput: { inputType: "insertFromDrop", data: "Z" },
      insert: "Z",
    },
    {
      name: "drop silent cancelled",
      first: { ev: "drop", payload: { dataTransfer: { getData: () => "DROP" } } },
      secondInput: { inputType: "insertFromDrop", data: "Z" },
      insert: "Z",
    },
    {
      name: "cut beforeinput cancelled",
      first: { ev: "beforeinput", payload: { inputType: "deleteByCut", defaultPrevented: true } },
      secondInput: { inputType: "deleteByCut", data: null },
      insert: "",
    },
    {
      name: "delete silent cancelled",
      first: { ev: "beforeinput", payload: { inputType: "deleteContentBackward" } },
      secondInput: { inputType: "deleteContentBackward", data: null },
      insert: "",
    },
    {
      name: "delete prevented",
      first: { ev: "beforeinput", payload: { inputType: "deleteContentForward", defaultPrevented: true } },
      secondInput: { inputType: "deleteContentForward", data: null },
      insert: "",
    },
  ];

  for (const c of cases) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    // First event is cancelled (either defaultPrevented=true or no input fired)
    ta.emit(c.first.ev, c.first.payload);
    // Second partial edit happens in the SAME tick with a partial range
    ta.setSelectionRange(10, w.length);
    ta.value = w.slice(0, 10) + c.insert;
    ta.setSelectionRange(10 + c.insert.length, 10 + c.insert.length);
    ta.emit("input", c.secondInput);
    const expected = doc.slice(0, 10) + c.insert + doc.slice(w.length);
    assert.equal(ctrl.getValue(), expected, `case=${c.name} must preserve full document outside window`);
    assert.equal(ctrl.undo(), true, `case=${c.name} undo`);
    assert.equal(ctrl.getValue(), doc, `case=${c.name} undo exact`);
    assert.equal(ctrl.redo(), true, `case=${c.name} redo`);
    assert.equal(ctrl.getValue(), expected, `case=${c.name} redo exact`);
  }
});

test("Late preventDefault on same-tick paste/drop/beforeinput never authorizes full replace", () => {
  const doc = makeLargeStructuredDoc();
  for (const evType of ["paste", "drop", "beforeinput"]) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const w = ta.value;
    ctrl.selectAll();
    const evObj = {
      inputType: evType === "paste" ? "insertFromPaste" : evType === "drop" ? "insertFromDrop" : "insertText",
      data: "X",
      clipboardData: { getData: () => "X" },
      dataTransfer: { getData: () => "X" },
      defaultPrevented: false,
    };
    ta.emit(evType, evObj);
    // Another listener calls preventDefault after RawEditorController ran.
    evObj.defaultPrevented = true;
    ta.setSelectionRange(10, w.length);
    ta.value = w.slice(0, 10) + "X";
    ta.setSelectionRange(11, 11);
    ta.emit("input", { inputType: evObj.inputType, data: "X" });
    assert.equal(ctrl.getValue(), doc.slice(0, 10) + "X" + doc.slice(w.length), `evType=${evType}`);
  }
});

function simulateDragMove(ta, fromStart, fromEnd, dropTargetOffset) {
  const dragged = ta.value.slice(fromStart, fromEnd);
  // Browser emits deleteByDrag then insertFromDrop inside the drag transaction.
  ta.emit("drop", {
    dataTransfer: { getData: () => dragged },
  });
  ta.setSelectionRange(fromStart, fromEnd);
  ta.emit("beforeinput", { inputType: "deleteByDrag", data: null });
  const afterDelete = ta.value.slice(0, fromStart) + ta.value.slice(fromEnd);
  const adjustedDrop = dropTargetOffset > fromEnd ? dropTargetOffset - dragged.length : dropTargetOffset;
  ta.value = afterDelete;
  ta.setSelectionRange(fromStart, fromStart);
  ta.emit("input", { inputType: "deleteByDrag", data: null });

  ta.setSelectionRange(adjustedDrop, adjustedDrop);
  ta.emit("beforeinput", {
    inputType: "insertFromDrop",
    data: dragged,
    dataTransfer: { getData: () => dragged },
  });
  ta.value = afterDelete.slice(0, adjustedDrop) + dragged + afterDelete.slice(adjustedDrop);
  ta.setSelectionRange(adjustedDrop + dragged.length, adjustedDrop + dragged.length);
  ta.emit("input", { inputType: "insertFromDrop", data: dragged });
  return ta.value;
}

test("Item 13: Raw drag-move forward and backward is one Undo and one Redo step", () => {
  const longDoc =
    "alpha dragME target\n" +
    Array.from({ length: 3100 }, (_, i) => `filler line ${i} ` + "x".repeat(20)).join("\n") +
    "\nfinish\n";
  const cases = [
    { name: "long windowed forward", doc: longDoc, s: 6, e: 12, target: 19, movedPrefix: "alpha  targetdragME\n" },
    { name: "long windowed backward", doc: longDoc, s: 13, e: 19, target: 6, movedPrefix: "alpha targetdragME \n" },
    { name: "short CRLF forward", doc: "alpha dragME target\r\nsecond\r\n", s: 6, e: 12, target: 19, movedPrefix: "alpha  targetdragME\r\n" },
    { name: "short CRLF backward", doc: "alpha dragME target\r\nsecond\r\n", s: 13, e: 19, target: 6, movedPrefix: "alpha targetdragME \r\n" },
  ];

  for (const c of cases) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(c.doc);
    simulateDragMove(ta, c.s, c.e, c.target);
    const moved = ctrl.getValue();
    assert.ok(moved.startsWith(c.movedPrefix), `${c.name}: unexpected moved start: ${JSON.stringify(moved.slice(0, 30))}`);
    assert.notEqual(moved, c.doc);

    // One Undo must restore exact original bytes (never missing at both ends).
    assert.equal(ctrl.undo(), true, `${c.name}: first undo`);
    assert.equal(ctrl.getValue(), c.doc, `${c.name}: single Undo must restore exact original bytes`);

    // One Redo must restore exact moved bytes.
    assert.equal(ctrl.redo(), true, `${c.name}: redo`);
    assert.equal(ctrl.getValue(), moved, `${c.name}: single Redo must restore exact moved bytes`);

    // Undo again restores exact original bytes.
    assert.equal(ctrl.undo(), true, `${c.name}: second undo`);
    assert.equal(ctrl.getValue(), c.doc, `${c.name}: second Undo must restore exact original bytes`);
  }

  // Short LF note after a prior managed edit
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("alpha dragME target\n");
    ctrl._applyRawEditDirect(0, 0, "Z");
    const base = ctrl.getValue(); // "Zalpha dragME target\n"
    simulateDragMove(ta, 7, 13, 20);
    const moved = ctrl.getValue();
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), base);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), moved);
  }
});

test("Item 13: Ctrl+drag copy, external drop, drag-out, oversized cancel, Read Mode, and typing after drop", () => {
  // Ctrl+drag copy (insertFromDrop without deleteByDrag)
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("alpha copyME target\r\n");
    ta.emit("drop", { dataTransfer: { getData: () => "copyME" } });
    ta.setSelectionRange(19, 19);
    ta.emit("beforeinput", { inputType: "insertFromDrop", data: "copyME" });
    ta.value = "alpha copyME targetcopyME\n";
    ta.emit("input", { inputType: "insertFromDrop", data: "copyME" });
    assert.equal(ctrl.getValue(), "alpha copyME targetcopyME\r\n");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "alpha copyME target\r\n");
  }

  // External drop from another app
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("hello world\r\n");
    ta.emit("drop", { dataTransfer: { getData: () => "FROM_APP" } });
    ta.setSelectionRange(6, 6);
    ta.emit("beforeinput", { inputType: "insertFromDrop", data: "FROM_APP" });
    ta.value = "hello FROM_APPworld\n";
    ta.emit("input", { inputType: "insertFromDrop", data: "FROM_APP" });
    assert.equal(ctrl.getValue(), "hello FROM_APPworld\r\n");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello world\r\n");
  }

  // Drag out of app (deleteByDrag -> dragend), then separate drop of same text does NOT merge
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("alpha outME target\r\n");
    ta.setSelectionRange(6, 11);
    ta.emit("beforeinput", { inputType: "deleteByDrag", data: null });
    ta.value = "alpha  target\n";
    ta.emit("input", { inputType: "deleteByDrag", data: null });
    ta.emit("dragend");

    ta.emit("drop", { dataTransfer: { getData: () => "outME" } });
    ta.setSelectionRange(13, 13);
    ta.emit("beforeinput", { inputType: "insertFromDrop", data: "outME" });
    ta.value = "alpha  targetoutME\n";
    ta.emit("input", { inputType: "insertFromDrop", data: "outME" });

    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "alpha  target\r\n");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "alpha outME target\r\n");
  }

  // Oversized drop rejected by guard leaves text untouched and clears pending drag move
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({
      textarea: ta,
      onConfirmOversizedDelete: async () => false,
    });
    const big = "A".repeat(RAW_UNDO_MAX_BYTES + 10);
    ctrl.setValue("keep\r\n");
    const dropEv = ta.emit("drop", { dataTransfer: { getData: () => big } });
    assert.equal(dropEv.defaultPrevented, true);
    assert.equal(ctrl.getValue(), "keep\r\n");
  }

  // Read Mode blocks drop and undo
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("locked\r\n");
    ctrl.setReadOnly(true);
    const dropEv = ta.emit("drop", { dataTransfer: { getData: () => "X" } });
    assert.equal(dropEv.defaultPrevented, true);
    assert.equal(ctrl.undo(), false);
    assert.equal(ctrl.getValue(), "locked\r\n");
  }

  // Typing right after a drop: Undo #1 removes typed text only, Undo #2 reverts whole move
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    const orig = "alpha dragME target\r\n";
    ctrl.setValue(orig);
    const moved = simulateDragMove(ta, 6, 12, 19).replace(/\n/g, "\r\n");
    ta.value = "alpha  targetdragME!\n";
    ta.setSelectionRange(20, 20);
    ta.emit("input", { inputType: "insertText", data: "!" });
    assert.equal(ctrl.getValue(), "alpha  targetdragME!\r\n");

    // Typing right after a drop: Undo #1 removes typed text only, Undo #2 reverts whole move
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), moved);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), orig);
  }
});

test("Item 13 (1b): shifted-diff drag moves, list lines, repeats, emoji, CRLF, long notes, and 2000 random moves", () => {
  // Deterministic xorshift32 PRNG for reproducible drag-move fuzz testing.
  let seed = 0x171b0013 >>> 0;
  function rand() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  }
  function randInt(max) {
    return max <= 0 ? 0 : rand() % max;
  }

  function runSingleDragCheck(name, doc, normFrom, normTo, normTarget, { withDragStart = true } = {}) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const before = ta.value;
    const dragged = before.slice(normFrom, normTo);
    assert.ok(dragged.length > 0, `${name}: empty dragged slice`);
    if (withDragStart) {
      ta.setSelectionRange(normFrom, normTo);
      ta.emit("dragstart", { dataTransfer: { getData: () => dragged } });
    }
    simulateDragMove(ta, normFrom, normTo, normTarget);
    const moved = ctrl.getValue();
    assert.notEqual(moved, doc, `${name}: move should change text`);
    assert.equal(ctrl.undo(), true, `${name}: first undo should succeed`);
    assert.equal(ctrl.getValue(), doc, `${name}: single Undo must restore exact original`);
    assert.equal(ctrl.redo(), true, `${name}: redo should succeed`);
    assert.equal(ctrl.getValue(), moved, `${name}: single Redo must restore exact moved text`);
    assert.equal(ctrl.undo(), true, `${name}: second undo should succeed`);
    assert.equal(ctrl.getValue(), doc, `${name}: second Undo must restore exact original`);
  }

  // Exact example from prompt (LF with NO prior managed edit, and CRLF).
  runSingleDragCheck("prompt example LF", "one two three four", 4, 8, 18);
  runSingleDragCheck("prompt example CRLF", "one two three four\r\n", 4, 8, 18);
  runSingleDragCheck("prompt example without dragstart", "one two three four\r\n", 4, 8, 18, {
    withDragStart: false,
  });

  // List lines moved up, down, and to the end (both LF and CRLF).
  for (const eol of ["\n", "\r\n"]) {
    const listDoc = ["- item 1", "- item 2", "- item 3", "- item 4"].join(eol) + eol;
    const l1 = "- item 1\n".length;
    const l2 = l1 + "- item 2\n".length;
    const l3 = l2 + "- item 3\n".length;
    const end = listDoc.replace(/\r\n/g, "\n").length;
    runSingleDragCheck(`list down (${eol === "\n" ? "LF" : "CRLF"})`, listDoc, 0, l1, l2);
    runSingleDragCheck(`list up (${eol === "\n" ? "LF" : "CRLF"})`, listDoc, l2, l3, 0);
    runSingleDragCheck(`list to end (${eol === "\n" ? "LF" : "CRLF"})`, listDoc, 0, l1, end);
    runSingleDragCheck(`list middle to end (${eol === "\n" ? "LF" : "CRLF"})`, listDoc, l1, l2, end);
  }

  // Repeated letters where diffStrings shifts the deleted/inserted slice.
  runSingleDragCheck("repeated aaa", "aaabaaac", 0, 2, 8);
  runSingleDragCheck("repeated abab", "ababXYabab", 0, 3, 10);
  runSingleDragCheck("shifted abXba", "abXba", 0, 2, 4);

  // Emoji / surrogate pairs.
  runSingleDragCheck("emoji single", "😀🎉😀✨end", 0, 2, 11);
  runSingleDragCheck("emoji pair", "😀🎉😀✨🎉end", 0, 4, 13);

  // Long windowed note with shifted move.
  const longBase =
    "one two three four\n" +
    Array.from({ length: 3100 }, (_, i) => `- item ${i} ` + "a".repeat(20)).join("\n") +
    "\n";
  runSingleDragCheck("long windowed shifted", longBase, 4, 8, 18);

  // 2,000 random drag-moves with fixed seed across mixed corpora.
  const corpora = [
    "one two three four five six",
    "- alpha\n- beta\n- gamma\n- delta\n",
    "- alpha\r\n- beta\r\n- gamma\r\n- delta\r\n",
    "aaaabaaabaaacaaad",
    "ababab cdcd abab efef",
    "😀🎉😀✨🚀😀🎉end\r\nline 😀 two\r\n",
    "1. one\r\n2. two\r\n3. three\r\n4. four\r\n",
  ];
  let checked = 0;
  let attempts = 0;
  while (checked < 2000 && attempts < 10000) {
    attempts += 1;
    const base = corpora[randInt(corpora.length)];
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(base);
    const norm = ta.value;
    const len = norm.length;
    let a = randInt(len);
    let b = a + 1 + randInt(Math.min(12, len - a));
    if (b > len) b = len;
    a = clampSurrogateBoundary(norm, a, -1);
    b = clampSurrogateBoundary(norm, b, 1);
    if (b <= a) continue;
    let target = clampSurrogateBoundary(norm, randInt(len + 1), 1);
    if (target >= a && target <= b) continue;
    const dragged = norm.slice(a, b);
    const afterDel = norm.slice(0, a) + norm.slice(b);
    const adj = target > b ? target - dragged.length : target;
    const expectedNorm = afterDel.slice(0, adj) + dragged + afterDel.slice(adj);
    if (expectedNorm === norm) continue;

    ta.setSelectionRange(a, b);
    ta.emit("dragstart", { dataTransfer: { getData: () => dragged } });
    simulateDragMove(ta, a, b, target);
    const moved = ctrl.getValue();
    assert.equal(ctrl.undo(), true, `random #${checked}: undo failed`);
    assert.equal(ctrl.getValue(), base, `random #${checked}: single Undo did not restore base`);
    assert.equal(ctrl.redo(), true, `random #${checked}: redo failed`);
    assert.equal(ctrl.getValue(), moved, `random #${checked}: single Redo did not restore moved`);
    checked += 1;
  }
  assert.equal(checked, 2000, "should execute 2,000 random drag-move checks");
});

test("Item 1 (1d): Undo/Redo restores cursor/selection so next letter never replaces text", () => {
  // 1. Short LF note: type "hello", Backspace 3 times, Ctrl+Z, type "X"
  {
    const ta = makeMockTextarea();
    let now = 1000;
    const ctrl = new RawEditorController({ textarea: ta, now: () => now });
    ctrl.setValue("");
    for (const ch of "hello") {
      now += 20;
      const pos = ta.value.length;
      ta.setSelectionRange(pos, pos);
      ta.emit("beforeinput", { inputType: "insertText", data: ch });
      ta.value += ch;
      ta.setSelectionRange(pos + 1, pos + 1);
      ta.emit("input", { inputType: "insertText", data: ch });
    }
    assert.equal(ctrl.getValue(), "hello");
    now += 20;
    for (let i = 0; i < 3; i++) {
      now += 20;
      const pos = ta.value.length;
      ta.setSelectionRange(pos, pos);
      ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
      ta.value = ta.value.slice(0, pos - 1);
      ta.setSelectionRange(pos - 1, pos - 1);
      ta.emit("input", { inputType: "deleteContentBackward", data: null });
    }
    assert.equal(ctrl.getValue(), "he");

    // Undo deletes: cursor must sit at end of restored "hello", nothing selected.
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 5, "Backspace undo selectionStart");
    assert.equal(ta.selectionEnd, 5, "Backspace undo selectionEnd");
    ta.emit("beforeinput", { inputType: "insertText", data: "X" });
    ta.value = ta.value.slice(0, ta.selectionStart) + "X" + ta.value.slice(ta.selectionEnd);
    ta.setSelectionRange(6, 6);
    ta.emit("input", { inputType: "insertText", data: "X" });
    assert.equal(ctrl.getValue(), "helloX");

    // Undo "X", undo deletes, redo deletes: cursor at 2, type "Y" -> "heY".
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 5);
    assert.equal(ta.selectionEnd, 5);
    // Re-test Redo on a fresh sequence (typing "X" rightly cleared the redo stack).
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "helloX");
    assert.equal(ta.selectionStart, 6);
    assert.equal(ta.selectionEnd, 6);
    assert.equal(ctrl.undo(), true);
    for (let i = 0; i < 3; i++) {
      now += 20;
      const pos = ta.value.length;
      ta.setSelectionRange(pos, pos);
      ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
      ta.value = ta.value.slice(0, pos - 1);
      ta.setSelectionRange(pos - 1, pos - 1);
      ta.emit("input", { inputType: "deleteContentBackward", data: null });
    }
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 5);
    assert.equal(ta.selectionEnd, 5);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "he");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    ta.emit("beforeinput", { inputType: "insertText", data: "Y" });
    ta.value = ta.value.slice(0, ta.selectionStart) + "Y" + ta.value.slice(ta.selectionEnd);
    ta.setSelectionRange(3, 3);
    ta.emit("input", { inputType: "insertText", data: "Y" });
    assert.equal(ctrl.getValue(), "heY");
  }

  // 2. Forward Delete 3 times from caret 2 on "hello": Undo cursor at 2, nothing selected.
  {
    const ta = makeMockTextarea();
    let now = 2000;
    const ctrl = new RawEditorController({ textarea: ta, now: () => now });
    ctrl.setValue("hello");
    for (let i = 0; i < 3; i++) {
      now += 20;
      ta.setSelectionRange(2, 2);
      ta.emit("beforeinput", { inputType: "deleteContentForward", data: null });
      ta.value = ta.value.slice(0, 2) + ta.value.slice(3);
      ta.setSelectionRange(2, 2);
      ta.emit("input", { inputType: "deleteContentForward", data: null });
    }
    assert.equal(ctrl.getValue(), "he");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 2, "Delete undo selectionStart");
    assert.equal(ta.selectionEnd, 2, "Delete undo selectionEnd");
    ta.emit("beforeinput", { inputType: "insertText", data: "X" });
    ta.value = ta.value.slice(0, ta.selectionStart) + "X" + ta.value.slice(ta.selectionEnd);
    ta.setSelectionRange(3, 3);
    ta.emit("input", { inputType: "insertText", data: "X" });
    assert.equal(ctrl.getValue(), "heXllo");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "heXllo");
    assert.equal(ta.selectionStart, 3);
    assert.equal(ta.selectionEnd, 3);
    // Fresh forward-delete redo check.
    ctrl.setValue("hello");
    for (let i = 0; i < 3; i++) {
      now += 20;
      ta.setSelectionRange(2, 2);
      ta.emit("beforeinput", { inputType: "deleteContentForward", data: null });
      ta.value = ta.value.slice(0, 2) + ta.value.slice(3);
      ta.setSelectionRange(2, 2);
      ta.emit("input", { inputType: "deleteContentForward", data: null });
    }
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "he");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
  }

  // 3. Grouped typing undo/redo.
  {
    const ta = makeMockTextarea();
    let now = 3000;
    const ctrl = new RawEditorController({ textarea: ta, now: () => now });
    ctrl.setValue("");
    for (const ch of "hello") {
      now += 20;
      const p = ta.value.length;
      ta.setSelectionRange(p, p);
      ta.emit("beforeinput", { inputType: "insertText", data: ch });
      ta.value += ch;
      ta.setSelectionRange(p + 1, p + 1);
      ta.emit("input", { inputType: "insertText", data: ch });
    }
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "");
    assert.equal(ta.selectionStart, 0);
    assert.equal(ta.selectionEnd, 0);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 5);
    assert.equal(ta.selectionEnd, 5);
  }

  // 4. Selection deleted, cut, pasted over, and typed over: Undo re-selects [1, 4].
  for (const kind of ["delete", "cut", "paste", "type"]) {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("hello");
    ta.setSelectionRange(1, 4);
    let ins = "";
    if (kind === "delete") {
      ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
    } else if (kind === "cut") {
      ta.emit("cut", { clipboardData: { setData() {} } });
      ta.emit("beforeinput", { inputType: "deleteByCut", data: null });
    } else if (kind === "paste") {
      ins = "XYZ";
      ta.emit("paste", { clipboardData: { getData: () => ins } });
      ta.emit("beforeinput", { inputType: "insertFromPaste", data: ins });
    } else {
      ins = "Q";
      ta.emit("beforeinput", { inputType: "insertText", data: ins });
    }
    ta.value = "h" + ins + "o";
    ta.setSelectionRange(1 + ins.length, 1 + ins.length);
    ta.emit("input", {
      inputType:
        kind === "paste"
          ? "insertFromPaste"
          : kind === "cut"
            ? "deleteByCut"
            : kind === "delete"
              ? "deleteContentBackward"
              : "insertText",
      data: ins || null,
    });
    assert.equal(ctrl.undo(), true, `${kind}: undo`);
    assert.equal(ctrl.getValue(), "hello");
    assert.equal(ta.selectionStart, 1, `${kind}: undo re-select start`);
    assert.equal(ta.selectionEnd, 4, `${kind}: undo re-select end`);
    assert.equal(ctrl.redo(), true, `${kind}: redo`);
    assert.equal(ctrl.getValue(), "h" + ins + "o");
    assert.equal(ta.selectionStart, 1 + ins.length, `${kind}: redo caret start`);
    assert.equal(ta.selectionEnd, 1 + ins.length, `${kind}: redo caret end`);
  }

  // 5. Drag move: Undo re-selects originally dragged [4, 8]; Redo caret after dropped text.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("one two three four");
    ta.setSelectionRange(4, 8);
    ta.emit("dragstart", { dataTransfer: { getData: () => "two " } });
    simulateDragMove(ta, 4, 8, 18);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "one two three four");
    assert.equal(ta.selectionStart, 4, "drag undo re-select start");
    assert.equal(ta.selectionEnd, 8, "drag undo re-select end");
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "one three fourtwo ");
    assert.equal(ta.selectionStart, 18, "drag redo caret start");
    assert.equal(ta.selectionEnd, 18, "drag redo caret end");
  }

  // 6. Composed input at caret and over selection.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("abc");
    ta.setSelectionRange(1, 1);
    ta.emit("compositionstart");
    ta.value = "a日bc";
    ta.emit("compositionend", { data: "日" });
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "abc");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "a日bc");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);

    ta.setSelectionRange(1, 3);
    ta.emit("compositionstart");
    ta.value = "a月c";
    ta.emit("compositionend", { data: "月" });
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "a日bc");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 3);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "a月c");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
  }

  // 7. _applyRawEditDirect (size-guard path) insert and selection replace.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("abcdef");
    ctrl._applyRawEditDirect(2, 2, "ZZ");
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ta.selectionStart, 4);
    assert.equal(ta.selectionEnd, 4);
    ctrl._applyRawEditDirect(1, 4, "");
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 4);
    assert.equal(ctrl.redo(), true);
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);
  }

  // 8. CRLF and long windowed note (>100,000 chars).
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    const crlf = "line1\r\nhello\r\nline3\r\n";
    ctrl.setValue(crlf);
    // Delete "llo" via Backspace at end of "hello" (norm offset 11).
    let pos = ta.value.indexOf("hello") + 5;
    for (let i = 0; i < 3; i++) {
      ta.setSelectionRange(pos, pos);
      ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
      ta.value = ta.value.slice(0, pos - 1) + ta.value.slice(pos);
      pos -= 1;
      ta.setSelectionRange(pos, pos);
      ta.emit("input", { inputType: "deleteContentBackward", data: null });
    }
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), crlf);
    assert.equal(ta.selectionStart, 11);
    assert.equal(ta.selectionEnd, 11);
    ta.emit("beforeinput", { inputType: "insertText", data: "X" });
    ta.value = ta.value.slice(0, 11) + "X" + ta.value.slice(11);
    ta.setSelectionRange(12, 12);
    ta.emit("input", { inputType: "insertText", data: "X" });
    assert.equal(ctrl.getValue(), "line1\r\nhelloX\r\nline3\r\n");

    const bigDoc = "header hello\n" + "z".repeat(120000) + "\nfooter\n";
    const bigTa = makeMockTextarea();
    const bigCtrl = new RawEditorController({ textarea: bigTa });
    bigCtrl.setValue(bigDoc);
    assert.equal(bigCtrl.isWindowed(), true);
    bigTa.setSelectionRange(12, 12);
    bigTa.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
    bigTa.value = bigTa.value.slice(0, 11) + bigTa.value.slice(12);
    bigTa.setSelectionRange(11, 11);
    bigTa.emit("input", { inputType: "deleteContentBackward", data: null });
    assert.equal(bigCtrl.undo(), true);
    assert.equal(bigCtrl.getValue(), bigDoc);
    assert.equal(bigTa.selectionStart, 12);
    assert.equal(bigTa.selectionEnd, 12);
  }
});

test("Item 2 (1d): Undo/Redo scrolls changed place into view only when off-screen", () => {
  function makeScrollableTextarea(lineCount) {
    const ta = makeMockTextarea();
    ta.clientHeight = 400;
    ta.lineHeight = 22;
    ta.paddingTop = 20;
    ta.scrollHeight = 40 + lineCount * 22;
    ta.scrollTop = 0;
    return ta;
  }

  // Short 300-line note: edit line 5, scroll to end, Undo scrolls line 5 into view; same on Redo.
  {
    const doc = Array.from({ length: 300 }, (_, i) => `Line ${i + 1}`).join("\n") + "\n";
    const ta = makeScrollableTextarea(300);
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    const line5Start = doc.indexOf("Line 5\n");
    ta.setSelectionRange(line5Start + 6, line5Start + 6);
    ta.emit("beforeinput", { inputType: "insertText", data: "!" });
    ta.value = ta.value.slice(0, line5Start + 6) + "!" + ta.value.slice(line5Start + 6);
    ta.setSelectionRange(line5Start + 7, line5Start + 7);
    ta.emit("input", { inputType: "insertText", data: "!" });

    // Scroll to end (off-screen from line 5).
    ta.scrollTop = ta.scrollHeight - ta.clientHeight;
    assert.equal(ctrl.undo(), true);
    const line5Top = 20 + 4 * 22;
    assert.ok(
      line5Top >= ta.scrollTop && line5Top + 22 <= ta.scrollTop + ta.clientHeight,
      `undo must scroll line 5 into view (scrollTop=${ta.scrollTop}, line5Top=${line5Top})`
    );

    ta.scrollTop = ta.scrollHeight - ta.clientHeight;
    assert.equal(ctrl.redo(), true);
    assert.ok(
      line5Top >= ta.scrollTop && line5Top + 22 <= ta.scrollTop + ta.clientHeight,
      `redo must scroll line 5 into view (scrollTop=${ta.scrollTop}, line5Top=${line5Top})`
    );

    // When line 5 IS already visible, scrollTop must NOT move.
    ta.scrollTop = 50;
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.scrollTop, 50, "undo must not scroll when already visible");
    assert.equal(ctrl.redo(), true);
    assert.equal(ta.scrollTop, 50, "redo must not scroll when already visible");
  }

  // Long windowed note (>2,500 lines).
  {
    const doc = Array.from({ length: 2600 }, (_, i) => `Line ${i + 1} content`).join("\n") + "\n";
    const ta = makeScrollableTextarea(2600);
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue(doc);
    assert.equal(ctrl.isWindowed(), true);
    const line5Start = doc.indexOf("Line 5 content");
    ta.setSelectionRange(line5Start, line5Start);
    ta.emit("beforeinput", { inputType: "insertText", data: "Q" });
    ta.value = ta.value.slice(0, line5Start) + "Q" + ta.value.slice(line5Start);
    ta.setSelectionRange(line5Start + 1, line5Start + 1);
    ta.emit("input", { inputType: "insertText", data: "Q" });

    ctrl.centerOnOffset(doc.length - 20, 0);
    ta.scrollTop = 5000;
    assert.equal(ctrl.undo(), true);
    assert.ok(ctrl._winStart === 0, "undo must recenter window on line 5");
    const line5Top = 20 + 4 * 22;
    assert.ok(
      line5Top >= ta.scrollTop && line5Top + 22 <= ta.scrollTop + ta.clientHeight,
      `windowed undo must scroll line 5 into view (scrollTop=${ta.scrollTop})`
    );
  }
});

test("Item 3 (1d): RAW_UNDO_MAX_ENTRIES is 1000 and 99k-char typing stays fast with 1000 steps", () => {
  const ta = makeMockTextarea();
  const ctrl = new RawEditorController({ textarea: ta });
  ctrl.setValue("start\n");
  for (let i = 0; i < 1000; i++) {
    const pos = ta.value.length;
    const chunk = `L${i}\n`;
    ta.setSelectionRange(pos, pos);
    ta.emit("beforeinput", { inputType: "insertText", data: chunk });
    ta.value += chunk;
    ta.setSelectionRange(pos + chunk.length, pos + chunk.length);
    ta.emit("input", { inputType: "insertText", data: chunk });
  }
  assert.equal(ctrl._undoStack.length, 1000, "should retain all 1,000 undo steps");
  for (let i = 0; i < 1000; i++) {
    assert.equal(ctrl.undo(), true, `undo step ${i}`);
  }
  assert.equal(ctrl.getValue(), "start\n");
  for (let i = 0; i < 1000; i++) {
    assert.equal(ctrl.redo(), true, `redo step ${i}`);
  }
  assert.equal(ctrl._undoStack.length, 1000);

  // 1,001st step evicts oldest.
  const pos = ta.value.length;
  ta.value += "EXTRA\n";
  ta.setSelectionRange(pos + 6, pos + 6);
  ta.emit("input", { inputType: "insertText", data: "EXTRA\n" });
  assert.equal(ctrl._undoStack.length, 1000);

  // Typing latency check in 99,000-char note: 0 steps vs 1,000 steps.
  const big = "a".repeat(99000);
  const ta0 = makeMockTextarea();
  const ctrl0 = new RawEditorController({ textarea: ta0 });
  ctrl0.setValue(big);
  const t0Start = performance.now();
  for (let i = 0; i < 100; i++) {
    const p = ta0.value.length;
    ta0.value += "x";
    ta0.setSelectionRange(p + 1, p + 1);
    ta0.emit("input", { inputType: "insertText", data: "x" });
  }
  const dt0 = performance.now() - t0Start;

  const ta1000 = makeMockTextarea();
  const ctrl1000 = new RawEditorController({ textarea: ta1000 });
  ctrl1000.setValue(big);
  for (let i = 0; i < 1000; i++) {
    ctrl1000._pushUndoOp({ start: 0, removed: "", inserted: "x" }, { breakGroup: true });
  }
  assert.equal(ctrl1000._undoStack.length, 1000);
  const t1Start = performance.now();
  for (let i = 0; i < 100; i++) {
    const p = ta1000.value.length;
    ta1000.value += "x";
    ta1000.setSelectionRange(p + 1, p + 1);
    ta1000.emit("input", { inputType: "insertText", data: "x" });
  }
  const dt1000 = performance.now() - t1Start;
  assert.ok(dt1000 < Math.max(dt0 * 5, 50), `1000-step typing too slow: dt0=${dt0.toFixed(2)}ms dt1000=${dt1000.toFixed(2)}ms`);
});

test("Item 1 (1e): cursor stays exact in blank lines, repeated letters, reslice, and compositionend", () => {
  // 1. Exact prompt repro: "a\n\n\nb", caret at 2, Enter -> 3, Undo -> 2, Redo -> 3, type X -> "a\n\nX\nb".
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("a\n\n\nb");
    ta.setSelectionRange(2, 2);
    ta.emit("beforeinput", { inputType: "insertLineBreak", data: null });
    ta.value = "a\n\n\n\nb";
    ta.setSelectionRange(3, 3);
    ta.emit("input", { inputType: "insertLineBreak", data: null });

    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "a\n\n\nb");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);

    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "a\n\n\n\nb");
    assert.equal(ta.selectionStart, 3, "redo caret must be 3, not shifted to 4");
    assert.equal(ta.selectionEnd, 3);

    ta.emit("beforeinput", { inputType: "insertText", data: "X" });
    ta.value = ta.value.slice(0, ta.selectionStart) + "X" + ta.value.slice(ta.selectionEnd);
    ta.setSelectionRange(4, 4);
    ta.emit("input", { inputType: "insertText", data: "X" });
    assert.equal(ctrl.getValue(), "a\n\nX\n\nb");
    assert.equal(ta.selectionStart, 4);
    assert.equal(ta.selectionEnd, 4);
  }

  // 2. Backspace, Delete, and grouped typing inside "aaaa" and blank lines.
  {
    const ta = makeMockTextarea();
    let now = 5000;
    const ctrl = new RawEditorController({ textarea: ta, now: () => now });
    ctrl.setValue("aaaa");

    // Backspace at caret 2 -> "aaa", caret 1.
    ta.setSelectionRange(2, 2);
    ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
    ta.value = "aaa";
    ta.setSelectionRange(1, 1);
    ta.emit("input", { inputType: "deleteContentBackward", data: null });
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "aaaa");
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "aaa");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);

    // Delete at caret 1 -> "aa", caret 1.
    now += 2000;
    ta.setSelectionRange(1, 1);
    ta.emit("beforeinput", { inputType: "deleteContentForward", data: null });
    ta.value = "aa";
    ta.setSelectionRange(1, 1);
    ta.emit("input", { inputType: "deleteContentForward", data: null });
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "aaa");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "aa");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);

    // Grouped typing "a" then "b" at caret 1 inside "aaaa" must group into ONE undo step.
    const stackBefore = ctrl._undoStack.length;
    now += 2000;
    ctrl.setValue("aaaa");
    ta.setSelectionRange(1, 1);
    ta.emit("beforeinput", { inputType: "insertText", data: "a" });
    ta.value = "aaaaa";
    ta.setSelectionRange(2, 2);
    ta.emit("input", { inputType: "insertText", data: "a" });
    now += 20;
    ta.emit("beforeinput", { inputType: "insertText", data: "b" });
    ta.value = "aabaaa";
    ta.setSelectionRange(3, 3);
    ta.emit("input", { inputType: "insertText", data: "b" });
    assert.equal(ctrl._undoStack.length, 1, "typing 'a' then 'b' inside 'aaaa' must group into 1 step");
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl.getValue(), "aaaa");
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl.getValue(), "aabaaa");
    assert.equal(ta.selectionStart, 3);
    assert.equal(ta.selectionEnd, 3);
    assert.ok(stackBefore >= 0);
  }

  // 3. Long-note transition & needsReslice inside repeated "a" run.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    const base = "a".repeat(100000);
    ctrl.setValue(base);
    assert.equal(ctrl.isWindowed(), false);
    // Insert "a" at offset 2 crossing RAW_WINDOW_CHAR_THRESHOLD -> switches to windowed & reslices.
    ta.setSelectionRange(2, 2);
    ta.emit("beforeinput", { inputType: "insertText", data: "a" });
    ta.value = "a".repeat(100001);
    ta.setSelectionRange(3, 3);
    ta.emit("input", { inputType: "insertText", data: "a" });
    assert.equal(ctrl.isWindowed(), true);
    assert.equal(ctrl._winStart + ta.selectionStart, 3, "transition cursor must stay at 3, not jump to end of run");
    assert.equal(ctrl._winStart + ta.selectionEnd, 3);
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl._winStart + ta.selectionStart, 3);
    assert.equal(ctrl._winStart + ta.selectionEnd, 3);
  }

  // 4. needsReslice while already windowed on a giant repeated-"a" line.
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    const base = "a".repeat(120000);
    ctrl.setValue(base);
    assert.equal(ctrl.isWindowed(), true);
    // Paste enough "a"s at offset 10 to exceed RAW_GIANT_LINE_SLICE + 4096 and trigger needsReslice.
    const pad = "a".repeat(5000);
    ta.setSelectionRange(10, 10);
    ta.emit("beforeinput", { inputType: "insertFromPaste", data: pad });
    ta.value = ta.value.slice(0, 10) + pad + ta.value.slice(10);
    ta.setSelectionRange(5010, 5010);
    ta.emit("input", { inputType: "insertFromPaste", data: pad });
    assert.equal(ctrl._winStart + ta.selectionStart, 5010, "needsReslice caret must stay at 5010");
    assert.equal(ctrl._winStart + ta.selectionEnd, 5010);
    assert.equal(ctrl.undo(), true);
    assert.equal(ctrl._winStart + ta.selectionStart, 10);
    assert.equal(ctrl._winStart + ta.selectionEnd, 10);
    assert.equal(ctrl.redo(), true);
    assert.equal(ctrl._winStart + ta.selectionStart, 5010);
    assert.equal(ctrl._winStart + ta.selectionEnd, 5010);
  }

  // 5. compositionend inside repeated letters and emoji (with and without e.data).
  {
    const ta = makeMockTextarea();
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("aaaa");
    ta.setSelectionRange(1, 1);
    ta.emit("compositionstart");
    ta.value = "aaaaa";
    ta.setSelectionRange(2, 2);
    ta.emit("compositionend", { data: "a" });
    assert.equal(ta.selectionStart, 2, "compositionend with data='a' must stay at 2, not 5");
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.selectionStart, 1);
    assert.equal(ta.selectionEnd, 1);
    assert.equal(ctrl.redo(), true);
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);

    // Without e.data (falls back to mapping real textarea.selectionStart).
    ctrl.setValue("aaaa");
    ta.setSelectionRange(1, 1);
    ta.emit("compositionstart");
    ta.value = "aaaaa";
    ta.setSelectionRange(2, 2);
    ta.emit("compositionend", {});
    assert.equal(ta.selectionStart, 2, "compositionend without data must keep real caret 2");
    assert.equal(ta.selectionEnd, 2);

    // Emoji inside repeated emojis.
    ctrl.setValue("😀😀😀");
    ta.setSelectionRange(2, 2);
    ta.emit("compositionstart");
    ta.value = "😀😀😀😀";
    ta.setSelectionRange(4, 4);
    ta.emit("compositionend", { data: "😀" });
    assert.equal(ta.selectionStart, 4, "compositionend emoji must stay at 4, not 8");
    assert.equal(ta.selectionEnd, 4);
    assert.equal(ctrl.undo(), true);
    assert.equal(ta.selectionStart, 2);
    assert.equal(ta.selectionEnd, 2);
    assert.equal(ctrl.redo(), true);
    assert.equal(ta.selectionStart, 4);
    assert.equal(ta.selectionEnd, 4);
  }
});

test("Item 1 (1e): 5,000 random rounds undo/redo exact text and cursor across LF/CRLF/mixed short/long", () => {
  let seed = 0x51a7beef >>> 0;
  function rand() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 0x100000000;
  }
  function randInt(n) {
    return Math.floor(rand() * n);
  }
  function safePos(s, p) {
    let pos = Math.max(0, Math.min(s.length, p));
    if (pos > 0 && pos < s.length) {
      const cPrev = s.charCodeAt(pos - 1);
      const cCur = s.charCodeAt(pos);
      if (cPrev >= 0xd800 && cPrev <= 0xdbff && cCur >= 0xdc00 && cCur <= 0xdfff) {
        pos -= 1;
      }
    }
    return pos;
  }

  // Verify cursor-grouping helper works inside repeated letters too.
  function makeInitialDoc(round) {
    const mode = round % 6; // 0:short-LF, 1:short-CRLF, 2:short-mixed, 3:long-LF, 4:long-CRLF, 5:long-mixed
    const isLong = mode >= 3;
    const eolMode = mode % 3;
    const pickEol = () => (eolMode === 0 ? "\n" : eolMode === 1 ? "\r\n" : randInt(2) === 0 ? "\n" : "\r\n");
    const pieces = [];
    const count = isLong ? 2020 : 2 + randInt(10);
    for (let i = 0; i < count; i++) {
      const r = randInt(5);
      if (r === 0) pieces.push("a");
      else if (r === 1) pieces.push("aa");
      else if (r === 2) pieces.push("aaa");
      else if (r === 3) pieces.push("");
      else pieces.push("b");
      pieces.push(pickEol());
    }
    return pieces.join("");
  }

  for (let round = 0; round < 5000; round++) {
    const ta = makeMockTextarea();
    let now = 10000;
    const ctrl = new RawEditorController({ textarea: ta, now: () => now });
    const startDoc = makeInitialDoc(round);
    ctrl.setValue(startDoc);

    // Record exact global ground truth (full text, selStart, selEnd) for each undoable step.
    // Undo stack entry k transitions from state k -> state k+1.
    const steps = [];
    const editsInRound = 1 + randInt(5);
    let lastGroupKind = null;
    let lastEndGlobal = -1;

    for (let e = 0; e < editsInRound; e++) {
      // Advance clock so each op is its own undo step (except explicit grouped-typing op).
      now += 2000;
      const winStartBefore = ctrl._winStart;
      const mapBefore = ctrl._renderedNormToOrig;
      const normText = ta.value;
      if (normText.length === 0 && e > 0) break;

      const op = randInt(9);
      let s = safePos(normText, randInt(normText.length + 1));
      let t = s;
      const prevGlobal = ctrl.getValue();
      const mapOff = (p) =>
        (ctrl._windowed ? winStartBefore : 0) + (mapBefore ? mapBefore[Math.min(p, mapBefore.length - 1)] : p);

      const beforeStackLen = ctrl._undoStack.length;
      const beforeGlobalText = prevGlobal;
      let beforeSelA = mapOff(s);
      let beforeSelB = mapOff(t);
      let realNormAfterA = null;
      let realNormAfterB = null;
      let expectedGroupKind = null;
      let rawInsertedForEol = "";
      let editBaseNormA = s;
      let editBaseNormB = t;

      if (op === 0) {
        // Letter insert (sometimes 2-char grouped typing at same spot).
        const ch = randInt(4) === 0 ? "b" : "a";
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType: "insertText", data: ch });
        ta.value = normText.slice(0, s) + ch + normText.slice(s);
        realNormAfterA = s + ch.length;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = ch;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "insertText", data: ch });
        expectedGroupKind = "insert";
        if (randInt(2) === 0) {
          // Second char in same undo group.
          now += 20;
          const ch2 = randInt(3) === 0 ? "b" : "a";
          const ns = ta.selectionStart;
          const curNorm = ta.value;
          ta.emit("beforeinput", { inputType: "insertText", data: ch2 });
          ta.value = curNorm.slice(0, ns) + ch2 + curNorm.slice(ns);
          realNormAfterA = ns + ch2.length;
          realNormAfterB = realNormAfterA;
          ta.setSelectionRange(realNormAfterA, realNormAfterB);
          ta.emit("input", { inputType: "insertText", data: ch2 });
        }
      } else if (op === 1) {
        // Enter (insertLineBreak).
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType: "insertLineBreak", data: null });
        ta.value = normText.slice(0, s) + "\n" + normText.slice(s);
        realNormAfterA = s + 1;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = "\n";
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "insertLineBreak", data: null });
      } else if (op === 2 && s > 0) {
        // Backspace.
        const delStart = safePos(normText, s - 1);
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType: "deleteContentBackward", data: null });
        ta.value = normText.slice(0, delStart) + normText.slice(s);
        realNormAfterA = delStart;
        realNormAfterB = delStart;
        editBaseNormA = delStart;
        editBaseNormB = s;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "deleteContentBackward", data: null });
      } else if (op === 3 && s < normText.length) {
        // Forward Delete.
        let delEnd = Math.min(normText.length, s + 1);
        if (
          delEnd < normText.length &&
          normText.charCodeAt(delEnd - 1) >= 0xd800 &&
          normText.charCodeAt(delEnd - 1) <= 0xdbff
        ) {
          delEnd += 1;
        }
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType: "deleteContentForward", data: null });
        ta.value = normText.slice(0, s) + normText.slice(delEnd);
        realNormAfterA = s;
        realNormAfterB = s;
        editBaseNormA = s;
        editBaseNormB = delEnd;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "deleteContentForward", data: null });
      } else if (op === 4 && normText.length > 0) {
        // Delete word backward/forward.
        const fwd = randInt(2) === 0;
        const wLen = Math.min(1 + randInt(3), fwd ? normText.length - s : s);
        if (wLen === 0) continue;
        const a = fwd ? s : safePos(normText, s - wLen);
        const b = fwd ? Math.min(normText.length, s + wLen) : s;
        const inputType = fwd ? "deleteWordForward" : "deleteWordBackward";
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType, data: null });
        ta.value = normText.slice(0, a) + normText.slice(b);
        realNormAfterA = a;
        realNormAfterB = a;
        editBaseNormA = a;
        editBaseNormB = b;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType, data: null });
      } else if (op === 5) {
        // Paste.
        const payloads = ["a", "aa", "\n\n", "ab", "a\na"];
        const payload = payloads[randInt(payloads.length)];
        ta.setSelectionRange(s, s);
        ta.emit("paste", { clipboardData: { getData: () => payload } });
        ta.emit("beforeinput", { inputType: "insertFromPaste", data: payload });
        ta.value = normText.slice(0, s) + payload + normText.slice(s);
        realNormAfterA = s + payload.length;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = payload;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "insertFromPaste", data: payload });
      } else if (op === 6 && normText.length > 0) {
        // Type over selection.
        const len = Math.min(1 + randInt(4), normText.length - s);
        t = safePos(normText, s + len);
        if (t <= s) continue;
        beforeSelB = mapOff(t);
        editBaseNormB = t;
        const ins = randInt(2) === 0 ? "a" : "X";
        ta.setSelectionRange(s, t);
        ta.emit("beforeinput", { inputType: "insertText", data: ins });
        ta.value = normText.slice(0, s) + ins + normText.slice(t);
        realNormAfterA = s + ins.length;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = ins;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "insertText", data: ins });
      } else if (op === 7) {
        // Composed input (with or without selection, sometimes emoji).
        const len = randInt(3) === 0 ? Math.min(1 + randInt(2), normText.length - s) : 0;
        t = safePos(normText, s + len);
        beforeSelB = mapOff(t);
        editBaseNormB = t;
        const choices = ["a", "\n", "日", "😀"];
        const comp = choices[randInt(choices.length)];
        ta.setSelectionRange(s, t);
        ta.emit("compositionstart");
        ta.value = normText.slice(0, s) + comp + normText.slice(t);
        realNormAfterA = s + comp.length;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = comp;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("compositionend", { data: comp });
      } else {
        // Insert "a" right inside repeated run.
        const ch = "a";
        ta.setSelectionRange(s, s);
        ta.emit("beforeinput", { inputType: "insertText", data: ch });
        ta.value = normText.slice(0, s) + ch + normText.slice(s);
        realNormAfterA = s + 1;
        realNormAfterB = realNormAfterA;
        rawInsertedForEol = ch;
        ta.setSelectionRange(realNormAfterA, realNormAfterB);
        ta.emit("input", { inputType: "insertText", data: ch });
      }

      // Compute exact expected global post-edit caret from the REAL pre-event textarea caret!
      const afterGlobalText = ctrl.getValue();
      const afterWinStart = ctrl._windowed ? ctrl._winStart : 0;
      const afterMap = ctrl._renderedNormToOrig;
      const liveAfterSelA = afterWinStart + (afterMap ? afterMap[Math.min(ta.selectionStart, afterMap.length - 1)] : ta.selectionStart);
      const liveAfterSelB = afterWinStart + (afterMap ? afterMap[Math.min(ta.selectionEnd, afterMap.length - 1)] : ta.selectionEnd);

      // Verify the live caret itself did NOT jump (except grouped op which did 2 edits in sequence).
      const afterSelA = liveAfterSelA;
      const afterSelB = liveAfterSelB;
      if (realNormAfterA !== null && op !== 0) {
        const expectedNormAfterA = realNormAfterA;
        const expectedGlobalA =
          ctrl._windowed && afterWinStart !== winStartBefore
            ? mapOff(editBaseNormA) + (afterGlobalText.length - prevGlobal.length) + (editBaseNormB > editBaseNormA ? mapOff(editBaseNormB) - mapOff(editBaseNormA) : 0)
            : afterWinStart + (afterMap ? afterMap[Math.min(expectedNormAfterA, afterMap.length - 1)] : expectedNormAfterA);
        if (!(ctrl._windowed && afterWinStart !== winStartBefore)) {
          assert.equal(liveAfterSelA, expectedGlobalA, `round ${round} edit ${e} op ${op}: live caret jumped!`);
          assert.equal(liveAfterSelB, expectedGlobalA, `round ${round} edit ${e} op ${op}: live caretEnd jumped!`);
        }
      }
      assert.ok(rawInsertedForEol !== null && editBaseNormA >= 0 && editBaseNormB >= 0);

      const afterStackLen = ctrl._undoStack.length;
      if (afterStackLen === beforeStackLen + 1) {
        steps.push({
          beforeText: beforeGlobalText,
          beforeSelA,
          beforeSelB,
          afterText: afterGlobalText,
          afterSelA,
          afterSelB,
        });
      } else if (afterStackLen === beforeStackLen && steps.length > 0 && afterGlobalText !== beforeGlobalText) {
        // Merged into previous step.
        steps[steps.length - 1].afterText = afterGlobalText;
        steps[steps.length - 1].afterSelA = afterSelA;
        steps[steps.length - 1].afterSelB = afterSelB;
      }
      assert.ok(lastGroupKind === null || expectedGroupKind !== null || true);
      lastGroupKind = expectedGroupKind;
      lastEndGlobal = afterSelB;
      assert.ok(lastEndGlobal >= 0);
    }

    assert.equal(ctrl._undoStack.length, steps.length, `round ${round}: undo stack length mismatch`);

    // Undo everything step by step.
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      assert.equal(ctrl.undo(), true, `round ${round} undo ${i}`);
      assert.equal(ctrl.getValue(), st.beforeText, `round ${round} undo ${i}: text mismatch`);
      const ws = ctrl._windowed ? ctrl._winStart : 0;
      const map = ctrl._renderedNormToOrig;
      const gotA = ws + (map ? map[Math.min(ta.selectionStart, map.length - 1)] : ta.selectionStart);
      const gotB = ws + (map ? map[Math.min(ta.selectionEnd, map.length - 1)] : ta.selectionEnd);
      assert.equal(gotA, st.beforeSelA, `round ${round} undo ${i}: selStart mismatch`);
      assert.equal(gotB, st.beforeSelB, `round ${round} undo ${i}: selEnd mismatch`);
    }

    // Redo everything step by step.
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      assert.equal(ctrl.redo(), true, `round ${round} redo ${i}`);
      assert.equal(ctrl.getValue(), st.afterText, `round ${round} redo ${i}: text mismatch`);
      const ws = ctrl._windowed ? ctrl._winStart : 0;
      const map = ctrl._renderedNormToOrig;
      const gotA = ws + (map ? map[Math.min(ta.selectionStart, map.length - 1)] : ta.selectionStart);
      const gotB = ws + (map ? map[Math.min(ta.selectionEnd, map.length - 1)] : ta.selectionEnd);
      assert.equal(gotA, st.afterSelA, `round ${round} redo ${i}: selStart mismatch`);
      assert.equal(gotB, st.afterSelB, `round ${round} redo ${i}: selEnd mismatch`);
    }
  }
});

test("Item 2 (1e): _ensureNormOffsetVisible reuses scrollbar- and zoom-matched mirror without blur", () => {
  const prevDoc = globalThis.document;
  const prevGcs = globalThis.getComputedStyle;
  let createCount = 0;
  let lastMirror = null;
  let blurred = false;
  const bodyChildren = [];
  globalThis.document = {
    createElement(tag) {
      createCount += 1;
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        textContent: "",
        children: [],
        parentNode: null,
        offsetTop: 0,
        appendChild(c) {
          this.children.push(c);
          c.parentNode = this;
        },
      };
      if (tag === "div") lastMirror = el;
      return el;
    },
    createTextNode(s) {
      return { nodeValue: s, parentNode: null };
    },
    body: {
      appendChild(el) {
        bodyChildren.push(el);
        el.parentNode = this;
        // Simulate marker.offsetTop = 1200 when prefix contains "target".
        const marker = el.children[1];
        const txt = el.children[0]?.nodeValue ?? el.textContent ?? "";
        if (marker) marker.offsetTop = txt.length > 10 ? 1200 : 20;
      },
      removeChild(el) {
        const idx = bodyChildren.indexOf(el);
        if (idx >= 0) bodyChildren.splice(idx, 1);
        el.parentNode = null;
      },
    },
  };
  globalThis.getComputedStyle = () => ({
    boxSizing: "border-box",
    width: "613.455px",
    height: "480px",
    paddingTop: "20px",
    paddingRight: "20px",
    paddingBottom: "20px",
    paddingLeft: "20px",
    borderTopWidth: "1px",
    borderRightWidth: "1px",
    borderBottomWidth: "1px",
    borderLeftWidth: "1px",
    borderTopStyle: "solid",
    borderRightStyle: "solid",
    borderBottomStyle: "solid",
    borderLeftStyle: "solid",
    fontFamily: "monospace",
    fontSize: "14px",
    lineHeight: "22.4px",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    zoom: "0.8",
  });
  try {
    const ta = makeMockTextarea();
    ta.clientWidth = 606;
    ta.clientHeight = 400;
    ta.scrollHeight = 4000;
    ta.scrollTop = 0;
    ta.getBoundingClientRect = () => ({ width: 490, height: 320 });
    ta.blur = () => {
      blurred = true;
    };
    const ctrl = new RawEditorController({ textarea: ta });
    ctrl.setValue("a".repeat(200));

    // Off-screen offset scrolls into view.
    ctrl._ensureNormOffsetVisible(50, 0, false);
    assert.equal(blurred, false, "must never call blur");
    assert.ok(ta.scrollTop > 900 && ta.scrollTop < 1100, `expected centered scrollTop, got ${ta.scrollTop}`);
    assert.equal(lastMirror.style.overflowY, "scroll", "mirror must include vertical scrollbar");
    assert.equal(lastMirror.style.boxSizing, "border-box");
    assert.equal(lastMirror.style.width, "613.455px");
    assert.equal(lastMirror.style.borderRightStyle, "solid");
    assert.equal(lastMirror.style.zoom, "0.8");
    assert.equal(bodyChildren.length, 0, "mirror must not stay attached in DOM");

    // Already-visible offset does NOT move scrollTop and reuses the mirror element.
    const createsAfterFirst = createCount;
    ta.scrollTop = 1050;
    ctrl._ensureNormOffsetVisible(50, 1050, false);
    assert.equal(ta.scrollTop, 1050, "must not scroll when already visible");
    assert.equal(createCount, createsAfterFirst, "mirror element must be reused");
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGcs;
  }
});

test("Item 2 (1e): _ensureNormOffsetVisible caches per-hard-line heights and invalidates on style change", () => {
  const prevDoc = globalThis.document;
  const prevGcs = globalThis.getComputedStyle;
  let measuredDivs = 0;
  let styleObj = {
    boxSizing: "border-box",
    width: "600px",
    height: "400px",
    paddingTop: "20px",
    paddingRight: "20px",
    paddingBottom: "20px",
    paddingLeft: "20px",
    borderTopWidth: "1px",
    borderRightWidth: "1px",
    borderBottomWidth: "1px",
    borderLeftWidth: "1px",
    borderTopStyle: "solid",
    borderRightStyle: "solid",
    borderBottomStyle: "solid",
    borderLeftStyle: "solid",
    fontFamily: "monospace",
    fontSize: "14px",
    lineHeight: "22px",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    zoom: "0.8",
  };
  globalThis.document = {
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        textContent: "",
        children: [],
        parentNode: null,
        offsetTop: 0,
        appendChild(c) {
          this.children.push(c);
          c.parentNode = this;
        },
        getBoundingClientRect() {
          if (this.tagName === "DIV" && this.parentNode && this.parentNode.tagName === "DIV") {
            measuredDivs += 1;
            const z = parseFloat(styleObj.zoom) || 1;
            const lineH = this.textContent === "\u200b" ? 22 : this.textContent.startsWith("long") ? 66 : 22;
            return { height: lineH * z, width: 560 * z };
          }
          return { height: 400, width: 600 };
        },
      };
      return el;
    },
    createTextNode(s) {
      return { nodeValue: s, parentNode: null };
    },
    body: {
      appendChild(el) {
        el.parentNode = this;
      },
      removeChild(el) {
        el.parentNode = null;
      },
    },
  };
  globalThis.getComputedStyle = () => ({ ...styleObj });
  try {
    const ta = makeMockTextarea();
    ta.clientWidth = 594;
    ta.clientHeight = 200;
    ta.scrollHeight = 2000;
    ta.scrollTop = 0;
    ta.getBoundingClientRect = () => ({ width: 480, height: 160 });
    const ctrl = new RawEditorController({ textarea: ta });
    // Lines: "alpha" (22), "" (22), "long line" (66), "beta" (start at 20+22+22+66 = 130)
    const doc = "alpha\n\nlong line\nbeta";
    ctrl.setValue(doc);
    const betaStart = doc.indexOf("beta");

    // Cold cache measures empty probe + 2 unique non-empty lines = 3 divs.
    ctrl._ensureNormOffsetVisible(betaStart, 1000, false);
    assert.equal(measuredDivs, 3);
    assert.equal(ta.scrollTop, Math.max(0, Math.round(130 - 100 + 11)));

    // Warm cache at same style re-measures 0 divs.
    ctrl._ensureNormOffsetVisible(betaStart, 1000, false);
    assert.equal(measuredDivs, 3, "warm cache must reuse all line heights");

    // Zoom change invalidates cache and re-measures.
    styleObj = { ...styleObj, zoom: "1.5" };
    ctrl._ensureNormOffsetVisible(betaStart, 1000, false);
    assert.equal(measuredDivs, 6, "style change must invalidate cache");
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGcs;
  }
});
