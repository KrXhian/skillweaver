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
