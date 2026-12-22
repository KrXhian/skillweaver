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

export const RAW_WINDOW_CHAR_THRESHOLD = 100000;
export const RAW_WINDOW_LINE_THRESHOLD = 2000;
export const RAW_WINDOW_CHARS = 32768;
export const RAW_GIANT_LINE_SLICE = 4096;
const RAW_WINDOW_OVERLAP = 512;
const RAW_UNDO_MAX_ENTRIES = 100;
export const RAW_UNDO_MAX_BYTES = 8 * 1024 * 1024;

export function estimateRawDiffBytes(diff) {
  if (!diff) return 0;
  return 96 + (String(diff.removed ?? "").length + String(diff.inserted ?? "").length) * 2;
}

export function clampSurrogateBoundary(text, pos, dir = 1) {
  const s = String(text ?? "");
  let p = Math.max(0, Math.min(s.length, pos | 0));
  if (p > 0 && p < s.length) {
    const cPrev = s.charCodeAt(p - 1);
    const cCur = s.charCodeAt(p);
    if (cPrev >= 0xd800 && cPrev <= 0xdbff && cCur >= 0xdc00 && cCur <= 0xdfff) {
      p = dir < 0 ? p - 1 : p + 1;
    }
  }
  return Math.max(0, Math.min(s.length, p));
}

function diffStrings(before, after) {
  if (before === after) return null;
  let start = 0;
  const minLen = Math.min(before.length, after.length);
  if (minLen <= 4096 || before.slice(0, 4096) !== after.slice(0, 4096)) {
    const cap = Math.min(minLen, 4096);
    while (start < cap && before.charCodeAt(start) === after.charCodeAt(start)) start += 1;
  } else {
    let lo = 4096;
    let hi = minLen;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (before.slice(lo, mid) === after.slice(lo, mid)) lo = mid;
      else hi = mid - 1;
    }
    start = lo;
  }
  let aEnd = before.length;
  let bEnd = after.length;
  const maxSuf = Math.min(aEnd - start, bEnd - start);
  if (maxSuf > 0) {
    if (maxSuf <= 4096 || before.slice(aEnd - 4096) !== after.slice(bEnd - 4096)) {
      while (aEnd > start && bEnd > start && before.charCodeAt(aEnd - 1) === after.charCodeAt(bEnd - 1)) {
        aEnd -= 1;
        bEnd -= 1;
      }
    } else {
      let lo = 4096;
      let hi = maxSuf;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (before.slice(aEnd - mid, aEnd - lo) === after.slice(bEnd - mid, bEnd - lo)) lo = mid;
        else hi = mid - 1;
      }
      aEnd -= lo;
      bEnd -= lo;
    }
  }
  return { start, removed: before.slice(start, aEnd), inserted: after.slice(start, bEnd) };
}

/**
 * Bounded editable raw-Markdown window over a full source document for large notes.
 * Keeps native textarea passthrough for notes <= 100,000 chars and <= 2,000 lines.
 */
export class RawEditorController {
  constructor({
    textarea,
    barEl = null,
    infoEl = null,
    prevBtn = null,
    nextBtn = null,
    onChange = null,
    onGuardReject = null,
    onConfirmOversizedDelete = null,
    onToast = null,
    writeClipboardText = null,
    getDocContext = null,
  } = {}) {
    this.textarea = textarea;
    this.barEl = barEl;
    this.infoEl = infoEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.onChange = onChange;
    this.onGuardReject = onGuardReject;
    this.onConfirmOversizedDelete = onConfirmOversizedDelete;
    this.onToast = onToast;
    this.writeClipboardText = writeClipboardText;
    this.getDocContext = getDocContext;
    this._fullText = "";
    this._lineStarts = new Int32Array(1);
    this._lineStartsDirty = false;
    this._windowed = false;
    this._winStart = 0;
    this._winEnd = 0;
    this._revision = 0;
    this._isComposing = false;
    this._composeStartWinText = null;
    this._composeSession = null;
    this._suppressCompositionInput = false;
    this._selectAllFull = false;
    this._managedUndo = false;
    this._undoStack = [];
    this._redoStack = [];
    this._findCursor = 0;
    this._bindEvents();
  }

  _usesManagedUndo() {
    return (
      this._windowed ||
      this._managedUndo ||
      this._undoStack.length > 0 ||
      this._redoStack.length > 0
    );
  }

