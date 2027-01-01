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
export const RAW_UNDO_MAX_ENTRIES = 1000;
export const RAW_UNDO_MAX_BYTES = 8 * 1024 * 1024;
export const RAW_UNDO_GROUP_PAUSE_MS = 1000;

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

export function clampCrLfBoundary(text, pos, dir = 1) {
  const s = String(text ?? "");
  let p = Math.max(0, Math.min(s.length, pos | 0));
  if (p > 0 && p < s.length && s.charCodeAt(p - 1) === 13 && s.charCodeAt(p) === 10) {
    p = dir < 0 ? p - 1 : p + 1;
  }
  return Math.max(0, Math.min(s.length, p));
}

/**
 * Builds an LF-normalized editing view matching textarea behavior while recording
 * exact character offsets back into the original source slice.
 */
export function buildNormalizedRawView(origSlice) {
  const s = String(origSlice ?? "");
  const len = s.length;
  if (!s.includes("\r")) {
    const normToOrig = new Int32Array(len + 1);
    for (let i = 0; i <= len; i++) normToOrig[i] = i;
    return { normText: s, normToOrig };
  }
  const chunks = [];
  const map = [];
  let i = 0;
  let runStart = 0;
  while (i < len) {
    const ch = s.charCodeAt(i);
    if (ch === 13) {
      if (i > runStart) {
        chunks.push(s.slice(runStart, i));
        for (let k = runStart; k < i; k++) map.push(k);
      }
      chunks.push("\n");
      map.push(i);
      if (i + 1 < len && s.charCodeAt(i + 1) === 10) {
        i += 2;
      } else {
        i += 1;
      }
      runStart = i;
      continue;
    }
    i += 1;
  }
  if (runStart < len) {
    chunks.push(s.slice(runStart, len));
    for (let k = runStart; k < len; k++) map.push(k);
  }
  map.push(len);
  return { normText: chunks.join(""), normToOrig: Int32Array.from(map) };
}

