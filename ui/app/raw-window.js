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
const RAW_UNDO_MAX_ENTRIES = 100;
const RAW_UNDO_MAX_BYTES = 8 * 1024 * 1024;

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
  constructor({ textarea, barEl = null, infoEl = null, prevBtn = null, nextBtn = null, onChange = null, onGuardReject = null } = {}) {
    this.textarea = textarea;
    this.barEl = barEl;
    this.infoEl = infoEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.onChange = onChange;
    this.onGuardReject = onGuardReject;
    this._fullText = "";
    this._lineStarts = new Int32Array(1);
    this._windowed = false;
    this._winStart = 0;
    this._winEnd = 0;
    this._revision = 0;
    this._isComposing = false;
    this._composeStartWinText = null;
    this._selectAllFull = false;
    this._undoStack = [];
    this._redoStack = [];
    this._findCursor = 0;
    this._bindEvents();
  }

  _bindEvents() {
    if (!this.textarea) return;
    this.textarea.addEventListener("compositionstart", () => {
      this._isComposing = true;
      this._composeStartWinText = this.textarea.value;
    });
    this.textarea.addEventListener("compositionend", () => {
      this._isComposing = false;
      this._commitTextareaChange(this._composeStartWinText);
      this._composeStartWinText = null;
    });
    this.textarea.addEventListener("input", (e) => {
      if (this._isComposing || e?.isComposing) return;
      this._commitTextareaChange();
    });
    this.textarea.addEventListener("keydown", (e) => {
      if (!this._windowed || e.isComposing || e.keyCode === 229) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        this.selectAll();
      } else if (mod && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) this.redo();
        else this.undo();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "y") {
        e.preventDefault();
        this.redo();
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
  }

  get lineCount() {
    return this._lineStarts.length;
  }

  isWindowed() {
    return this._windowed;
  }

  getRevision() {
    return this._revision;
  }

  getValue() {
    if (!this._windowed && this.textarea) {
      return this.textarea.value;
    }
    return this._fullText;
  }

  _shouldWindow(text) {
    if (text.length > RAW_WINDOW_CHAR_THRESHOLD) return true;
    return this._lineStarts.length > RAW_WINDOW_LINE_THRESHOLD;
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
      if (this.barEl) this.barEl.hidden = true;
      return;
    }
    this.textarea.value = this._fullText.slice(this._winStart, this._winEnd);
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
    this._findCursor = 0;
    if (resetUndo) {
      this._undoStack = [];
      this._redoStack = [];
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
    if (!diff) return;
    const bytes = 96 + (diff.removed.length + diff.inserted.length) * 2;
    this._redoStack = [];
    if (bytes > RAW_UNDO_MAX_BYTES) {
      this._undoStack = [];
      return;
    }
    this._undoStack.push({ ...diff, bytes });
    while (this._undoStack.length > RAW_UNDO_MAX_ENTRIES) this._undoStack.shift();
    let total = this._undoStack.reduce((s, e) => s + e.bytes, 0);
    while (total > RAW_UNDO_MAX_BYTES && this._undoStack.length > 0) {
      const rem = this._undoStack.shift();
      total -= rem.bytes;
    }
  }

  _commitTextareaChange(beforeSliceOverride = null) {
    if (this.onGuardReject && this.onGuardReject() === true) {
      this._renderWindow();
      return;
    }
    const localVal = this.textarea?.value ?? "";
    if (!this._windowed) {
      if (this._shouldWindow(localVal)) {
        this._fullText = localVal;
        this._rebuildLineIndex();
        this._windowed = true;
        this._winStart = 0;
        this._winEnd = localVal.length;
      } else {
        this._fullText = localVal;
      }
      this._revision += 1;
      this._selectAllFull = false;
      this.onChange?.();
      return;
    }

    const oldGlobal = this._fullText;
    let nextFull;
    let prevSlice;
    if (this._selectAllFull) {
      nextFull = localVal;
      prevSlice = oldGlobal;
      this._winStart = 0;
      this._winEnd = localVal.length;
      this._selectAllFull = false;
    } else {
      prevSlice = beforeSliceOverride !== null ? beforeSliceOverride : oldGlobal.slice(this._winStart, this._winEnd);
      nextFull = oldGlobal.slice(0, this._winStart) + localVal + oldGlobal.slice(this._winEnd);
      this._winEnd = this._winStart + localVal.length;
    }
    if (nextFull === oldGlobal) return;
    const diff = diffStrings(oldGlobal, nextFull);
    this._fullText = nextFull;
    this._rebuildLineIndex();
    this._windowed = this._shouldWindow(nextFull);
    this._pushUndoOp(diff);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = nextFull.length;
    }
    this._syncBar();
    this.onChange?.();
  }

  moveWindow(dir) {
    if (!this._windowed || this._isComposing) return false;
    const step = (this._winEnd - this._winStart) > RAW_GIANT_LINE_SLICE ? (RAW_WINDOW_CHARS * 3) >> 2 : (RAW_GIANT_LINE_SLICE * 3) >> 2;
    const target = dir < 0
      ? Math.max(0, this._winStart - Math.max(256, step >> 1))
      : Math.min(this._fullText.length, this._winEnd + Math.max(256, step >> 1));
    [this._winStart, this._winEnd] = this._computeWindowSlice(target);
    this._renderWindow(0, 0);
    return true;
  }

  centerOnOffset(offset, selectLen = 0) {
    if (!this._windowed) {
      this.textarea?.focus?.();
      this.textarea?.setSelectionRange?.(offset, offset + selectLen);
      return;
    }
    [this._winStart, this._winEnd] = this._computeWindowSlice(offset);
    const localStart = Math.max(0, offset - this._winStart);
    this._renderWindow(localStart, Math.min(this._winEnd - this._winStart, localStart + selectLen));
    this.textarea?.focus?.();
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

  find(query, dir = 1) {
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
    this.centerOnOffset(idx, q.length);
    return { offset: idx, length: q.length };
  }

  undo() {
    if (!this._windowed || !this._undoStack.length) return false;
    const op = this._undoStack.pop();
    this._redoStack.push(op);
    this._fullText = this._fullText.slice(0, op.start) + op.removed + this._fullText.slice(op.start + op.inserted.length);
    this._rebuildLineIndex();
    this._revision += 1;
    this.centerOnOffset(op.start, op.removed.length);
    this.onChange?.();
    return true;
  }

  redo() {
    if (!this._windowed || !this._redoStack.length) return false;
    const op = this._redoStack.pop();
    this._undoStack.push(op);
    this._fullText = this._fullText.slice(0, op.start) + op.inserted + this._fullText.slice(op.start + op.removed.length);
    this._rebuildLineIndex();
    this._revision += 1;
    this.centerOnOffset(op.start + op.inserted.length, 0);
    this.onChange?.();
    return true;
  }
}