  _getGlobalSelectionRange() {
    const len = this._fullText.length;
    if (this._windowed && this._selectAllFull) return [0, len];
    const base = this._windowed ? this._winStart : 0;
    const rawA = this.textarea?.selectionStart ?? 0;
    const rawB = this.textarea?.selectionEnd ?? rawA;
    const a = Math.max(0, Math.min(len, base + Math.min(rawA, rawB)));
    const b = Math.max(a, Math.min(len, base + Math.max(rawA, rawB)));
    return [a, b];
  }

  _preflightRawReplacement(globalStart, globalEnd, insertText) {
    const ins = String(insertText ?? "");
    const a = Math.max(0, Math.min(this._fullText.length, globalStart));
    const b = Math.max(a, Math.min(this._fullText.length, globalEnd));
    if (96 + ((b - a) + ins.length) * 2 <= RAW_UNDO_MAX_BYTES) return null;
    const removedSlice = this._fullText.slice(a, b);
    const subDiff = diffStrings(removedSlice, ins);
    if (!subDiff) return null;
    const diff = {
      start: a + subDiff.start,
      removed: subDiff.removed,
      inserted: subDiff.inserted,
    };
    const estimatedBytes = estimateRawDiffBytes(diff);
    if (estimatedBytes <= RAW_UNDO_MAX_BYTES) return null;
    return {
      globalStart: a,
      globalEnd: b,
      insertText: ins,
      removedText: removedSlice,
      diff,
      estimatedBytes,
    };
  }

  async _writeClipboardChecked(text) {
    if (typeof this.writeClipboardText === "function") {
      await this.writeClipboardText(String(text ?? ""));
      return;
    }
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(String(text ?? ""));
  }