export function origToNormOffset(normToOrig, origRel) {
  const arr = normToOrig;
  if (!arr || arr.length <= 1) return 0;
  const maxOrig = arr[arr.length - 1];
  const target = Math.max(0, Math.min(maxOrig, origRel | 0));
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (arr[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function detectPreferredEol(fullText, origOffset = 0) {
  const s = String(fullText ?? "");
  if (!s.includes("\r\n")) return "\n";
  const off = Math.max(0, Math.min(s.length, origOffset | 0));
  const prevNl = s.lastIndexOf("\n", Math.max(0, off - 1));
  if (prevNl > 0 && s.charCodeAt(prevNl - 1) === 13) return "\r\n";
  if (prevNl >= 0) return "\n";
  const firstNl = s.indexOf("\n");
  if (firstNl > 0 && s.charCodeAt(firstNl - 1) === 13) return "\r\n";
  return "\n";
}

function normalizeRawLf(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function getEventPlainText(e) {
  const fromTransfer = e?.dataTransfer?.getData?.("text/plain");
  if (typeof fromTransfer === "string") return fromTransfer;
  const fromClip = e?.clipboardData?.getData?.("text/plain");
  if (typeof fromClip === "string") return fromClip;
  if (typeof e?.data === "string") return e.data;
  return null;
}

export function applyPreferredEol(inserted, fullText, origOffset = 0) {
  const raw = String(inserted ?? "");
  if (!raw.includes("\n") && !raw.includes("\r")) return raw;
  const eol = detectPreferredEol(fullText, origOffset);
  const lf = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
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
    onReadOnlyBlocked = null,
    onConfirmOversizedDelete = null,
    onToast = null,
    writeClipboardText = null,
    getDocContext = null,
    now = () => Date.now(),
  } = {}) {
    this.textarea = textarea;
    this.barEl = barEl;
    this.infoEl = infoEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.onChange = onChange;
    this.onGuardReject = onGuardReject;
    this.onReadOnlyBlocked = onReadOnlyBlocked;
    this.readOnly = false;
    this.onConfirmOversizedDelete = onConfirmOversizedDelete;
    this.onToast = onToast;
    this.writeClipboardText = writeClipboardText;
    this.getDocContext = getDocContext;
    this._now = now;
    this._fullText = "";
    this._lineStarts = new Int32Array(1);
    this._lineStartsDirty = false;
    this._windowed = false;
    this._winStart = 0;
    this._winEnd = 0;
    this._renderedNormText = "";
    this._renderedNormToOrig = new Int32Array([0]);
    this._revision = 0;
    this._isComposing = false;
    this._composeStartWinText = null;
    this._composeSession = null;
    this._suppressCompositionInput = false;
    this._selectAllFull = false;
    this._pointerDown = false;
    this._pendingBeforeInput = null;
    this._pendingBeforeInputTimer = null;
    this._pendingBeforeSelection = null;
    this._managedUndo = true;
    this._nextInputBreaksUndo = false;
    this._pendingDragStartText = null;
    this._pendingDragStartRange = null;
    this._pendingDragDrop = null;
    this._pendingDragDelete = null;
    this._pendingDragInsert = null;
    this._pendingDragMove = null;
    this._undoStack = [];
    this._undoBytes = 0;
    this._redoStack = [];
    this._findCursor = 0;
    this._bindEvents();
  }

  _sealUndoGroup() {
    const top = this._undoStack[this._undoStack.length - 1];
    if (top) top.sealed = true;
  }

  _usesManagedUndo() {
    return (
      this._windowed ||
      this._managedUndo ||
      this._undoStack.length > 0 ||
      this._redoStack.length > 0 ||
      this._fullText.includes("\r")
    );
  }

  _isSelectAllFullValid() {
    if (!this._windowed || !this._selectAllFull) return false;
    const ta = this.textarea;
    if (!ta) return false;
    const normLen = this._renderedNormText.length;
    if (normLen === 0) return false;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? start;
    return start === 0 && end === normLen;
  }

  _syncSelectAllFull() {
    if (this._selectAllFull && !this._isSelectAllFullValid()) {
      this._selectAllFull = false;
    }
    return this._selectAllFull;
  }

  isSelectAllFull() {
    return this._syncSelectAllFull();
  }

  _clearPendingDragState() {
    this._pendingDragStartText = null;
    this._pendingDragStartRange = null;
    this._pendingDragDrop = null;
    this._pendingDragDelete = null;
    this._pendingDragInsert = null;
    this._pendingDragMove = null;
  }

  _trimUndoStack() {
    while (this._undoStack.length > RAW_UNDO_MAX_ENTRIES) {
      const rem = this._undoStack.shift();
      this._undoBytes = Math.max(0, this._undoBytes - (rem?.bytes || 0));
    }
    while (this._undoBytes > RAW_UNDO_MAX_BYTES && this._undoStack.length > 0) {
      const rem = this._undoStack.shift();
      this._undoBytes = Math.max(0, this._undoBytes - (rem?.bytes || 0));
    }
  }

  _clearPendingBeforeInput() {
    if (this._pendingBeforeInputTimer !== null) {
      clearTimeout(this._pendingBeforeInputTimer);
      this._pendingBeforeInputTimer = null;
    }
    this._pendingBeforeInput = null;
  }

  _setPendingBeforeInput(info) {
    this._clearPendingBeforeInput();
    if (!info) return;
    this._pendingBeforeInput = info;
    this._pendingBeforeInputTimer = setTimeout(() => {
      this._pendingBeforeInputTimer = null;
      this._pendingBeforeInput = null;
    }, 0);
    this._pendingBeforeInputTimer?.unref?.();
  }

  _mapNormOffsetToGlobal(normPos) {
    const arr = this._renderedNormToOrig;
    const base = this._windowed ? this._winStart : 0;
    const maxNorm = Math.max(0, (arr?.length || 1) - 1);
    const clampedNorm = Math.max(0, Math.min(maxNorm, normPos | 0));
    const origRel = arr ? arr[clampedNorm] : clampedNorm;
    return Math.max(0, Math.min(this._fullText.length, base + origRel));
  }

  _getGlobalSelectionRange() {
    const len = this._fullText.length;
    if (this._syncSelectAllFull()) return [0, len];
    const rawA = this.textarea?.selectionStart ?? 0;
    const rawB = this.textarea?.selectionEnd ?? rawA;
    const a = this._mapNormOffsetToGlobal(Math.min(rawA, rawB));
    const b = Math.max(a, this._mapNormOffsetToGlobal(Math.max(rawA, rawB)));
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

  setReadOnly(enabled) {
    const next = Boolean(enabled);
    if (this.readOnly !== next) {
      this._selectAllFull = false;
      this._clearPendingBeforeInput();
    }
    this.readOnly = next;
    if (this.textarea) {
      this.textarea.readOnly = this.readOnly;
      this.textarea.classList?.toggle?.("is-read-mode", this.readOnly);
    }
  }

  _applyRawEditDirect(globalStart, globalEnd, insertText, diffOverride = null, selOpts = null) {
    if (this.readOnly) {
      this.onReadOnlyBlocked?.();
      return false;
    }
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
    this._clearPendingBeforeInput();
    this._pendingBeforeSelection = null;
    this._managedUndo = true;
    const nextCaret = Math.max(0, Math.min(nextFull.length, globalStart + insertText.length));
    const resolvedAfterStart =
      typeof selOpts?.afterStart === "number"
        ? Math.max(0, Math.min(nextFull.length, selOpts.afterStart))
        : nextCaret;
    const resolvedAfterEnd =
      typeof selOpts?.afterEnd === "number"
        ? Math.max(resolvedAfterStart, Math.min(nextFull.length, selOpts.afterEnd))
        : resolvedAfterStart;
    this._pushUndoOp(diff, {
      breakGroup: true,
      beforeStart: selOpts?.beforeStart ?? globalStart,
      beforeEnd: selOpts?.beforeEnd ?? globalEnd,
      afterStart: resolvedAfterStart,
      afterEnd: resolvedAfterEnd,
    });
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = nextFull.length;
      this._renderWindow(resolvedAfterStart, resolvedAfterEnd);
    } else {
      this.centerOnOffset(
        resolvedAfterStart,
        Math.max(0, resolvedAfterEnd - resolvedAfterStart)
      );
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
      this._pointerDown = true;
      this._selectAllFull = false;
      this._pendingBeforeSelection = null;
      this._clearPendingDragState();
      this._clearPendingBeforeInput();
      this._sealUndoGroup();
    });
    this.textarea.addEventListener("mousemove", (e) => {
      const hasButtons = typeof e?.buttons === "number";
      const primaryHeld = hasButtons ? (e.buttons & 1) !== 0 : this._pointerDown;
      if (hasButtons && !primaryHeld) {
        this._pointerDown = false;
      }
      if (this._selectAllFull && primaryHeld) {
        this._selectAllFull = false;
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("mouseup", () => {
      const wasPointerDown = this._pointerDown;
      this._pointerDown = false;
      if (this._selectAllFull && (wasPointerDown || !this._isSelectAllFullValid())) {
        this._selectAllFull = false;
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("selectionchange", () => {
      this._clearPendingBeforeInput();
      this._syncSelectAllFull();
    });
    this.textarea.addEventListener("select", () => {
      if (this._selectAllFull && !this._isSelectAllFullValid()) {
        this._selectAllFull = false;
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("blur", () => {
      this._pointerDown = false;
      this._selectAllFull = false;
      this._pendingBeforeSelection = null;
      this._clearPendingDragState();
      this._clearPendingBeforeInput();
      this._sealUndoGroup();
    });
    this.textarea.addEventListener("dragstart", () => {
      const sel = this.getSelectedText();
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      this._pendingDragStartText = sel ? normalizeRawLf(sel) : null;
      this._pendingDragStartRange = gEnd > gStart ? [gStart, gEnd] : null;
      this._pendingDragDrop = null;
      this._pendingDragDelete = null;
      this._pendingDragInsert = null;
      this._pendingDragMove = null;
    });
    this.textarea.addEventListener("dragend", () => {
      this._clearPendingDragState();
    });
    this.textarea.addEventListener("copy", (e) => {
      if (this._syncSelectAllFull()) {
        e.preventDefault();
        e.clipboardData?.setData?.("text/plain", this._fullText);
      }
    });
    this.textarea.addEventListener("cut", (e) => {
      if (this.readOnly) {
        this._clearPendingBeforeInput();
        e.preventDefault();
        this.onReadOnlyBlocked?.();
        return;
      }
      this._clearPendingDragState();
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      if (gEnd <= gStart) return;
      const plan = this._preflightRawReplacement(gStart, gEnd, "");
      if (plan) {
        this._clearPendingDragState();
        this._clearPendingBeforeInput();
        e.preventDefault();
        e.stopPropagation?.();
        this._runGuardedOversizedRawEdit(plan, { isCut: true, action: "cut_text" });
        return;
      }
      if (!this._syncSelectAllFull()) return;
      if (this.onGuardReject && this.onGuardReject() === true) {
        this._clearPendingBeforeInput();
        return;
      }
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
      this._clearPendingBeforeInput();
      this._managedUndo = true;
      this._pendingBeforeSelection = null;
      this._pushUndoOp(
        { start: 0, removed: oldGlobal, inserted: "" },
        { breakGroup: true, beforeStart: 0, beforeEnd: oldGlobal.length, afterStart: 0, afterEnd: 0 }
      );
      this._revision += 1;
      this._renderWindow(0, 0);
      this.onChange?.();
    });
    this.textarea.addEventListener("drop", (e) => {
      if (this.readOnly) {
        this._clearPendingBeforeInput();
        e.preventDefault();
        this.onReadOnlyBlocked?.();
        return;
      }
      this._sealUndoGroup();
      this._nextInputBreaksUndo = true;
      this._pendingDragMove = null;
      this._pendingDragDelete = null;
      this._pendingDragInsert = null;
      const isFullReplace = this._syncSelectAllFull();
      const rawDrop = e.dataTransfer?.getData?.("text/plain");
      this._pendingDragDrop = {
        revision: this._revision,
        text: typeof rawDrop === "string" ? normalizeRawLf(rawDrop) : null,
      };
      if (typeof rawDrop === "string") {
        const [gStart, gEnd] = this._getGlobalSelectionRange();
        const dropped = applyPreferredEol(rawDrop, this._fullText, gStart);
        const plan = this._preflightRawReplacement(gStart, gEnd, dropped);
        if (plan) {
          this._clearPendingBeforeInput();
          e.preventDefault();
          e.stopPropagation?.();
          this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
          return;
        }
      }
      if (isFullReplace && !e?.defaultPrevented) {
        this._setPendingBeforeInput({
          revision: this._revision,
          normLen: this._renderedNormText.length,
          fullReplace: true,
          inputType: "insertFromDrop",
          expectedNormText: typeof rawDrop === "string" ? normalizeRawLf(rawDrop) : null,
          event: e,
        });
      } else {
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("paste", (e) => {
      if (this.readOnly) {
        this._clearPendingBeforeInput();
        e.preventDefault();
        this.onReadOnlyBlocked?.();
        return;
      }
      this._sealUndoGroup();
      this._nextInputBreaksUndo = true;
      this._clearPendingDragState();
      const isFullReplace = this._syncSelectAllFull();
      const rawClip = e.clipboardData?.getData?.("text/plain");
      if (typeof rawClip !== "string") {
        if (isFullReplace && !e?.defaultPrevented) {
          this._setPendingBeforeInput({
            revision: this._revision,
            normLen: this._renderedNormText.length,
            fullReplace: true,
            inputType: "insertFromPaste",
            expectedNormText: null,
            event: e,
          });
        } else {
          this._clearPendingBeforeInput();
        }
        return;
      }
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      const pasted = applyPreferredEol(rawClip, this._fullText, gStart);
      const plan = this._preflightRawReplacement(gStart, gEnd, pasted);
      if (plan) {
        this._clearPendingDragState();
        this._clearPendingBeforeInput();
        e.preventDefault();
        e.stopPropagation?.();
        this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
        return;
      }
      if (isFullReplace && !e?.defaultPrevented) {
        this._setPendingBeforeInput({
          revision: this._revision,
          normLen: this._renderedNormText.length,
          fullReplace: true,
          inputType: "insertFromPaste",
          expectedNormText: normalizeRawLf(rawClip),
          event: e,
        });
      } else {
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("beforeinput", (e) => {
      if (this.readOnly) {
        this._clearPendingBeforeInput();
        e.preventDefault();
        this.onReadOnlyBlocked?.();
        return;
      }
      if (e?.isComposing || this._isComposing) return;
      const inputType = String(e?.inputType || "");
      if (inputType === "historyUndo" || inputType === "historyRedo") {
        this._clearPendingBeforeInput();
        if (this._usesManagedUndo()) {
          e.preventDefault();
          this._selectAllFull = false;
          if (inputType === "historyUndo") this.undo();
          else this.redo();
        }
        return;
      }
      const isFullReplace = this._syncSelectAllFull();
      if (
        !inputType.startsWith("delete") &&
        inputType !== "insertText" &&
        inputType !== "insertReplacementText" &&
        inputType !== "insertLineBreak" &&
        inputType !== "insertParagraph" &&
        inputType !== "insertFromPaste" &&
        inputType !== "insertFromDrop"
      ) {
        if (isFullReplace && !e?.defaultPrevented) {
          this._setPendingBeforeInput({
            revision: this._revision,
            normLen: this._renderedNormText.length,
            fullReplace: true,
            inputType,
            expectedNormText: null,
            event: e,
          });
        } else {
          this._clearPendingBeforeInput();
        }
        return;
      }
      if (
        inputType === "insertFromPaste" ||
        inputType === "insertFromDrop" ||
        inputType === "deleteByCut" ||
        inputType === "deleteByDrag" ||
        inputType === "insertLineBreak" ||
        inputType === "insertParagraph"
      ) {
        this._sealUndoGroup();
        this._nextInputBreaksUndo = true;
      }
      if (inputType === "deleteByDrag") {
        const sel = this.getSelectedText();
        const [dgStart, dgEnd] = this._getGlobalSelectionRange();
        this._pendingDragDelete = {
          revision: this._revision,
          text: sel ? normalizeRawLf(sel) : this._pendingDragStartText,
          range: dgEnd > dgStart ? [dgStart, dgEnd] : this._pendingDragStartRange,
        };
      } else if (inputType === "insertFromDrop") {
        const rawPayload = getEventPlainText(e);
        this._pendingDragInsert = {
          revision: this._revision,
          text: rawPayload !== null ? normalizeRawLf(rawPayload) : null,
        };
      }
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      this._pendingBeforeSelection = {
        revision: this._revision,
        start: gStart,
        end: gEnd,
        inputType,
      };
      let insertText = "";
      let expectedNormText = null;
      if (inputType.startsWith("delete")) {
        expectedNormText = "";
      } else if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
        insertText = applyPreferredEol("\n", this._fullText, gStart);
        expectedNormText = "\n";
      } else if (inputType === "insertFromPaste" || inputType === "insertFromDrop") {
        const rawPayload = getEventPlainText(e);
        if (rawPayload !== null) {
          insertText = applyPreferredEol(rawPayload, this._fullText, gStart);
          expectedNormText = normalizeRawLf(rawPayload);
        } else if (
          this._pendingBeforeInput &&
          this._pendingBeforeInput.revision === this._revision &&
          this._pendingBeforeInput.inputType === inputType &&
          !this._pendingBeforeInput.event?.defaultPrevented
        ) {
          expectedNormText = this._pendingBeforeInput.expectedNormText ?? null;
        }
      } else if (inputType === "insertText" || inputType === "insertReplacementText") {
        if (typeof e.data === "string") {
          insertText = applyPreferredEol(e.data, this._fullText, gStart);
          expectedNormText = normalizeRawLf(e.data);
        }
      }
      const plan = this._preflightRawReplacement(gStart, gEnd, insertText);
      if (plan) {
        this._clearPendingDragState();
        this._clearPendingBeforeInput();
        e.preventDefault();
        e.stopPropagation?.();
        const isCut = inputType === "deleteByCut";
        const action = isCut
          ? "cut_text"
          : inputType.startsWith("delete")
            ? "delete_text"
            : "replace_text";
        this._runGuardedOversizedRawEdit(plan, { isCut, action });
        return;
      }
      if (isFullReplace && !e?.defaultPrevented) {
        this._setPendingBeforeInput({
          revision: this._revision,
          normLen: this._renderedNormText.length,
          fullReplace: true,
          inputType,
          expectedNormText,
          event: e,
        });
      } else {
        this._clearPendingBeforeInput();
      }
    });
    this.textarea.addEventListener("compositionstart", () => {
      if (this.readOnly) {
        this.onReadOnlyBlocked?.();
        return;
      }
      this._clearPendingBeforeInput();
      this._clearPendingDragState();
      this._isComposing = true;
      const beforeSelectAllFull = this._syncSelectAllFull();
      const [gStart, gEnd] = this._getGlobalSelectionRange();
      this._composeSession = {
        beforeWinText: this._renderedNormText,
        beforeNormToOrig: this._renderedNormToOrig,
        beforeWinStart: this._winStart,
        beforeWinEnd: this._winEnd,
        beforeSelStart: this.textarea.selectionStart ?? 0,
        beforeSelEnd: this.textarea.selectionEnd ?? 0,
        beforeSelectAllFull,
        globalStart: gStart,
        globalEnd: gEnd,
        beforeFullText: this._fullText,
        beforeRevision: this._revision,
      };
      this._composeStartWinText = this._renderedNormText;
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
        this._renderWindow(
          session.beforeNormToOrig[Math.min(session.beforeSelStart, session.beforeNormToOrig.length - 1)] ?? 0,
          session.beforeNormToOrig[Math.min(session.beforeSelEnd, session.beforeNormToOrig.length - 1)] ?? 0
        );
        return;
      }
      let gStart;
      let gEnd;
      let insertedText;
      let afterStart = null;
      let afterEnd = null;
      if (session.beforeSelectAllFull) {
        gStart = 0;
        gEnd = session.beforeFullText.length;
        insertedText = applyPreferredEol(
          typeof e?.data === "string" ? e.data : (this.textarea?.value ?? ""),
          session.beforeFullText,
          0
        );
      } else {
        const localVal = this.textarea?.value ?? "";
        if (localVal === session.beforeWinText) return;
        const localDiff = diffStrings(session.beforeWinText, localVal);
        if (!localDiff) return;
        const base = this._windowed ? session.beforeWinStart : 0;
        const map = session.beforeNormToOrig;
        const maxMap = Math.max(0, (map?.length || 1) - 1);
        const normData = typeof e?.data === "string" ? normalizeRawLf(e.data) : null;
        if (
          normData !== null &&
          session.beforeWinText.slice(0, session.beforeSelStart) +
            normData +
            session.beforeWinText.slice(session.beforeSelEnd) ===
            localVal
        ) {
          gStart = session.globalStart;
          gEnd = session.globalEnd;
          insertedText = applyPreferredEol(e.data, session.beforeFullText, gStart);
          afterStart = gStart + insertedText.length;
          afterEnd = afterStart;
        } else {
          const origRelStart = map ? map[Math.min(localDiff.start, maxMap)] : localDiff.start;
          const origRelEnd = map
            ? map[Math.min(localDiff.start + localDiff.removed.length, maxMap)]
            : localDiff.start + localDiff.removed.length;
          gStart = base + origRelStart;
          gEnd = base + origRelEnd;
          insertedText = applyPreferredEol(localDiff.inserted, session.beforeFullText, gStart);
          const taSelStart = this.textarea?.selectionStart;
          const taSelEnd = this.textarea?.selectionEnd;
          if (Number.isFinite(taSelStart)) {
            const nextFullLen = session.beforeFullText.length - (gEnd - gStart) + insertedText.length;
            const mapPost = (pos) => {
              const p = Math.max(0, Math.min(localVal.length, pos | 0));
              if (p <= localDiff.start) {
                return Math.max(0, Math.min(nextFullLen, base + (map ? map[Math.min(p, maxMap)] : p)));
              }
              if (p < localDiff.start + localDiff.inserted.length) {
                return Math.max(
                  0,
                  Math.min(
                    nextFullLen,
                    gStart +
                      applyPreferredEol(
                        localDiff.inserted.slice(0, p - localDiff.start),
                        session.beforeFullText,
                        gStart
                      ).length
                  )
                );
              }
              const oldNormIdx = Math.max(0, p - localDiff.inserted.length + localDiff.removed.length);
              const oldGlobalEnd = map ? map[Math.min(oldNormIdx, maxMap)] : oldNormIdx;
              return Math.max(
                0,
                Math.min(nextFullLen, gStart + insertedText.length + (oldGlobalEnd - origRelEnd))
              );
            };
            afterStart = mapPost(taSelStart);
            afterEnd = Number.isFinite(taSelEnd) ? Math.max(afterStart, mapPost(taSelEnd)) : afterStart;
          }
        }
      }
      const plan = this._preflightRawReplacement(gStart, gEnd, insertedText);
      if (plan) {
        this._selectAllFull = false;
        const map = session.beforeNormToOrig;
        this._renderWindow(
          map ? map[Math.min(session.beforeSelStart, map.length - 1)] : session.beforeSelStart,
          map ? map[Math.min(session.beforeSelEnd, map.length - 1)] : session.beforeSelEnd
        );
        this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
        return;
      }
      this._applyRawEditDirect(gStart, gEnd, insertedText, null, {
        beforeStart: session.globalStart,
        beforeEnd: session.globalEnd,
        afterStart,
        afterEnd,
      });
    });
    this.textarea.addEventListener("input", (e) => {
      if (this.readOnly) {
        this._renderWindow();
        this.onReadOnlyBlocked?.();
        return;
      }
      if (
        this._isComposing ||
        e?.isComposing ||
        (this._suppressCompositionInput && e?.inputType === "insertCompositionText")
      ) {
        return;
      }
      this._commitTextareaChange(null, e);
    });
    this.textarea.addEventListener("keydown", (e) => {
      this._clearPendingBeforeInput();
      this._pendingBeforeSelection = null;
      this._clearPendingDragState();
      if (this.readOnly) {
        const mod = e.ctrlKey || e.metaKey;
        const k = String(e.key || "").toLowerCase();
        const isEditMod =
          mod &&
          !e.altKey &&
          ((!e.shiftKey &&
            (k === "z" || k === "y" || k === "x" || k === "v" || k === "b" || k === "i" || k === "d" || k === "e")) ||
            (e.shiftKey && (k === "x" || k === "h")));
        const isEditBare =
          !mod &&
          !e.altKey &&
          (k === "backspace" ||
            k === "delete" ||
            k === "enter" ||
            (e.key && e.key.length === 1));
        if (isEditMod || isEditBare) {
          e.preventDefault();
          this.onReadOnlyBlocked?.();
          return;
        }
        if (this._windowed) {
          if (mod && !e.shiftKey && !e.altKey && k === "a") {
            e.preventDefault();
            this.selectAll();
          } else if (
            this._selectAllFull &&
            !(mod && (k === "c" || k === "a")) &&
            (k.startsWith("arrow") ||
              k === "home" ||
              k === "end" ||
              k === "pageup" ||
              k === "pagedown" ||
              k === "escape")
          ) {
            this._selectAllFull = false;
          }
        }
        return;
      }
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
          const plan = this._preflightRawReplacement(
            gStart,
            gEnd,
            applyPreferredEol("\n", this._fullText, gStart)
          );
          if (plan) {
            e.preventDefault();
            e.stopPropagation?.();
            this._runGuardedOversizedRawEdit(plan, { isCut: false, action: "replace_text" });
            return;
          }
        }
      }
      if (
        key.startsWith("arrow") ||
        key === "home" ||
        key === "end" ||
        key === "pageup" ||
        key === "pagedown" ||
        key === "escape"
      ) {
        this._sealUndoGroup();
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
    start = clampCrLfBoundary(s, clampSurrogateBoundary(s, start, 1), 1);
    end = clampCrLfBoundary(s, clampSurrogateBoundary(s, end, -1), -1);
    if (end < start) end = start;
    return [start, end];
  }

  _ensureNormOffsetVisible(normOffset, prevScrollTop, windowChanged) {
    const ta = this.textarea;
    if (!ta) return;
    const clientHeight = Number(ta.clientHeight) || 0;
    const scrollHeight = Number(ta.scrollHeight) || 0;
    if (clientHeight <= 0 || scrollHeight <= clientHeight) return;

    const text = this._renderedNormText;
    const clamped = Math.max(0, Math.min(text.length, normOffset | 0));
    let caretTop = 0;
    let lineHeight = 22;

    if (
      typeof document !== "undefined" &&
      typeof getComputedStyle === "function" &&
      typeof ta.getBoundingClientRect === "function" &&
      typeof document.createElement === "function"
    ) {
      const style = getComputedStyle(ta);
      let cache = this._scrollMirror;
      if (!cache) {
        const el = document.createElement("div");
        el.style.position = "fixed";
        el.style.top = "-99999px";
        el.style.left = "-99999px";
        el.style.visibility = "hidden";
        el.style.pointerEvents = "none";
        el.style.margin = "0";
        el.style.overflowX = "hidden";
        el.style.overflowY = "scroll";
        el.style.whiteSpace = "pre-wrap";
        el.style.overflowWrap = "break-word";
        const textNode = typeof document.createTextNode === "function" ? document.createTextNode("") : null;
        const marker = document.createElement("span");
        marker.textContent = "\u200b";
        const tailNode = typeof document.createTextNode === "function" ? document.createTextNode("") : null;
        if (textNode && typeof el.appendChild === "function") {
          el.appendChild(textNode);
          el.appendChild(marker);
          if (tailNode) el.appendChild(tailNode);
        }
        cache = { el, textNode, marker, tailNode };
        this._scrollMirror = cache;
      }
      const { el: mirror, textNode, marker, tailNode } = cache;
      const parsedLh = parseFloat(style.lineHeight);
      const parsedFs = parseFloat(style.fontSize);
      lineHeight = Number.isFinite(parsedLh) && parsedLh > 0 ? parsedLh : (parsedFs || 14) * 1.4;
      const dpr = typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1;
      const styleKey = [
        style.width,
        style.boxSizing,
        style.paddingTop,
        style.paddingRight,
        style.paddingBottom,
        style.paddingLeft,
        style.borderLeftWidth,
        style.borderRightWidth,
        style.fontFamily,
        style.fontSize,
        style.fontWeight,
        style.fontStyle,
        style.letterSpacing,
        style.wordSpacing,
        style.lineHeight,
        style.tabSize,
        style.wordBreak,
        style.zoom,
        ta.clientWidth,
        dpr,
      ].join("|");
      let lineCache = this._scrollLineCache;
      if (!lineCache) {
        lineCache = { styleKey: "", map: new Map(), emptyLineH: 0 };
        this._scrollLineCache = lineCache;
      }
      const styleChanged = lineCache.styleKey !== styleKey;
      if (styleChanged || cache.appliedStyleKey !== styleKey) {
        const props = [
          "boxSizing",
          "width",
          "height",
          "fontFamily",
          "fontSize",
          "fontWeight",
          "fontStyle",
          "fontVariant",
          "fontStretch",
          "fontKerning",
          "letterSpacing",
          "wordSpacing",
          "lineHeight",
          "paddingTop",
          "paddingRight",
          "paddingBottom",
          "paddingLeft",
          "borderTopWidth",
          "borderRightWidth",
          "borderBottomWidth",
          "borderLeftWidth",
          "borderTopStyle",
          "borderRightStyle",
          "borderBottomStyle",
          "borderLeftStyle",
          "tabSize",
          "textIndent",
          "textRendering",
          "wordBreak",
          "direction",
          "scrollbarGutter",
        ];
        for (const p of props) {
          if (style[p] !== undefined) mirror.style[p] = style[p];
        }
        mirror.style.position = "fixed";
        mirror.style.top = "-99999px";
        mirror.style.left = "-99999px";
        mirror.style.visibility = "hidden";
        mirror.style.pointerEvents = "none";
        mirror.style.margin = "0";
        mirror.style.overflowX = "hidden";
        mirror.style.overflowY = "scroll";
        mirror.style.whiteSpace =
          style.whiteSpace && style.whiteSpace !== "normal" ? style.whiteSpace : "pre-wrap";
        mirror.style.overflowWrap =
          style.overflowWrap && style.overflowWrap !== "normal" ? style.overflowWrap : "break-word";
        mirror.style.zoom =
          style.zoom && style.zoom !== "normal" ? String(style.zoom) : "1";
        // Match border-box vs content-box scrollbar accounting even when computed width lacks it.
        if (!style.width || !style.boxSizing) {
          const padLeft = parseFloat(style.paddingLeft) || 0;
          const padRight = parseFloat(style.paddingRight) || 0;
          const clientWidth = Number(ta.clientWidth) || 0;
          if (clientWidth > 0) {
            mirror.style.boxSizing = "content-box";
            mirror.style.borderTopWidth = "0";
            mirror.style.borderRightWidth = "0";
            mirror.style.borderBottomWidth = "0";
            mirror.style.borderLeftWidth = "0";
            mirror.style.width = `${Math.max(0, clientWidth - padLeft - padRight)}px`;
          }
        }
        cache.appliedStyleKey = styleKey;
      }
      if (styleChanged) {
        lineCache.styleKey = styleKey;
        lineCache.map.clear();
        lineCache.emptyLineH = 0;
      } else if (lineCache.map.size > 4096) {
        lineCache.map.clear();
      }
      let tailText = "";
      if (tailNode && clamped < text.length) {
        let wordEnd = clamped;
        const limit = Math.min(text.length, clamped + 64);
        while (wordEnd < limit) {
          const ch = text.charCodeAt(wordEnd);
          if (ch === 32 || ch === 9 || ch === 10 || ch === 13) break;
          wordEnd += 1;
        }
        if (wordEnd > clamped) tailText = text.slice(clamped, wordEnd);
      }
      const zoomScale = parseFloat(mirror.style.zoom) || 1;
      const canBatchMeasure =
        typeof mirror.getBoundingClientRect === "function" &&
        typeof document.body?.appendChild === "function" &&
        typeof document.body?.removeChild === "function" &&
        typeof mirror.appendChild === "function";
      let usedCachePath = false;
      if (canBatchMeasure) {
        const lineStart = clamped > 0 ? text.lastIndexOf("\n", clamped - 1) + 1 : 0;
        const prevLines = lineStart > 0 ? text.slice(0, lineStart - 1).split("\n") : [];
        let needEmptyProbe = false;
        const uncachedSet = new Set();
        const uncachedLines = [];
        for (let i = 0; i < prevLines.length; i += 1) {
          const ln = prevLines[i];
          if (ln.length === 0) {
            if (lineCache.emptyLineH <= 0) needEmptyProbe = true;
          } else if (!lineCache.map.has(ln) && !uncachedSet.has(ln)) {
            uncachedSet.add(ln);
            uncachedLines.push(ln);
          }
        }
        const needActive = clamped > lineStart;
        let layoutValid = true;
        let intraTop = 0;
        if (needEmptyProbe || uncachedLines.length > 0 || needActive) {
          mirror.textContent = "";
          let emptyEl = null;
          if (needEmptyProbe) {
            emptyEl = document.createElement("div");
            emptyEl.style.margin = "0";
            emptyEl.style.padding = "0";
            emptyEl.style.border = "0";
            emptyEl.textContent = "\u200b";
            mirror.appendChild(emptyEl);
          }
          const lineEls = [];
          for (let i = 0; i < uncachedLines.length; i += 1) {
            const d = document.createElement("div");
            d.style.margin = "0";
            d.style.padding = "0";
            d.style.border = "0";
            d.textContent = uncachedLines[i];
            mirror.appendChild(d);
            lineEls.push(d);
          }
          let activeEl = null;
          if (needActive) {
            activeEl = document.createElement("div");
            activeEl.style.margin = "0";
            activeEl.style.padding = "0";
            activeEl.style.border = "0";
            activeEl.style.position = "relative";
            if (textNode) {
              textNode.nodeValue = text.slice(lineStart, clamped);
              activeEl.appendChild(textNode);
              activeEl.appendChild(marker);
              if (tailNode) {
                tailNode.nodeValue = tailText;
                activeEl.appendChild(tailNode);
              }
            } else {
              activeEl.textContent = text.slice(lineStart, clamped);
              activeEl.appendChild(marker);
            }
            mirror.appendChild(activeEl);
          }
          document.body.appendChild(mirror);
          if (emptyEl) {
            const eh = (emptyEl.getBoundingClientRect?.().height || 0) / zoomScale;
            if (eh > 0) lineCache.emptyLineH = eh;
            else layoutValid = false;
          }
          for (let i = 0; i < lineEls.length; i += 1) {
            const h = (lineEls[i].getBoundingClientRect?.().height || 0) / zoomScale;
            if (h > 0) lineCache.map.set(uncachedLines[i], h);
            else layoutValid = false;
          }
          if (needActive) {
            intraTop = marker.offsetTop || 0;
          }
          if (textNode) textNode.nodeValue = "";
          if (tailNode) tailNode.nodeValue = "";
          mirror.textContent = "";
          document.body.removeChild(mirror);
        }
        if (layoutValid) {
          const padTop = parseFloat(style.paddingTop) || 0;
          let sum = padTop + intraTop;
          for (let i = 0; i < prevLines.length; i += 1) {
            const ln = prevLines[i];
            if (ln.length === 0) {
              sum += lineCache.emptyLineH;
            } else {
              const h = lineCache.map.get(ln);
              if (!h) {
                layoutValid = false;
                break;
              }
              sum += h;
            }
          }
          if (layoutValid) {
            caretTop = sum;
            usedCachePath = true;
          }
        }
      }
      if (!usedCachePath) {
        mirror.textContent = "";
        if (textNode) {
          textNode.nodeValue = text.slice(0, clamped);
          mirror.appendChild?.(textNode);
          mirror.appendChild?.(marker);
          if (tailNode) {
            tailNode.nodeValue = tailText;
            mirror.appendChild?.(tailNode);
          }
          document.body?.appendChild?.(mirror);
        } else {
          mirror.textContent = text.slice(0, clamped);
          mirror.appendChild?.(marker);
          document.body?.appendChild?.(mirror);
        }
        caretTop = marker.offsetTop || 0;
        if (textNode) textNode.nodeValue = "";
        if (tailNode) tailNode.nodeValue = "";
        document.body?.removeChild?.(mirror);
      }
    } else {
      let lineIdx = 0;
      for (let i = 0; i < clamped; i += 1) {
        if (text.charCodeAt(i) === 10) lineIdx += 1;
      }
      let totalLines = lineIdx + 1;
      for (let i = clamped; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) totalLines += 1;
      }
      const paddingTop = Number(ta.paddingTop) || 0;
      const explicitLh = Number(ta.lineHeight) || 0;
      lineHeight = explicitLh > 0 ? explicitLh : Math.max(12, scrollHeight / Math.max(1, totalLines));
      caretTop = paddingTop + lineIdx * lineHeight;
    }

    const caretBottom = caretTop + lineHeight;
    if (!windowChanged && caretTop >= prevScrollTop && caretBottom <= prevScrollTop + clientHeight) {
      ta.scrollTop = prevScrollTop;
      return;
    }
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    ta.scrollTop = Math.max(
      0,
      Math.min(maxScroll, Math.round(caretTop - clientHeight / 2 + lineHeight / 2))
    );
  }

  _renderWindow(focusStart = null, focusEnd = null, { scrollIntoView = false, windowChanged = false } = {}) {
    if (!this.textarea) return;
    const prevScrollTop = Number(this.textarea.scrollTop) || 0;
    const origSlice = this._windowed ? this._fullText.slice(this._winStart, this._winEnd) : this._fullText;
    const { normText, normToOrig } = buildNormalizedRawView(origSlice);
    this._renderedNormText = normText;
    this._renderedNormToOrig = normToOrig;
    if (this.textarea.value !== normText) {
      this.textarea.value = normText;
    }
    let normCaretA = null;
    if (typeof focusStart === "number") {
      const aOrig = Math.max(0, Math.min(origSlice.length, focusStart));
      const bOrig = Math.max(aOrig, Math.min(origSlice.length, focusEnd ?? aOrig));
      const a = origToNormOffset(normToOrig, aOrig);
      const b = Math.max(a, origToNormOffset(normToOrig, bOrig));
      normCaretA = a;
      this.textarea.setSelectionRange?.(a, b);
    }
    if (scrollIntoView && normCaretA !== null) {
      this._ensureNormOffsetVisible(normCaretA, prevScrollTop, windowChanged);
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
    const [prevGlobalStart, prevGlobalEnd] = this._getGlobalSelectionRange();
    this._fullText = next;
    this._rebuildLineIndex();
    this._windowed = this._shouldWindow(next);
    this._selectAllFull = false;
    this._pointerDown = false;
    this._clearPendingBeforeInput();
    this._pendingBeforeSelection = null;
    this._isComposing = false;
    this._composeSession = null;
    this._composeStartWinText = null;
    this._suppressCompositionInput = false;
    this._nextInputBreaksUndo = false;
    this._clearPendingDragState();
    this._findCursor = 0;
    if (resetUndo) {
      this._undoStack = [];
      this._undoBytes = 0;
      this._redoStack = [];
      this._managedUndo = true;
      this._scrollLineCache = null;
    } else if (this._windowed || next.includes("\r")) {
      this._managedUndo = true;
    }
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = next.length;
      this._renderWindow(
        keepSelection ? Math.min(prevGlobalStart, next.length) : null,
        keepSelection ? Math.min(prevGlobalEnd, next.length) : null
      );
    } else {
      const anchor = keepSelection ? Math.min(prevGlobalStart, next.length) : 0;
      [this._winStart, this._winEnd] = this._computeWindowSlice(anchor);
      const localCaret = keepSelection ? Math.max(0, anchor - this._winStart) : null;
      this._renderWindow(localCaret, localCaret);
    }
    if (preserveScroll && this.textarea) this.textarea.scrollTop = wasScroll;
  }

  _pushUndoOp(
    diff,
    {
      breakGroup = false,
      beforeStart = null,
      beforeEnd = null,
      afterStart = null,
      afterEnd = null,
      deleteDir = null,
    } = {}
  ) {
    if (!diff) return false;
    this._managedUndo = true;
    const now = Number(this._now?.() ?? Date.now());
    const hasNewline =
      diff.inserted.includes("\n") ||
      diff.inserted.includes("\r") ||
      diff.removed.includes("\n") ||
      diff.removed.includes("\r");

    let resolvedBeforeStart = beforeStart;
    let resolvedBeforeEnd = beforeEnd;
    if (resolvedBeforeStart === null || resolvedBeforeEnd === null) {
      if (diff.removed.length === 0) {
        resolvedBeforeStart = diff.start;
        resolvedBeforeEnd = diff.start;
      } else if (diff.inserted.length === 0 && deleteDir === "fwd") {
        resolvedBeforeStart = diff.start;
        resolvedBeforeEnd = diff.start;
      } else if (diff.inserted.length === 0 && (deleteDir === "back" || diff.removed.length <= 2)) {
        resolvedBeforeStart = diff.start + diff.removed.length;
        resolvedBeforeEnd = resolvedBeforeStart;
      } else {
        resolvedBeforeStart = diff.start;
        resolvedBeforeEnd = diff.start + diff.removed.length;
      }
    }
    const resolvedAfterStart =
      afterStart !== null ? afterStart : diff.start + diff.inserted.length;
    const resolvedAfterEnd = afterEnd !== null ? afterEnd : resolvedAfterStart;

    const hadSelection = resolvedBeforeEnd > resolvedBeforeStart;
    let groupKind = null;
    if (!breakGroup && !hasNewline && !hadSelection) {
      if (diff.removed.length === 0 && diff.inserted.length > 0 && diff.inserted.length <= 2) {
        groupKind = "insert";
      } else if (diff.inserted.length === 0 && diff.removed.length > 0 && diff.removed.length <= 2) {
        groupKind = deleteDir === "fwd" ? "delete-fwd" : "delete-back";
      }
    }
    this._redoStack = [];

    const prev = this._undoStack[this._undoStack.length - 1];
    if (
      groupKind !== null &&
      prev &&
      !prev.sealed &&
      prev.groupKind === groupKind &&
      now - prev.timestamp <= RAW_UNDO_GROUP_PAUSE_MS
    ) {
      let merged = null;
      if (groupKind === "insert" && diff.start === prev.start + prev.inserted.length) {
        merged = {
          start: prev.start,
          removed: "",
          inserted: prev.inserted + diff.inserted,
          beforeStart: prev.beforeStart,
          beforeEnd: prev.beforeEnd,
          afterStart: resolvedAfterStart,
          afterEnd: resolvedAfterEnd,
          groupKind,
          timestamp: now,
          sealed: false,
        };
      } else if (groupKind === "delete-back" && diff.start + diff.removed.length === prev.start) {
        merged = {
          start: diff.start,
          removed: diff.removed + prev.removed,
          inserted: "",
          beforeStart: prev.beforeStart,
          beforeEnd: prev.beforeEnd,
          afterStart: resolvedAfterStart,
          afterEnd: resolvedAfterEnd,
          groupKind,
          timestamp: now,
          sealed: false,
        };
      } else if (groupKind === "delete-fwd" && diff.start === prev.start) {
        merged = {
          start: prev.start,
          removed: prev.removed + diff.removed,
          inserted: "",
          beforeStart: prev.beforeStart,
          beforeEnd: prev.beforeEnd,
          afterStart: resolvedAfterStart,
          afterEnd: resolvedAfterEnd,
          groupKind,
          timestamp: now,
          sealed: false,
        };
      }
      if (merged) {
        merged.bytes = estimateRawDiffBytes(merged);
        if (merged.bytes <= RAW_UNDO_MAX_BYTES) {
          this._undoBytes = this._undoBytes - (prev.bytes || 0) + merged.bytes;
          this._undoStack[this._undoStack.length - 1] = merged;
          this._trimUndoStack();
          return true;
        }
      }
    }

    const bytes = estimateRawDiffBytes(diff);
    if (bytes > RAW_UNDO_MAX_BYTES) {
      this._undoStack = [];
      this._undoBytes = 0;
      return false;
    }
    this._undoStack.push({
      ...diff,
      beforeStart: resolvedBeforeStart,
      beforeEnd: resolvedBeforeEnd,
      afterStart: resolvedAfterStart,
      afterEnd: resolvedAfterEnd,
      bytes,
      groupKind,
      timestamp: now,
      sealed: groupKind === null,
    });
    this._undoBytes += bytes;
    this._trimUndoStack();
    return true;
  }

  _commitTextareaChange(beforeNormOverride = null, inputEvent = null) {
    const pending = this._pendingBeforeInput;
    const pendingSel = this._pendingBeforeSelection;
    this._pendingBeforeSelection = null;
    this._clearPendingBeforeInput();
    if (this.readOnly) {
      this._renderWindow();
      this.onReadOnlyBlocked?.();
      return;
    }
    if (this.onGuardReject && this.onGuardReject() === true) {
      this._renderWindow();
      return;
    }
    const localVal = this.textarea?.value ?? "";
    const selStart = this.textarea?.selectionStart ?? localVal.length;
    const selEnd = this.textarea?.selectionEnd ?? selStart;
    const oldGlobal = this._fullText;
    const prevNorm = beforeNormOverride !== null ? beforeNormOverride : this._renderedNormText;

    let useFullReplace = false;
    if (this._windowed && this._selectAllFull) {
      const evInputType = String(inputEvent?.inputType || "");
      const pendingTypeMatches =
        !pending?.inputType ||
        !evInputType ||
        pending.inputType === evInputType ||
        (pending.inputType.startsWith("insert") && evInputType.startsWith("insert")) ||
        (pending.inputType.startsWith("delete") && evInputType.startsWith("delete"));
      if (
        pending &&
        pending.fullReplace &&
        !pending.event?.defaultPrevented &&
        pending.revision === this._revision &&
        pending.normLen === prevNorm.length &&
        pendingTypeMatches &&
        selStart === localVal.length &&
        selEnd === localVal.length
      ) {
        const rawData = inputEvent?.data;
        const inputNormData = typeof rawData === "string" ? normalizeRawLf(rawData) : null;
        if (pending.expectedNormText !== null && pending.expectedNormText !== undefined) {
          useFullReplace =
            localVal === pending.expectedNormText &&
            (inputNormData === null || inputNormData === pending.expectedNormText);
        } else if (inputNormData !== null) {
          useFullReplace = localVal === inputNormData;
        } else if (evInputType.startsWith("delete")) {
          useFullReplace = localVal.length === 0;
        } else if (evInputType === "insertLineBreak" || evInputType === "insertParagraph") {
          useFullReplace = localVal === "\n";
        } else {
          const probeDiff = diffStrings(prevNorm, localVal);
          useFullReplace = Boolean(
            probeDiff &&
              probeDiff.start === 0 &&
              probeDiff.removed.length === prevNorm.length
          );
        }
      }
      if (!useFullReplace && prevNorm.length > 0 && localVal !== prevNorm) {
        const caretAtEnd = selStart === localVal.length && selEnd === localVal.length;
        if (caretAtEnd) {
          const rawData = inputEvent?.data;
          if (
            (evInputType === "insertText" ||
              evInputType === "insertReplacementText" ||
              evInputType === "insertFromPaste" ||
              evInputType === "insertFromDrop") &&
            typeof rawData === "string"
          ) {
            const normData = normalizeRawLf(rawData);
            useFullReplace = localVal === normData;
          } else if (evInputType.startsWith("delete")) {
            useFullReplace = localVal.length === 0;
          } else if (evInputType === "insertLineBreak" || evInputType === "insertParagraph") {
            useFullReplace = localVal === "\n";
          } else {
            const probeDiff = diffStrings(prevNorm, localVal);
            useFullReplace = Boolean(
              probeDiff &&
                probeDiff.start === 0 &&
                probeDiff.removed.length === prevNorm.length
            );
          }
        }
      }
      if (!useFullReplace) {
        this._selectAllFull = false;
      }
    }

    if (useFullReplace) {
      const nextFull = applyPreferredEol(localVal, oldGlobal, 0);
      const diff = diffStrings(oldGlobal, nextFull);
      if (!diff) return;
      this._winStart = 0;
      this._winEnd = nextFull.length;
      this._selectAllFull = false;
      this._fullText = nextFull;
      if (diff.removed.includes("\n") || diff.inserted.includes("\n")) {
        this._lineStartsDirty = true;
      }
      this._windowed = this._shouldWindow(nextFull);
      this._managedUndo = true;
      this._nextInputBreaksUndo = false;
      this._revision += 1;
      const tmpView = buildNormalizedRawView(nextFull);
      const gSelStart = tmpView.normToOrig[Math.min(selStart, tmpView.normToOrig.length - 1)] ?? 0;
      const gSelEnd = tmpView.normToOrig[Math.min(selEnd, tmpView.normToOrig.length - 1)] ?? gSelStart;
      this._pushUndoOp(diff, {
        breakGroup: true,
        beforeStart: 0,
        beforeEnd: oldGlobal.length,
        afterStart: gSelStart,
        afterEnd: gSelEnd,
      });
      if (!this._windowed) {
        this._winStart = 0;
        this._winEnd = nextFull.length;
        this._renderWindow(gSelStart, gSelEnd);
      } else {
        this.centerOnOffset(gSelStart, Math.max(0, gSelEnd - gSelStart), { focus: false });
      }
      this.onChange?.();
      return;
    }

    if (localVal === prevNorm) return;
    const localDiff = diffStrings(prevNorm, localVal);
    if (!localDiff) return;

    const map = this._renderedNormToOrig;
    const base = this._windowed ? this._winStart : 0;
    const maxMap = Math.max(0, (map?.length || 1) - 1);
    const origRelStart = map ? map[Math.min(localDiff.start, maxMap)] : localDiff.start;
    const origRelEnd = map
      ? map[Math.min(localDiff.start + localDiff.removed.length, maxMap)]
      : localDiff.start + localDiff.removed.length;
    const globalOrigStart = Math.max(0, Math.min(oldGlobal.length, base + origRelStart));
    const globalOrigEnd = Math.max(globalOrigStart, Math.min(oldGlobal.length, base + origRelEnd));
    const origRemoved = oldGlobal.slice(globalOrigStart, globalOrigEnd);
    const origInserted = applyPreferredEol(localDiff.inserted, oldGlobal, globalOrigStart);
    const diff = {
      start: globalOrigStart,
      removed: origRemoved,
      inserted: origInserted,
    };
    const nextFull = oldGlobal.slice(0, globalOrigStart) + origInserted + oldGlobal.slice(globalOrigEnd);
    const nextWinEnd = this._windowed
      ? Math.max(this._winStart, this._winEnd + (origInserted.length - origRemoved.length))
      : nextFull.length;
    const mapPostEditNormOffset = (pos) => {
      const p = Math.max(0, Math.min(localVal.length, pos | 0));
      if (p <= localDiff.start) {
        return Math.max(0, Math.min(nextFull.length, base + (map ? map[Math.min(p, maxMap)] : p)));
      }
      if (p < localDiff.start + localDiff.inserted.length) {
        return Math.max(
          0,
          Math.min(
            nextFull.length,
            globalOrigStart +
              applyPreferredEol(
                localDiff.inserted.slice(0, p - localDiff.start),
                oldGlobal,
                globalOrigStart
              ).length
          )
        );
      }
      const oldNormIdx = Math.max(0, p - localDiff.inserted.length + localDiff.removed.length);
      const oldRel = map ? map[Math.min(oldNormIdx, maxMap)] : oldNormIdx;
      return Math.max(
        0,
        Math.min(nextFull.length, globalOrigStart + origInserted.length + (oldRel - origRelEnd))
      );
    };
    const globalSelStart = mapPostEditNormOffset(selStart);
    const globalSelEnd =
      selEnd === selStart ? globalSelStart : Math.max(globalSelStart, mapPostEditNormOffset(selEnd));

    const prevRevision = this._revision;
    this._fullText = nextFull;
    if (diff.removed.includes("\n") || diff.inserted.includes("\n")) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(nextFull);
    this._selectAllFull = false;
    this._revision += 1;
    const breakGroup = this._nextInputBreaksUndo;
    this._nextInputBreaksUndo = false;
    const evInputType = String(inputEvent?.inputType || "");
    const pendingDragMove = this._pendingDragMove;
    const pendingDragDrop = this._pendingDragDrop;
    const pendingDragDelete = this._pendingDragDelete;
    const pendingDragInsert = this._pendingDragInsert;
    this._pendingDragMove = null;
    this._pendingDragDelete = null;
    this._pendingDragInsert = null;
    if (evInputType !== "deleteByDrag") {
      this._pendingDragDrop = null;
      this._pendingDragStartText = null;
    }
    if (
      this._windowed ||
      this._managedUndo ||
      this._undoStack.length > 0 ||
      this._redoStack.length > 0 ||
      oldGlobal.includes("\r") ||
      nextFull.includes("\r")
    ) {
      let mergedDrag = false;
      const rawDropText = getEventPlainText(inputEvent);
      const dropText =
        rawDropText !== null
          ? normalizeRawLf(rawDropText)
          : pendingDragInsert && pendingDragInsert.revision === prevRevision
            ? pendingDragInsert.text
            : pendingDragMove?.dropText ?? null;
      const dragTextMatches =
        !pendingDragMove ||
        pendingDragMove.selectedText === null ||
        dropText === null ||
        dropText === pendingDragMove.selectedText;
      if (
        evInputType === "insertFromDrop" &&
        pendingDragMove &&
        pendingDragMove.revision === prevRevision &&
        pendingDragMove.entry &&
        this._undoStack[this._undoStack.length - 1] === pendingDragMove.entry &&
        diff.removed.length === 0 &&
        diff.inserted.length > 0 &&
        normalizeRawLf(diff.inserted).length === pendingDragMove.removedNormLen &&
        dragTextMatches
      ) {
        const delEntry = pendingDragMove.entry;
        const deleteStep = {
          start: delEntry.start,
          removed: delEntry.removed,
          inserted: delEntry.inserted,
        };
        const insertStep = {
          start: diff.start,
          removed: diff.removed,
          inserted: diff.inserted,
        };
        const bytes = estimateRawDiffBytes(deleteStep) + estimateRawDiffBytes(insertStep);
        this._redoStack = [];
        if (bytes > RAW_UNDO_MAX_BYTES) {
          this._undoStack = [];
          this._undoBytes = 0;
        } else {
          this._undoBytes = this._undoBytes - (delEntry.bytes || 0) + bytes;
          const bStart =
            pendingDragMove.beforeStart !== null && pendingDragMove.beforeStart !== undefined
              ? pendingDragMove.beforeStart
              : delEntry.beforeStart;
          const bEnd =
            pendingDragMove.beforeEnd !== null && pendingDragMove.beforeEnd !== undefined
              ? pendingDragMove.beforeEnd
              : delEntry.beforeEnd;
          this._undoStack[this._undoStack.length - 1] = {
            steps: [deleteStep, insertStep],
            beforeStart: bStart,
            beforeEnd: bEnd,
            afterStart: globalSelStart,
            afterEnd: globalSelEnd,
            bytes,
            groupKind: null,
            timestamp: Number(this._now?.() ?? Date.now()),
            sealed: true,
          };
          this._trimUndoStack();
        }
        mergedDrag = true;
      }
      if (!mergedDrag) {
        const useSel = pendingSel && pendingSel.revision === prevRevision;
        const effectiveInputType = evInputType || (useSel ? pendingSel.inputType : "");
        const deleteDir =
          effectiveInputType === "deleteContentForward"
            ? "fwd"
            : effectiveInputType === "deleteContentBackward"
              ? "back"
              : null;
        let undoDiff = diff;
        if (
          useSel &&
          pendingSel.start === pendingSel.end &&
          diff.inserted.length === 0 &&
          diff.removed.length > 0 &&
          deleteDir !== null
        ) {
          const dLen = diff.removed.length;
          const uStart = deleteDir === "fwd" ? pendingSel.start : pendingSel.start - dLen;
          if (uStart >= 0 && uStart + dLen <= oldGlobal.length && uStart !== diff.start) {
            const equivalent =
              uStart < diff.start
                ? oldGlobal.slice(uStart + dLen, diff.start + dLen) === oldGlobal.slice(uStart, diff.start)
                : oldGlobal.slice(diff.start, uStart) === oldGlobal.slice(diff.start + dLen, uStart + dLen);
            if (equivalent) {
              undoDiff = {
                start: uStart,
                removed: oldGlobal.slice(uStart, uStart + dLen),
                inserted: "",
              };
            }
          }
        } else if (
          useSel &&
          pendingSel.start === pendingSel.end &&
          diff.removed.length === 0 &&
          diff.inserted.length > 0 &&
          pendingSel.start !== diff.start
        ) {
          const uStart = pendingSel.start;
          if (uStart >= 0 && uStart <= oldGlobal.length) {
            const equivalent =
              uStart < diff.start
                ? (() => {
                    const mid = oldGlobal.slice(uStart, diff.start);
                    return diff.inserted + mid === mid + diff.inserted;
                  })()
                : (() => {
                    const mid = oldGlobal.slice(diff.start, uStart);
                    return mid + diff.inserted === diff.inserted + mid;
                  })();
            if (equivalent) {
              undoDiff = {
                start: uStart,
                removed: "",
                inserted: diff.inserted,
              };
            }
          }
        }
        this._pushUndoOp(undoDiff, {
          breakGroup: breakGroup || evInputType === "deleteByDrag",
          beforeStart: useSel ? pendingSel.start : null,
          beforeEnd: useSel ? pendingSel.end : null,
          afterStart: globalSelStart,
          afterEnd: globalSelEnd,
          deleteDir,
        });
        if (
          evInputType === "deleteByDrag" &&
          diff.removed.length > 0 &&
          diff.inserted.length === 0 &&
          this._undoStack.length > 0
        ) {
          const delRange =
            pendingDragDelete && pendingDragDelete.revision === prevRevision
              ? pendingDragDelete.range
              : null;
          this._pendingDragMove = {
            revision: this._revision,
            entry: this._undoStack[this._undoStack.length - 1],
            selectedText:
              pendingDragDelete && pendingDragDelete.revision === prevRevision
                ? pendingDragDelete.text
                : null,
            beforeStart: delRange ? delRange[0] : useSel ? pendingSel.start : null,
            beforeEnd: delRange ? delRange[1] : useSel ? pendingSel.end : null,
            dropText:
              pendingDragDrop && pendingDragDrop.revision === prevRevision
                ? pendingDragDrop.text
                : null,
            removedNormLen: normalizeRawLf(diff.removed).length,
          };
        }
        this._pendingDragDrop = null;
        this._pendingDragStartText = null;
        this._pendingDragStartRange = null;
      }
    }

    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = nextFull.length;
      if (this._shouldWindow(oldGlobal)) {
        this._renderWindow(globalSelStart, globalSelEnd);
      } else {
        const nextView = buildNormalizedRawView(nextFull);
        this._renderedNormText = nextView.normText;
        this._renderedNormToOrig = nextView.normToOrig;
        this._syncBar();
      }
    } else {
      this._winEnd = Math.min(nextFull.length, nextWinEnd);
      const needsReslice =
        !this._shouldWindow(oldGlobal) ||
        (localVal.length > RAW_GIANT_LINE_SLICE + 4096 &&
          (() => {
            const center = Math.max(0, Math.min(nextFull.length, globalSelStart));
            const lineSpanEnd = nextFull.indexOf("\n", center);
            const lineSpanStart = nextFull.lastIndexOf("\n", Math.max(0, center - 1)) + 1;
            const curLineLen = (lineSpanEnd === -1 ? nextFull.length : lineSpanEnd) - lineSpanStart;
            const maxSlice = (curLineLen > RAW_GIANT_LINE_SLICE ? RAW_GIANT_LINE_SLICE : RAW_WINDOW_CHARS) + 4096;
            return localVal.length > maxSlice;
          })());
      if (needsReslice) {
        [this._winStart, this._winEnd] = this._computeWindowSlice(globalSelStart);
        this._renderWindow(
          Math.max(0, globalSelStart - this._winStart),
          Math.max(0, globalSelEnd - this._winStart)
        );
      } else {
        const nextSlice = nextFull.slice(this._winStart, this._winEnd);
        const nextView = buildNormalizedRawView(nextSlice);
        this._renderedNormText = nextView.normText;
        this._renderedNormToOrig = nextView.normToOrig;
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
    start = clampCrLfBoundary(s, clampSurrogateBoundary(s, start, -1), -1);
    end = clampCrLfBoundary(s, clampSurrogateBoundary(s, end, 1), 1);
    if (start > boundary) start = clampCrLfBoundary(s, clampSurrogateBoundary(s, boundary, -1), -1);
    if (end <= boundary) end = clampCrLfBoundary(s, clampSurrogateBoundary(s, Math.min(len, boundary + RAW_GIANT_LINE_SLICE), 1), 1);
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
    start = clampCrLfBoundary(s, clampSurrogateBoundary(s, start, -1), -1);
    end = clampCrLfBoundary(s, clampSurrogateBoundary(s, end, 1), 1);
    if (end < boundary) end = clampCrLfBoundary(s, clampSurrogateBoundary(s, boundary, 1), 1);
    if (start >= boundary) start = clampCrLfBoundary(s, clampSurrogateBoundary(s, Math.max(0, boundary - RAW_GIANT_LINE_SLICE), -1), -1);
    if (end < start) start = end;
    return [start, end];
  }

  moveWindow(dir) {
    if (!this._windowed || this._isComposing) return false;
    const next = dir < 0 ? this._computePrevWindow(this._winStart) : this._computeNextWindow(this._winEnd);
    if (!next) return false;
    this._sealUndoGroup();
    this._selectAllFull = false;
    this._clearPendingDragState();
    this._clearPendingBeforeInput();
    [this._winStart, this._winEnd] = next;
    this._renderWindow(0, 0);
    return true;
  }

  centerOnOffset(offset, selectLen = 0, { focus = true, scrollIntoView = false } = {}) {
    this._selectAllFull = false;
    this._clearPendingBeforeInput();
    const total = this._fullText.length;
    const safeOffset = Math.max(0, Math.min(total, offset | 0));
    const safeEnd = Math.max(safeOffset, Math.min(total, safeOffset + Math.max(0, selectLen | 0)));
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = total;
      this._renderWindow(safeOffset, safeEnd, { scrollIntoView, windowChanged: false });
      if (focus !== false) this.textarea?.focus?.();
      return;
    }
    const prevStart = this._winStart;
    const prevEnd = this._winEnd;
    [this._winStart, this._winEnd] = this._computeWindowSlice(safeOffset);
    const windowChanged = this._winStart !== prevStart || this._winEnd !== prevEnd;
    const localStart = Math.max(0, safeOffset - this._winStart);
    const localEnd = Math.min(this._winEnd - this._winStart, localStart + (safeEnd - safeOffset));
    this._renderWindow(localStart, localEnd, { scrollIntoView, windowChanged });
    if (focus !== false) this.textarea?.focus?.();
  }

  selectAll() {
    this._sealUndoGroup();
    this._clearPendingBeforeInput();
    if (this._windowed && this._renderedNormText.length > 0) {
      this._selectAllFull = true;
    }
    this.textarea?.focus?.();
    this.textarea?.setSelectionRange?.(0, this.textarea.value.length);
  }

  getSelectedText() {
    if (this._syncSelectAllFull()) return this._fullText;
    const ta = this.textarea;
    if (!ta) return "";
    const [a, b] = this._getGlobalSelectionRange();
    return b > a ? this._fullText.slice(a, b) : "";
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
    this._sealUndoGroup();
    this.centerOnOffset(idx, q.length, { focus });
    return { offset: idx, length: q.length };
  }

  undo() {
    if (this.readOnly) {
      this.onReadOnlyBlocked?.();
      return false;
    }
    if (!this._undoStack.length) return false;
    this._sealUndoGroup();
    this._managedUndo = true;
    this._clearPendingDragState();
    const op = this._undoStack.pop();
    this._sealUndoGroup();
    this._undoBytes = Math.max(0, this._undoBytes - (op.bytes || 0));
    this._redoStack.push(op);
    this._selectAllFull = false;
    this._clearPendingBeforeInput();
    this._pendingBeforeSelection = null;
    let touchedNewline = false;
    let focusStart = 0;
    let focusLen = 0;
    if (Array.isArray(op.steps)) {
      for (let i = op.steps.length - 1; i >= 0; i -= 1) {
        const s = op.steps[i];
        this._fullText =
          this._fullText.slice(0, s.start) +
          s.removed +
          this._fullText.slice(s.start + s.inserted.length);
        if (s.removed.includes("\n") || s.inserted.includes("\n")) touchedNewline = true;
      }
      if (op.steps.length > 0) {
        focusStart = op.steps[0].start;
        focusLen = op.steps[0].removed.length;
      }
    } else {
      this._fullText =
        this._fullText.slice(0, op.start) +
        op.removed +
        this._fullText.slice(op.start + op.inserted.length);
      touchedNewline = op.removed.includes("\n") || op.inserted.includes("\n");
      focusStart = op.start;
      focusLen = op.removed.length;
    }
    if (typeof op.beforeStart === "number" && typeof op.beforeEnd === "number") {
      focusStart = op.beforeStart;
      focusLen = Math.max(0, op.beforeEnd - op.beforeStart);
    }
    if (touchedNewline) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(this._fullText);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = this._fullText.length;
    }
    this.centerOnOffset(focusStart, focusLen, { scrollIntoView: true });
    this.onChange?.();
    return true;
  }

  redo() {
    if (this.readOnly) {
      this.onReadOnlyBlocked?.();
      return false;
    }
    if (!this._redoStack.length) return false;
    this._sealUndoGroup();
    this._managedUndo = true;
    this._clearPendingDragState();
    const op = this._redoStack.pop();
    this._undoStack.push(op);
    this._sealUndoGroup();
    this._undoBytes += op.bytes || 0;
    this._selectAllFull = false;
    this._clearPendingBeforeInput();
    this._pendingBeforeSelection = null;
    let touchedNewline = false;
    let focusStart = 0;
    let focusLen = 0;
    if (Array.isArray(op.steps)) {
      for (const s of op.steps) {
        this._fullText =
          this._fullText.slice(0, s.start) +
          s.inserted +
          this._fullText.slice(s.start + s.removed.length);
        if (s.removed.includes("\n") || s.inserted.includes("\n")) touchedNewline = true;
      }
      if (op.steps.length > 0) {
        const last = op.steps[op.steps.length - 1];
        focusStart = last.start + last.inserted.length;
      }
    } else {
      this._fullText =
        this._fullText.slice(0, op.start) +
        op.inserted +
        this._fullText.slice(op.start + op.removed.length);
      touchedNewline = op.removed.includes("\n") || op.inserted.includes("\n");
      focusStart = op.start + op.inserted.length;
    }
    if (typeof op.afterStart === "number" && typeof op.afterEnd === "number") {
      focusStart = op.afterStart;
      focusLen = Math.max(0, op.afterEnd - op.afterStart);
    }
    if (touchedNewline) {
      this._lineStartsDirty = true;
    }
    this._windowed = this._shouldWindow(this._fullText);
    this._revision += 1;
    if (!this._windowed) {
      this._winStart = 0;
      this._winEnd = this._fullText.length;
    }
    this.centerOnOffset(focusStart, focusLen, { scrollIntoView: true });
    this.onChange?.();
    return true;
  }
}
