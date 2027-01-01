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

import { hydrateMathElements } from "../math.js";
import {
  captureEditableSelectionSnapshot,
  createRangeAtCharOffsets,
  getCaretOffsetInText,
  MAX_HISTORY_BYTES,
  setCaretAtCharOffset,
} from "./helpers.js";

/**
 * IME and composed-text handlers for editable block elements.
 */
export const editorCompositionMethods = {
  _handleEditableCompositionStart(editable, blockId, state) {
    if (this.readOnly) {
      this._guardReadOnly();
      return;
    }
    if (this._caretRevealRaf !== null || this._caretRevealCleanup) this._cancelPendingCaretReveal();
    state.pendingGiantEdit = null;
    state.pendingBeforeSel = null;
    if (editable._swGiantChunks?.dirty) this._flushGiantChunkContent(editable);
    if (this._pendingInlineMarks?.editable === editable) {
      state.composePendingMarks = {
        marks: { ...this._pendingInlineMarks.marks },
        startOffset: getCaretOffsetInText(editable),
      };
      this._pendingInlineMarks = null;
    } else {
      state.composePendingMarks = null;
    }
    state.localComposing = true;
    this._isComposing = true;
    this._composingBlockId = blockId;
    this.resetTypingUndoGroup();
    const idx = this.indexOfBlockId(blockId);
    const blk = idx !== -1 ? this.blocks[idx] : null;
    state.composeSession = blk
      ? {
          beforeContent: String(blk.content ?? ""),
          beforeSel: this.captureSelState(),
          docGen: this.docGen,
          docRev: this._docRevision || 0,
          docCtx: this.getDocContext?.() || null,
          startSnap: captureEditableSelectionSnapshot(editable, blk, {
            insertStr: "",
            pageLookup: this.getPageLookup(),
          }),
        }
      : null;
  },

  _handleEditableCompositionEnd(editable, blockId, state, e) {
    state.localComposing = false;
    this._isComposing = false;
    this._composingBlockId = null;
    // Ignore the trailing insertCompositionText input event browsers may fire right after compositionend.
    state.suppressNextCompositionInput = true;
    Promise.resolve().then(() => {
      state.suppressNextCompositionInput = false;
    });
    const session = state.composeSession;
    state.composeSession = null;
    const pendingMarksForCompose = state.composePendingMarks;
    state.composePendingMarks = null;
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;
    const block = this.blocks[idx];
    if (
      session &&
      (this.docGen !== session.docGen ||
        (this._docRevision || 0) !== session.docRev ||
        String(block.content ?? "") !== session.beforeContent)
    ) {
      this._renderEditableHtml(editable, block.content ?? "");
      hydrateMathElements(editable);
      return;
    }
    const prevVal = session ? session.beforeContent : String(block.content ?? "");
    if (typeof e?.data === "string" && e.data.length === 0) {
      this._renderEditableHtml(editable, prevVal);
      hydrateMathElements(editable);
      setCaretAtCharOffset(editable, session?.startSnap?.caretStartOffset ?? 0, true);
      this.syncFormatBarState();
      return;
    }
    if (pendingMarksForCompose && typeof e?.data === "string" && e.data.length > 0) {
      const endOffset = pendingMarksForCompose.startOffset + e.data.length;
      const committedRange = createRangeAtCharOffsets(
        editable,
        pendingMarksForCompose.startOffset,
        endOffset
      );
      if (committedRange) {
        this._applyingPendingMarks = true;
        try {
          this._applyTargetMarksToRange(editable, committedRange, pendingMarksForCompose.marks);
        } finally {
          this._applyingPendingMarks = false;
        }
      }
    }
    const nextVal = this._readBlockContentFromEditable(editable, block);
    if (nextVal === prevVal) return;
    const caretAfterOffset = getCaretOffsetInText(editable);
    const estimatedBytes = this.estimateTextReplacementUndoBytes(prevVal, nextVal);
    if (estimatedBytes > MAX_HISTORY_BYTES) {
      this._renderEditableHtml(editable, prevVal);
      hydrateMathElements(editable);
      const info = {
        estimatedBytes,
        snap: {
          coversAll: Boolean(session?.startSnap?.coversAll),
          expectedBlockContent: prevVal,
          liveContent: prevVal,
          beforeMd: session?.startSnap?.beforeMd ?? "",
          selectedMd: session?.startSnap?.selectedMd ?? prevVal,
          afterMd: session?.startSnap?.afterMd ?? "",
          nextContent: nextVal,
          caretStartOffset: session?.startSnap?.caretStartOffset ?? 0,
          caretAfterOffset,
        },
        docGen: session ? session.docGen : this.docGen,
        docRevision: session ? session.docRev : (this._docRevision || 0),
        docCtx: session ? session.docCtx : (this.getDocContext?.() || null),
      };
      this._runOversizedEditableSelectionEdit(idx, blockId, info, {
        isCut: false,
        action: "replace_text",
      });
      return;
    }
    block.content = nextVal;
    this._syncGiantBlockClass(editable, nextVal);
    this.recordTextUndo(blockId, "content", prevVal, nextVal, {
      coalesce: false,
      beforeSel: session?.beforeSel || null,
    });
    this.onDirty("auto", {
      blockId,
      structural: false,
      headingChanged: block.type === "heading",
    });
    this.syncFormatBarState();
  },
};