  _applyRawEditDirect(globalStart, globalEnd, insertText, diffOverride = null) {
    const oldGlobal = this._fullText;
    const nextFull = oldGlobal.slice(0, globalStart) + insertText + oldGlobal.slice(globalEnd);
    const diff = diffOverride || diffStrings(oldGlobal, nextFull);
    if (!diff) return false;
    this._fullText = nextFull;
    if (diff.removed.includes("\n") || diff.inserted.includes("\n")) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(nextFull);
    this._selectAllFull = false;
    this._managedUndo = true;
    this._pushUndoOp(diff);
    this._revision += 1;
    const nextCaret = Math.max(0, Math.min(nextFull.length, globalStart + insertText.length));
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = nextFull.length;
      this._renderWindow(nextCaret, nextCaret);
    } else {
      this.centerOnOffset(nextCaret, 0);
    }
    this.onChange?.();
    return true;
  }

  async _runGuardedOversizedRawEdit(plan, { isCut = false, action = "delete_text" } = {}) {
    if (this.onGuardReject && this.onGuardReject() === true) return false;
    const snapRev = this._revision;
    const snapLen = this._fullText.length;
    const snapCtx = this.getDocContext?.() || null;

    const isStillValid = () => {
      if (this._revision !== snapRev || this._fullText.length !== snapLen) return false;
      if (this.onGuardReject && this.onGuardReject() === true) return false;
      if (snapCtx && typeof this.getDocContext === "function") {
        const cur = this.getDocContext() || null;
        if (!cur) return false;
        if (cur.activatingVault || cur.hasConflict) return false;
        if (
          cur.vaultRoot !== snapCtx.vaultRoot ||
          cur.currentFile !== snapCtx.currentFile ||
          cur.rawMode !== snapCtx.rawMode
        ) {
          return false;
        }
      }
      return true;
    };

    if (typeof this.onConfirmOversizedDelete === "function") {
      const ok = await this.onConfirmOversizedDelete({
        estimatedBytes: plan.estimatedBytes,
        limitBytes: RAW_UNDO_MAX_BYTES,
        blockCount: 1,
        hasUndoHistory: this._undoStack.length > 0,
        action,
        targetIds: ["raw"],
      });
      if (ok !== true) return false;
    }

    if (!isStillValid()) {
      this.onToast?.("Edit cancelled: note changed before applying.", true);
      return false;
    }

    if (isCut) {
      try {
        await this._writeClipboardChecked(plan.removedText);
      } catch (err) {
        this.onToast?.(`Cut cancelled: failed to copy to clipboard (${err?.message || err})`, true);
        return false;
      }
      if (!isStillValid()) {
        this.onToast?.("Cut cancelled: note changed while copying to clipboard.", true);
        return false;
      }
    }

    return this._applyRawEditDirect(plan.globalStart, plan.globalEnd, plan.insertText, plan.diff);
  }

  _bindEvents() {
    if (!this.textarea) return;
    this.textarea.addEventListener("mousedown", () => {
      this._selectAllFull = false;
    });
    this.textarea.addEventListener("mouseup", () => {
      if (this._selectAllFull && this.textarea.selectionStart === this.textarea.selectionEnd) {
        this._selectAllFull = false;
      }
    });
    this.textarea.addEventListener("blur", () => {
      this._selectAllFull = false;
    });
    this.textarea.addEventListener("copy", (e) => {
      if (this._windowed && this._selectAllFull) {
        e.preventDefault();
        e.clipboardData?.setData?.("text/plain", this._fullText);
      }
    });
    this.textarea.addEventListener("cut", (e) => {
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      if (gEnd <= gStart) return;
      const plan = this._preflightRawReplacement(gStart, gEnd, "");
      if (plan) {
        e.preventDefault();
        e.stopPropagation?.();
        this._runGuardedOversizedRawEdit(plan, { isCut: true, action: "cut_text" });
        return;
      }
      if (!this._windowed || !this._selectAllFull) return;
      if (this.onGuardReject && this.onGuardReject() === true) return;
      e.preventDefault();
      e.clipboardData?.setData?.("text/plain", this._fullText);
      const oldGlobal = this._fullText;
      this._fullText = "";
      this._lineStarts = new Int32Array(1);
      this._lineStartsDirty = false;
      this._windowed = false;
      this._winStart = 0;
      this._winEnd = 0;
      this._selectAllFull = false;
      this._managedUndo = true;
      this._pushUndoOp({ start: 0, removed: oldGlobal, inserted: "" });
      this._revision += 1;
      this._renderWindow(0, 0);
      this.onChange?.();
    });
    this.textarea.addEventListener("paste", (e) => {
      const rawClip = e.clipboardData?.getData?.("text/plain");
      if (typeof rawClip !== "string") return;
      const pasted = rawClip.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      const plan = this._preflightRawReplacement(gStart, gEnd, pasted);
      if (plan) {
        e.preventDefault();
        e.stopPropagation?.();
        this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
      }
    });
    this.textarea.addEventListener("beforeinput", (e) => {
      if (e?.isComposing || this._isComposing) return;
      const inputType = String(e?.inputType || "");
      if (inputType === "historyUndo" || inputType === "historyRedo") {
        if (this._usesManagedUndo()) {
          e.preventDefault();
          this._selectAllFull = false;
          if (inputType === "historyUndo") this.undo();
          else this.redo();
        }
        return;
      }
      if (
        !inputType.startsWith("delete") &&
        inputType !== "insertText" &&
        inputType !== "insertReplacementText" &&
        inputType !== "insertLineBreak" &&
        inputType !== "insertParagraph" &&
        inputType !== "insertFromPaste" &&
        inputType !== "insertFromDrop"
      ) {
        return;
      }
      let insertText = "";
      if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
        insertText = "\n";
      } else if (inputType === "insertFromPaste" || inputType === "insertFromDrop") {
        insertText = String(e.dataTransfer?.getData?.("text/plain") ?? e.data ?? "")
          .replace(/\r\n/g, "\n")
          .replace(/\r/g, "\n");
      } else if (inputType === "insertText" || inputType === "insertReplacementText") {
        insertText = String(e.data ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      }
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      const plan = this._preflightRawReplacement(gStart, gEnd, insertText);
      if (plan) {
        e.preventDefault();
        e.stopPropagation?.();
        const isCut = inputType === "deleteByCut";
        const action = isCut
          ? "cut_text"
          : inputType.startsWith("delete")
            ? "delete_text"
            : "replace_text";
        this._runGuardedOversizedRawEdit(plan, { isCut, action });
      }
    });
    this.textarea.addEventListener("compositionstart", () => {
      this._isComposing = true;
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      this._composeSession = {
        beforeWinText: this.textarea.value,
        beforeWinStart: this._winStart,
        beforeWinEnd: this._winEnd,
        beforeSelStart: this.textarea.selectionStart ?? 0,
        beforeSelEnd: this.textarea.selectionEnd ?? 0,
        beforeSelectAllFull: this._selectAllFull,
        globalStart: gStart,
        globalEnd: gEnd,
        beforeFullText: this._fullText,
        beforeRevision: this._revision,
      };
      this._composeStartWinText = this.textarea.value;
    });
    this.textarea.addEventListener("compositionend", (e) => {
      this._isComposing = false;
      this._suppressCompositionInput = true;
      Promise.resolve().then(() => {
        this._suppressCompositionInput = false;
      });
      const session = this._composeSession;
      this._composeSession = null;
      this._composeStartWinText = null;
      if (this.onGuardReject && this.onGuardReject() === true) {
        this._selectAllFull = false;
        this._renderWindow();
        return;
      }
      if (!session) {
        this._commitTextareaChange(null);
        return;
      }
      if (this._revision !== session.beforeRevision || this._fullText !== session.beforeFullText) {
        this._selectAllFull = false;
        this._renderWindow();
        return;
      }
      if (typeof e?.data === "string" && e.data.length === 0) {
        this._selectAllFull = false;
        this._renderWindow(session.beforeSelStart, session.beforeSelEnd);
        return;
      }
      let gStart;
      let gEnd;
      let insertedText;
      if (session.beforeSelectAllFull) {
        gStart = 0;
        gEnd = session.beforeFullText.length;
        insertedText = typeof e?.data === "string" ? e.data : (this.textarea?.value ?? "");
      } else {
        const localVal = this.textarea?.value ?? "";
        if (localVal === session.beforeWinText) return;
        const localDiff = diffStrings(session.beforeWinText, localVal);
        if (!localDiff) return;
        const base = this._windowed ? session.beforeWinStart : 0;
        gStart = base + localDiff.start;
        gEnd = gStart + localDiff.removed.length;
        insertedText = localDiff.inserted;
      }
      const plan = this._preflightRawReplacement(gStart, gEnd, insertedText);
      if (plan) {
        this._selectAllFull = false;
        this._renderWindow(session.beforeSelStart, session.beforeSelEnd);
        this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
        return;
      }
      this._applyRawEditDirect(gStart, gEnd, insertedText);
    });
    this.textarea.addEventListener("input", (e) => {
      if (
        this._isComposing ||
        e?.isComposing ||
        (this._suppressCompositionInput && e?.inputType === "insertCompositionText")
      ) {
        return;
      }
      this._commitTextareaChange();
    });
    this.textarea.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = String(e.key || "").toLowerCase();
      if (mod && !e.altKey && key === "z" && this._usesManagedUndo()) {
        this._selectAllFull = false;
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && key === "y" && this._usesManagedUndo()) {
        this._selectAllFull = false;
        e.preventDefault();
        this.redo();
        return;
      }
      if ((key === "delete" || key === "backspace") && !mod && !e.altKey) {
        const [gStart, gEnd] = this._getGlobalSelectionRange();
        if (gEnd > gStart) {
          const plan = this._preflightRawReplacement(gStart, gEnd, "");
          if (plan) {
            e.preventDefault();
            e.stopPropagation?.();
            this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "delete_text" });
            return;
          }
        }
      }
      if (mod && !e.shiftKey && !e.altKey && key === "x") {
        const [gStart, gEnd] = this._getGlobalSelectionRange();
        if (gEnd > gStart) {
          const plan = this._preflightRawReplacement(gStart, gEnd, "");
          if (plan) {
            e.preventDefault();
            e.stopPropagation?.();
            this._runGuardedOversizedRawEdit(plan, { isCut: true, action: "cut_text" });
            return;
          }
        }
      }
      if (key === "enter" && !mod && !e.altKey) {
        const [gStart, gEnd] = this._getGlobalSelectionRange();
        if (gEnd > gStart) {
          const plan = this._preflightRawReplacement(gStart, gEnd, "\n");
          if (plan) {
            e.preventDefault();
            e.stopPropagation?.();
            this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
            return;
          }
        }
      }
      if (!this._windowed) return;
      if (mod && !e.shiftKey && !e.altKey && key === "a") {
        e.preventDefault();
        this.selectAll();
      } else if (
        this._selectAllFull &&
        !(mod && (key === "c" || key === "x" || key === "a")) &&
        (key.startsWith("arrow") ||
          key === "home" ||
          key === "end" ||
          key === "pageup" ||
          key === "pagedown" ||
          key === "escape")
      ) {
        this._selectAllFull = false;
      }
    });
    this.prevBtn?.addEventListener("click", () => this.moveWindow(-1));
    this.nextBtn?.addEventListener("click", () => this.moveWindow(1));
  }

  _rebuildLineIndex() {
    const s = this._fullText;
    const starts = [0];
    let idx = -1;
    while ((idx = s.indexOf("\n", idx + 1)) !== -1) {
      starts.push(idx + 1);
    }
    this._lineStarts = Int32Array.from(starts);
    this._lineStartsDirty = false;
  }

  get lineCount() {
    if (this._lineStartsDirty) this._rebuildLineIndex();
    return this._lineStarts.length;
  }

  isWindowed() {
    return this._windowed;
  }

  getRevision() {
    return this._revision;
  }

  getValue() {
    return this._fullText;
  }

  _shouldWindow(text = this._fullText) {
    if (text.length > RAW_WINDOW_CHAR_THRESHOLD) return true;
    if (text === this._fullText) {
      return this.lineCount > RAW_WINDOW_LINE_THRESHOLD;
    }
    let lines = 1;
    let idx = -1;
    while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
      lines += 1;
      if (lines > RAW_WINDOW_LINE_THRESHOLD) return true;
    }
    return false;
  }

  _computeWindowSlice(anchorOffset) {
    const s = this._fullText;
    const len = s.length;
    if (len === 0) return [0, 0];
    const center = Math.max(0, Math.min(len, anchorOffset | 0));
    const lineSpanEnd = s.indexOf("\n", center);
    const lineSpanStart = s.lastIndexOf("\n", Math.max(0, center - 1)) + 1;
    const curLineLen = (lineSpanEnd === -1 ? len : lineSpanEnd) - lineSpanStart;

    let start;
    let end;
    if (curLineLen > RAW_GIANT_LINE_SLICE) {
      const half = RAW_GIANT_LINE_SLICE >> 1;
      start = Math.max(lineSpanStart, center - half);
      end = Math.min(lineSpanEnd === -1 ? len : lineSpanEnd, start + RAW_GIANT_LINE_SLICE);
      start = Math.max(lineSpanStart, end - RAW_GIANT_LINE_SLICE);
    } else {
      const half = RAW_WINDOW_CHARS >> 1;
      start = Math.max(0, center - half);
      if (start > 0) {
        const nl = s.indexOf("\n", start);
        if (nl !== -1 && nl < center) start = nl + 1;
      }
      end = Math.min(len, start + RAW_WINDOW_CHARS);
      if (end < len) {
        const nl = s.lastIndexOf("\n", end);
        if (nl > start) end = nl + 1;
      }
    }
    start = clampSurrogateBoundary(s, start, 1);
    end = clampSurrogateBoundary(s, end, -1);
    if (end < start) end = start;
    return [start, end];
  }

  _renderWindow(focusStart = null, focusEnd = null) {
    if (!this.textarea) return;
    if (!this._windowed) {
      if (this.textarea.value !== this._fullText) this.textarea.value = this._fullText;
      if (typeof focusStart === "number") {
        const len = this.textarea.value.length;
        const a = Math.max(0, Math.min(len, focusStart));
        const b = Math.max(a, Math.min(len, focusEnd ?? a));
        this.textarea.setSelectionRange?.(a, b);
      }
      this._syncBar();
      return;
    }
    const targetSlice = this._fullText.slice(this._winStart, this._winEnd);
    if (this.textarea.value !== targetSlice) {
      this.textarea.value = targetSlice;
    }
    if (typeof focusStart === "number") {
      const len = this.textarea.value.length;
      const a = Math.max(0, Math.min(len, focusStart));
      const b = Math.max(a, Math.min(len, focusEnd ?? a));
      this.textarea.setSelectionRange?.(a, b);
    }
    this._syncBar();
  }

  _syncBar() {
    if (!this.barEl) return;
    this.barEl.hidden = !this._windowed;
    if (!this._windowed) return;
    const total = this._fullText.length;
    if (this.infoEl) {
      this.infoEl.textContent = `Window ${this._winStart.toLocaleString()}-${this._winEnd.toLocaleString()} / ${total.toLocaleString()} chars (${this.lineCount.toLocaleString()} lines)`;
    }
    if (this.prevBtn) this.prevBtn.disabled = this._winStart <= 0;
    if (this.nextBtn) this.nextBtn.disabled = this._winEnd >= total;
  }

  setValue(text, { preserveScroll = false, keepSelection = false, resetUndo = true } = {}) {
    const next = String(text ?? "");
    const wasScroll = this.textarea?.scrollTop ?? 0;
    const prevSelStart = this.textarea?.selectionStart ?? 0;
    const prevSelEnd = this.textarea?.selectionEnd ?? 0;
    const prevGlobalStart = this._windowed ? this._winStart + prevSelStart : prevSelStart;
    this._fullText = next;
    this._rebuildLineIndex();
    this._windowed = this._shouldWindow(next);
    this._selectAllFull = false;
    this._isComposing = false;
    this._composeSession = null;
    this._composeStartWinText = null;
    this._suppressCompositionInput = false;
    this._findCursor = 0;
    if (resetUndo) {
      this._undoStack = [];
      this._redoStack = [];
      this._managedUndo = this._windowed;
    } else if (this._windowed) {
      this._managedUndo = true;
    }
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = next.length;
      this._renderWindow(
        keepSelection ? Math.min(prevSelStart, next.length) : null,
        keepSelection ? Math.min(prevSelEnd, next.length) : null
      );
    } else {
      const anchor = keepSelection ? Math.min(prevGlobalStart, next.length) : 0;
      [this._winStart, this._winEnd] = this._computeWindowSlice(anchor);
      const localCaret = keepSelection ? Math.max(0, anchor - this._winStart) : null;
      this._renderWindow(localCaret, localCaret);
    }
    if (preserveScroll && this.textarea) this.textarea.scrollTop = wasScroll;
  }

  _pushUndoOp(diff) {
    if (!diff) return false;
    this._managedUndo = true;
    const bytes = estimateRawDiffBytes(diff);
    this._redoStack = [];
    if (bytes > RAW_UNDO_MAX_BYTES) {
      this._undoStack = [];
      return false;
    }
    this._undoStack.push({ ...diff, bytes });
    while (this._undoStack.length > RAW_UNDO_MAX_ENTRIES) this._undoStack.shift();
    let total = this._undoStack.reduce((s, e) => s + e.bytes, 0);
    while (total > RAW_UNDO_MAX_BYTES && this._undoStack.length > 0) {
      const rem = this._undoStack.shift();
      total -= rem.bytes;
    }
    return true;
  }

  _commitTextareaChange(beforeSliceOverride = null) {
    if (this.onGuardReject && this.onGuardReject() === true) {
      this._renderWindow();
      return;
    }
    const localVal = this.textarea?.value ?? "";
    const selStart = this.textarea?.selectionStart ?? localVal.length;
    const selEnd = this.textarea?.selectionEnd ?? selStart;
    if (!this._windowed) {
      const oldGlobal = this._fullText;
      if (localVal === oldGlobal) return;
      const diff = diffStrings(oldGlobal, localVal);
      if (!diff) return;
      this._fullText = localVal;
      if (diff.removed.includes("\n") || diff.inserted.includes("\n")) {
        this._lineStartsDirty = true;
      }
      const nextWindowed = this._shouldWindow(localVal);
      this._windowed = nextWindowed;
      this._selectAllFull = false;
      this._revision += 1;
      if (nextWindowed) {
        this._managedUndo = true;
        this._pushUndoOp(diff);
        [this._winStart, this._winEnd] = this._computeWindowSlice(selStart);
        const winLen = this._winEnd - this._winStart;
        const localSelStart = Math.max(0, Math.min(winLen, selStart - this._winStart));
        const localSelEnd = Math.max(localSelStart, Math.min(winLen, selEnd - this._winStart));
        this._renderWindow(localSelStart, localSelEnd);
      } else {
        this._winStart = 0;
        this._winEnd = localVal.length;
        if (this._managedUndo || this._undoStack.length > 0 || this._redoStack.length > 0) {
          this._pushUndoOp(diff);
        }
        this._syncBar();
      }
      this.onChange?.();
      return;
    }

    const oldGlobal = this._fullText;
    const wasSelectAll = this._selectAllFull;
    const globalSelStart = wasSelectAll ? selStart : this._winStart + selStart;
    const globalSelEnd = wasSelectAll ? selEnd : this._winStart + selEnd;
    let nextFull;
    let diff;
    if (wasSelectAll) {
      nextFull = localVal;
      diff = diffStrings(oldGlobal, nextFull);
      this._winStart = 0;
      this._winEnd = localVal.length;
      this._selectAllFull = false;
    } else {
      const prevSlice = beforeSliceOverride !== null ? beforeSliceOverride : oldGlobal.slice(this._winStart, this._winEnd);
      if (localVal === prevSlice) return;
      const localDiff = diffStrings(prevSlice, localVal);
      if (!localDiff) return;
      diff = {
        start: this._winStart + localDiff.start,
        removed: localDiff.removed,
        inserted: localDiff.inserted,
      };
      nextFull = oldGlobal.slice(0, this._winStart) + localVal + oldGlobal.slice(this._winEnd);
      this._winEnd = this._winStart + localVal.length;
    }
    if (!diff) return;
    this._fullText = nextFull;
    if (diff.removed.includes("\n") || diff.inserted.includes("\n")) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(nextFull);
    this._managedUndo = true;
    this._pushUndoOp(diff);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = nextFull.length;
      this._renderWindow(globalSelStart, globalSelEnd);
    } else {
      if (localVal.length > RAW_GIANT_LINE_SLICE + 4096) {
        const center = Math.max(0, Math.min(nextFull.length, globalSelStart));
        const lineSpanEnd = nextFull.indexOf("\n", center);
        const lineSpanStart = nextFull.lastIndexOf("\n", Math.max(0, center - 1)) + 1;
        const curLineLen = (lineSpanEnd === -1 ? nextFull.length : lineSpanEnd) - lineSpanStart;
        const maxSlice = (curLineLen > RAW_GIANT_LINE_SLICE ? RAW_GIANT_LINE_SLICE : RAW_WINDOW_CHARS) + 4096;
        if (localVal.length > maxSlice) {
          [this._winStart, this._winEnd] = this._computeWindowSlice(center);
          const winLen = this._winEnd - this._winStart;
          const localSelStart = Math.max(0, Math.min(winLen, globalSelStart - this._winStart));
          const localSelEnd = Math.max(localSelStart, Math.min(winLen, globalSelEnd - this._winStart));
          this._renderWindow(localSelStart, localSelEnd);
        } else {
          this._syncBar();
        }
      } else {
        this._syncBar();
      }
    }
    this.onChange?.();
  }

  _computeNextWindow(boundary) {
    const s = this._fullText;
    const len = s.length;
    if (boundary >= len) return null;
    const lineStart = s.lastIndexOf("\n", Math.max(0, boundary - 1)) + 1;
    const nlAfter = s.indexOf("\n", boundary);
    const lineEndInc = nlAfter === -1 ? len : nlAfter + 1;
    const curLineLen = lineEndInc - lineStart;

    let start;
    let end;
    if (curLineLen > RAW_GIANT_LINE_SLICE) {
      start = Math.max(lineStart, boundary - RAW_WINDOW_OVERLAP);
      end = Math.min(lineEndInc, start + RAW_GIANT_LINE_SLICE);
      if (end <= boundary) {
        end = Math.min(len, boundary + RAW_GIANT_LINE_SLICE);
        start = Math.max(lineStart, end - RAW_GIANT_LINE_SLICE);
      }
    } else {
      start = Math.max(0, boundary - RAW_WINDOW_OVERLAP);
      if (start > 0 && start < boundary) {
        const nl = s.indexOf("\n", start);
        if (nl !== -1 && nl + 1 <= boundary) start = nl + 1;
      }
      end = Math.min(len, start + RAW_WINDOW_CHARS);
      if (end < len) {
        const nl = s.lastIndexOf("\n", end - 1);
        if (nl >= boundary) end = nl + 1;
      }
      if (end < len && s.charCodeAt(end - 1) !== 10) {
        const lastNlBeforeEnd = s.lastIndexOf("\n", end - 1);
        if (lastNlBeforeEnd >= boundary) {
          end = lastNlBeforeEnd + 1;
        }
      }
    }
    start = clampSurrogateBoundary(s, start, -1);
    end = clampSurrogateBoundary(s, end, 1);
    if (start > boundary) start = clampSurrogateBoundary(s, boundary, -1);
    if (end <= boundary) end = clampSurrogateBoundary(s, Math.min(len, boundary + RAW_GIANT_LINE_SLICE), 1);
    if (end < start) end = start;
    return [start, end];
  }

  _computePrevWindow(boundary) {
    const s = this._fullText;
    const len = s.length;
    if (boundary <= 0) return null;
    const probe = boundary - 1;
    const lineStart = probe > 0 ? s.lastIndexOf("\n", probe - 1) + 1 : 0;
    const nlAfter = s.indexOf("\n", probe);
    const lineEndInc = nlAfter === -1 ? len : nlAfter + 1;
    const curLineLen = lineEndInc - lineStart;

    let start;
    let end;
    if (curLineLen > RAW_GIANT_LINE_SLICE) {
      end = Math.min(lineEndInc, Math.max(boundary, Math.min(len, boundary + RAW_WINDOW_OVERLAP)));
      start = Math.max(lineStart, end - RAW_GIANT_LINE_SLICE);
      if (start >= boundary) {
        start = Math.max(0, boundary - RAW_GIANT_LINE_SLICE);
      }
    } else {
      end = Math.min(len, boundary + RAW_WINDOW_OVERLAP);
      if (end < len && end > boundary) {
        const nl = s.lastIndexOf("\n", end - 1);
        if (nl >= boundary - 1) end = nl + 1;
      }
      start = Math.max(0, end - RAW_WINDOW_CHARS);
      if (start > 0) {
        const nl = s.indexOf("\n", start);
        if (nl !== -1 && nl + 1 < boundary) start = nl + 1;
      }
    }
    start = clampSurrogateBoundary(s, start, -1);
    end = clampSurrogateBoundary(s, end, 1);
    if (end < boundary) end = clampSurrogateBoundary(s, boundary, 1);
    if (start >= boundary) start = clampSurrogateBoundary(s, Math.max(0, boundary - RAW_GIANT_LINE_SLICE), -1);
    if (end < start) start = end;
    return [start, end];
  }

  moveWindow(dir) {
    if (!this._windowed || this._isComposing) return false;
    const next = dir < 0 ? this._computePrevWindow(this._winStart) : this._computeNextWindow(this._winEnd);
    if (!next) return false;
    [this._winStart, this._winEnd] = next;
    this._renderWindow(0, 0);
    return true;
  }

  centerOnOffset(offset, selectLen = 0, { focus = true } = {}) {
    const total = this._fullText.length;
    const safeOffset = Math.max(0, Math.min(total, offset | 0));
    const safeEnd = Math.max(safeOffset, Math.min(total, safeOffset + Math.max(0, selectLen | 0)));
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = total;
      this._renderWindow(safeOffset, safeEnd);
      if (focus !== false) this.textarea?.focus?.();
      return;
    }
    [this._winStart, this._winEnd] = this._computeWindowSlice(safeOffset);
    const localStart = Math.max(0, safeOffset - this._winStart);
    const localEnd = Math.min(this._winEnd - this._winStart, localStart + (safeEnd - safeOffset));
    this._renderWindow(localStart, localEnd);
    if (focus !== false) this.textarea?.focus?.();
  }

  selectAll() {
    if (this._windowed) this._selectAllFull = true;
    this.textarea?.focus?.();
    this.textarea?.setSelectionRange?.(0, this.textarea.value.length);
  }

  getSelectedText() {
    if (this._windowed && this._selectAllFull) return this._fullText;
    const ta = this.textarea;
    if (!ta) return "";
    const a = ta.selectionStart ?? 0;
    const b = ta.selectionEnd ?? 0;
    return b > a ? ta.value.slice(a, b) : "";
  }

  find(query, dir = 1, { focus = true } = {}) {
    const q = String(query ?? "");
    if (!q) return null;
    const hay = this._fullText.toLowerCase();
    const needle = q.toLowerCase();
    let idx = -1;
    if (dir >= 0) {
      idx = hay.indexOf(needle, Math.max(0, this._findCursor));
      if (idx === -1) idx = hay.indexOf(needle, 0);
    } else {
      const before = Math.max(0, this._findCursor - 2);
      idx = hay.lastIndexOf(needle, before);
      if (idx === -1) idx = hay.lastIndexOf(needle);
    }
    if (idx === -1) return null;
    this._findCursor = idx + Math.max(1, q.length);
    this.centerOnOffset(idx, q.length, { focus });
    return { offset: idx, length: q.length };
  }

  undo() {
    if (!this._undoStack.length) return false;
    this._managedUndo = true;
    const op = this._undoStack.pop();
    this._redoStack.push(op);
    this._selectAllFull = false;
    this._fullText = this._fullText.slice(0, op.start) + op.removed + this._fullText.slice(op.start + op.inserted.length);
    if (op.removed.includes("\n") || op.inserted.includes("\n")) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(this._fullText);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = this._fullText.length;
    }
    this.centerOnOffset(op.start, op.removed.length);
    this.onChange?.();
    return true;
  }

  redo() {
    if (!this._redoStack.length) return false;
    this._managedUndo = true;
    const op = this._redoStack.pop();
    this._undoStack.push(op);
    this._selectAllFull = false;
    this._fullText = this._fullText.slice(0, op.start) + op.inserted + this._fullText.slice(op.start + op.removed.length);
    if (op.removed.includes("\n") || op.inserted.includes("\n")) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(this._fullText);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = this._fullText.length;
    }
    this.centerOnOffset(op.start + op.inserted.length, 0);
    this.onChange?.();
    return true;
  }
}
