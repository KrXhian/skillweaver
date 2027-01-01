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

import { inlineMarkdownToHtml } from "../inline.js";
import { hydrateMathElements } from "../math.js";
import {
  GIANT_BLOCK_CHAR_THRESHOLD,
  isEditableHtmlUnchanged,
  parseCalloutContent,
} from "./helpers.js";

/**
 * Per-block mutable state shared between editable event handlers.
 * Never share one instance across blocks.
 */
export function createEditableBlockState() {
  return {
    // Set in paste; read and reset in input.
    forceNonCoalesceNextInput: false,
    // Reset in blur; unused elsewhere, kept as-is.
    composeBeforeContent: null,
    // Reset in blur; unused elsewhere, kept as-is.
    composeBeforeSel: null,
    // Set in beforeinput; read and reset in input; reset in paste, compositionstart, blur, beforeinput, and cut.
    pendingGiantEdit: null,
    // Set in beforeinput; read and reset in input; reset in paste, compositionstart, blur, beforeinput, and cut.
    pendingBeforeSel: null,
    // Set in compositionstart; reset in compositionend and blur; read in input, blur, beforeinput, and keydown.
    localComposing: false,
    // Set in compositionstart; read and reset in compositionend and blur.
    composeSession: null,
    // Set in compositionstart; read and reset in compositionend; reset in blur.
    composePendingMarks: null,
    // Set and microtask-reset in compositionend; read in input.
    suppressNextCompositionInput: false,
  };
}

/**
 * Event wiring plus click, focus, and blur handlers for editable block elements.
 */
export const editorEventsMethods = {
  attachEditableHandlers(editable, blockId) {
    const state = createEditableBlockState();
    // Keep this exact attachment order and both separate cut listeners so Read Mode
    // guarding runs before paste/composition and actual cutting runs after beforeinput.
    editable.addEventListener("click", (e) => this._handleEditableClick(e));
    editable.addEventListener("cut", (e) => this._handleEditableCutReadOnlyGuard(e));
    editable.addEventListener("paste", async (e) => {
      await this._handleEditablePaste(editable, blockId, state, e);
    });
    editable.addEventListener("compositionstart", () =>
      this._handleEditableCompositionStart(editable, blockId, state)
    );
    editable.addEventListener("compositionend", (e) =>
      this._handleEditableCompositionEnd(editable, blockId, state, e)
    );
    editable.addEventListener("input", (e) =>
      this._handleEditableInput(editable, blockId, state, e)
    );
    editable.addEventListener("focus", () => this._handleEditableFocus(editable));
    editable.addEventListener("blur", (e) =>
      this._handleEditableBlur(editable, blockId, state, e)
    );
    editable.addEventListener("beforeinput", (e) =>
      this._handleEditableBeforeInput(editable, blockId, state, e)
    );
    editable.addEventListener("cut", (e) =>
      this._handleEditableCut(editable, blockId, state, e)
    );
    editable.addEventListener("keydown", (e) =>
      this._handleEditableKeyDown(editable, blockId, state, e)
    );
  },

  _handleEditableClick(e) {
    const mathSpan = e.target.closest(".sw-inline-math");
    if (mathSpan) {
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly()) return;
      this.openMathPopoverForElement(mathSpan);
      return;
    }
    const linkSpan = e.target.closest(".page-link");
    if (linkSpan) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) return;
      const target = linkSpan.dataset.target;
      if (target) this.onOpenLink(target);
    }
  },

  _handleEditableFocus(editable) {
    const enableSpell = !editable.classList.contains("is-giant-block");
    editable.spellcheck = enableSpell;
    editable.setAttribute("spellcheck", String(enableSpell));
  },

  _handleEditableBlur(editable, blockId, state, e) {
    state.pendingGiantEdit = null;
    state.pendingBeforeSel = null;
    this.resetTypingUndoGroup();
    const isWindowBlur =
      !e?.relatedTarget &&
      (document.activeElement === editable ||
        (typeof document.hasFocus === "function" && !document.hasFocus()));
    if (!isWindowBlur && this._pendingInlineMarks?.editable === editable) {
      this._clearPendingInlineMarks({ syncBar: true });
    }
    const wasComposing = state.localComposing;
    const prevSession = state.composeSession;
    state.localComposing = false;
    state.composeSession = null;
    state.composePendingMarks = null;
    state.composeBeforeContent = null;
    state.composeBeforeSel = null;
    if (this._composingBlockId === blockId) {
      this._isComposing = false;
      this._composingBlockId = null;
    }
    editable.spellcheck = false;
    editable.setAttribute("spellcheck", "false");
    if (this.isRendering || !editable.isConnected) return;
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;
    const cur = this.blocks[idx];
    if (!cur || cur.type === "code" || cur.type === "math" || cur.type === "divider" || cur.type === "table" || cur.type === "image") {
      return;
    }
    if (wasComposing && prevSession) {
      this._renderEditableHtml(editable, cur.content ?? "");
      hydrateMathElements(editable);
      return;
    }
    const gcBlur = editable._swGiantChunks;
    if (gcBlur?.dirty) {
      this._flushGiantChunkContent(editable, cur);
    }
    if (
      gcBlur &&
      !gcBlur.dirty &&
      gcBlur.content === cur.content &&
      cur.content.length > GIANT_BLOCK_CHAR_THRESHOLD &&
      editable.classList.contains("is-giant-block") &&
      editable.childNodes.length === gcBlur.chunks.length &&
      !this._dirtyDomIds.has(blockId)
    ) {
      return;
    }
    const rawMd = this._readBlockContentFromEditable(editable, cur);
    const unchangedGiant =
      rawMd === cur.content &&
      rawMd.length > GIANT_BLOCK_CHAR_THRESHOLD &&
      editable.classList.contains("is-giant-block") &&
      Boolean(editable.querySelector(".sw-giant-chunk"));
    cur.content = rawMd;
    if (isWindowBlur) {
      // Keep the live DOM and caret untouched across window switches so trailing
      // spaces and pending inline formatting survive until the next real blur.
      return;
    }
    if (!unchangedGiant) {
      const callout = cur.type === "quote" ? parseCalloutContent(rawMd) : null;
      const pageLookup = this.getPageLookup();
      const nextHtml = callout
        ? inlineMarkdownToHtml(callout.body, pageLookup, { chunkGiantRuns: false })
        : inlineMarkdownToHtml(rawMd, pageLookup, {
            chunkGiantRuns: typeof rawMd === "string" && rawMd.length > GIANT_BLOCK_CHAR_THRESHOLD,
          });
      if (isEditableHtmlUnchanged(editable, nextHtml)) {
        return;
      }
      this._renderEditableHtml(editable, rawMd, pageLookup, cur);
      hydrateMathElements(editable);
    }
  },
};
