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

import { domToInlineMarkdown } from "../inline.js";
import {
  editableSelectionCoversAll,
  getCaretOffsetInText,
  getTotalTextLength,
} from "./helpers.js";

/**
 * Top-to-bottom keydown dispatcher for editable block elements.
 * Keeps checks in strict priority order; delegates Enter and Backspace to their own modules.
 */
export const editorKeyMethods = {
  _handleEditableKeyDown(editable, blockId, state, e) {
      if (e.isComposing || e.keyCode === 229 || state.localComposing) return;
      if (this.linkAutocomplete.handleKeyDown(e)) return;
      if (this.handleSlashKeyDown(e)) return;

      if (this.hasBlockSelection()) {
        if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          e.stopPropagation();
          this.deleteSelectedBlocks();
          return;
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "x") {
          e.preventDefault();
          e.stopPropagation();
          const firstId = Array.from(this.selectedBlockIds)[0] || blockId;
          this.cutBlocksToClipboard(firstId);
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        if (editable._swGiantChunks?.dirty) this._flushGiantChunkContent(editable);
        const repeat =
          this._selectAllBlockId === blockId && Date.now() - (this._selectAllAt || 0) < 1500;
        if (repeat || editableSelectionCoversAll(editable)) {
          this._selectAllBlockId = null;
          this.selectAllBlocks();
        } else {
          const range = document.createRange();
          range.selectNodeContents(editable);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          this._selectAllBlockId = blockId;
          this._selectAllAt = Date.now();
        }
        return;
      }

      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;
      const block = this.blocks[idx];

      if (
        (e.key === "Backspace" || e.key === "Delete") &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const ov = this.getOversizedEditableEditInfo(editable, block, { insertStr: "" });
        if (ov) {
          e.preventDefault();
          e.stopPropagation();
          this._runOversizedEditableSelectionEdit(idx, blockId, ov, {
            isCut: false,
            action: "delete_text",
          });
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "x") {
        const ov = this.getOversizedEditableEditInfo(editable, block, { insertStr: "" });
        if (ov) {
          e.preventDefault();
          e.stopPropagation();
          this._runOversizedEditableSelectionEdit(idx, blockId, ov, {
            isCut: true,
            action: "cut_text",
          });
          return;
        }
      }

      if (
        e.key === " " &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        block.type === "paragraph" &&
        !this.slashState.active &&
        !this.linkAutocomplete.isOpen() &&
        !this._pendingInlineMarks &&
        this.inlineAi?.hasReadyProfile() &&
        this._spaceInlineAiDismissedId !== block.id &&
        domToInlineMarkdown(editable) === "" &&
        getCaretOffsetInText(editable) === 0
      ) {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed) {
          e.preventDefault();
          this.openInlineAi({ mode: "create", blockId: block.id, trigger: "space" });
          return;
        }
      }
      if (e.key !== " ") {
        this._spaceInlineAiDismissedId = null;
      }

      // Ctrl+B -> Bold
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        this.toggleInlineTag("STRONG");
        return;
      }

      // Ctrl+I -> Italic
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        this.toggleInlineTag("EM");
        return;
      }

      // Ctrl+Shift+X -> Strikethrough
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "x") {
        e.preventDefault();
        this.toggleInlineTag("DEL");
        return;
      }

      // Ctrl+Shift+V -> Paste plain text without multi-block Markdown parsing
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
        this._pastePlainNext = true;
        if (this._pastePlainTimer) clearTimeout(this._pastePlainTimer);
        this._pastePlainTimer = setTimeout(() => {
          this._pastePlainNext = false;
          this._pastePlainTimer = null;
        }, 400);
        return;
      }

      // Ctrl+E -> Inline Code (Ctrl+` / Ctrl+~ is reserved for integrated terminal)
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        this.toggleInlineTag("CODE");
        return;
      }

      // Tab / Shift+Tab -> Nested list indent/unindent, or heading outdent/re-indent
      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (this.readOnly) return;
        if (block.type !== "heading") {
          const isListBlock =
            block.type === "bullet_list" ||
            block.type === "numbered_list" ||
            block.type === "todo";
          if (e.shiftKey) {
            if (isListBlock && (Number(block.indent) || 0) > 0) {
              e.preventDefault();
              const caretOffset = getCaretOffsetInText(editable);
              this.withBlockUndo(block.id, () => {
                const nextIndent = Math.max(0, (Number(block.indent) || 0) - 2);
                if (nextIndent > 0) block.indent = nextIndent;
                else delete block.indent;
              });
              this.render(block.id, "offset", caretOffset);
              this.onDirty();
              return;
            }
            const { depths } = this.computeVisibility();
            if (depths[idx] > 0) {
              e.preventDefault();
              const caretOffset = getCaretOffsetInText(editable);
              this.withBlockUndo(block.id, () => {
                block.outdent = (block.outdent || 0) + 1;
              });
              this.render(block.id, "offset", caretOffset);
              this.onDirty();
              this.onCollapseChange(this.getCollapsedIndices());
              return;
            }
          } else if ((block.outdent || 0) > 0) {
            e.preventDefault();
            const caretOffset = getCaretOffsetInText(editable);
            this.withBlockUndo(block.id, () => {
              if (block.outdent > 1) block.outdent -= 1;
              else delete block.outdent;
            });
            this.render(block.id, "offset", caretOffset);
            this.onDirty();
            this.onCollapseChange(this.getCollapsedIndices());
            return;
          } else if (isListBlock && idx > 0) {
            e.preventDefault();
            const caretOffset = getCaretOffsetInText(editable);
            this.withBlockUndo(block.id, () => {
              block.indent = Math.min(12, (Number(block.indent) || 0) + 2);
            });
            this.render(block.id, "offset", caretOffset);
            this.onDirty();
            return;
          }
        }
      }

      // Enter key
      if (e.key === "Enter") {
        this._handleEditableEnterKey(editable, blockId, idx, block, e);
        return;
      }

      // Backspace at start or right after a .page-link pill
      if (e.key === "Backspace") {
        this._handleEditableBackspaceKey(editable, idx, block, e);
        return;
      }

      // ArrowUp / ArrowDown across visible blocks
      if (e.key === "ArrowUp" && !e.shiftKey) {
        const offset = getCaretOffsetInText(editable);
        if (offset === 0) {
          const prev = this.findPreviousVisibleBlock(idx);
          if (prev) {
            e.preventDefault();
            this.focusBlock(prev.id, "end");
          }
        }
      } else if (e.key === "ArrowDown" && !e.shiftKey) {
        const offset = getCaretOffsetInText(editable);
        const total = getTotalTextLength(editable);
        if (offset >= total) {
          const next = this.findNextVisibleBlock(idx);
          if (next) {
            e.preventDefault();
            this.focusBlock(next.id, "start");
          }
        }
      }
  },
};
