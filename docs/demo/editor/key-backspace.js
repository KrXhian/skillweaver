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

import { domToInlineMarkdown, isValidColorName } from "../inline.js";
import {
  cloneBlock,
  getCaretOffsetInText,
  getTotalTextLength,
  joinCalloutContent,
  parseCalloutContent,
  stripBlockText,
} from "./helpers.js";

/**
 * Backspace key handler for editable block elements (page-link deletion, block unwrap, merge).
 */
export const editorKeyBackspaceMethods = {
  _handleEditableBackspaceKey(editable, idx, block, e) {
    const sel = window.getSelection();
    if (sel && sel.isCollapsed && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      // Delete preceding .page-link pill cleanly
      if (
        range.startContainer.nodeType === Node.TEXT_NODE &&
        range.startOffset === 0 &&
        range.startContainer.previousSibling?.classList?.contains("page-link")
      ) {
        e.preventDefault();
        this.withBlockUndo(block.id, () => {
          range.startContainer.previousSibling.remove();
          this.blocks[idx].content = this._readBlockContentFromEditable(editable, this.blocks[idx]);
        });
        this.onDirty();
        return;
      }
      if (range.startContainer === editable && range.startOffset > 0) {
        const prevChild = editable.childNodes[range.startOffset - 1];
        if (prevChild?.classList?.contains("page-link")) {
          e.preventDefault();
          this.withBlockUndo(block.id, () => {
            prevChild.remove();
            this.blocks[idx].content = this._readBlockContentFromEditable(editable, this.blocks[idx]);
          });
          this.onDirty();
          return;
        }
      }
    }

    const offset = getCaretOffsetInText(editable);
    if (offset === 0 && sel?.isCollapsed) {
      const calloutBk = block.type === "quote" ? parseCalloutContent(block.content) : null;
      if (calloutBk) {
        e.preventDefault();
        this.withBlockUndo(block.id, () => {
          const plainQuote = {
            id: block.id,
            type: "quote",
            content: domToInlineMarkdown(editable),
          };
          if (isValidColorName(block.color)) plainQuote.color = block.color;
          if (isValidColorName(block.bg)) plainQuote.bg = block.bg;
          if (block.block_id) plainQuote.block_id = block.block_id;
          if (block.outdent > 0) plainQuote.outdent = block.outdent;
          this.blocks[idx] = plainQuote;
        });
        this.render(block.id, "start");
        this.onDirty();
        return;
      }
      if (
        block.type === "heading" ||
        block.type === "bullet_list" ||
        block.type === "numbered_list" ||
        block.type === "todo" ||
        block.type === "quote"
      ) {
        e.preventDefault();
        this.withBlockUndo(block.id, () => {
          this.collapsedIds.delete(block.id);
          const nextPara = {
            id: block.id,
            type: "paragraph",
            content: domToInlineMarkdown(editable),
          };
          if (isValidColorName(block.color)) nextPara.color = block.color;
          if (isValidColorName(block.bg)) nextPara.bg = block.bg;
          if (block.type !== "heading" && block.outdent > 0) nextPara.outdent = block.outdent;
          this.blocks[idx] = nextPara;
        });
        this.render(block.id, "start");
        this.onDirty();
        this.onCollapseChange(this.getCollapsedIndices());
        return;
      }

      if (block.type === "paragraph" && domToInlineMarkdown(editable) === "") {
        const { depths } = this.computeVisibility();
        if (depths[idx] > 0) {
          e.preventDefault();
          this.withBlockUndo(block.id, () => {
            block.outdent = (block.outdent || 0) + 1;
          });
          this.render(block.id, "start");
          this.onDirty();
          this.onCollapseChange(this.getCollapsedIndices());
          return;
        }
      }

      const prev = this.findPreviousVisibleBlock(idx);
      if (prev) {
        e.preventDefault();
        if (
          prev.type === "code" ||
          prev.type === "image" ||
          prev.type === "table" ||
          prev.type === "divider"
        ) {
          if (domToInlineMarkdown(editable) === "" && this.blocks.length > 1) {
            this.withSpliceUndo(idx, 1, () => {
              this.blocks.splice(idx, 1);
            });
            this.render(prev.id, "end");
            this.onDirty();
          } else {
            this.focusBlock(prev.id, "end");
          }
          return;
        }

        const prevRow = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(prev.id)}"]`);
        const prevEditable = prevRow?.querySelector(".block-editable");
        const joinCharOffset = prevEditable ? getTotalTextLength(prevEditable) : prev.content.length;
        const prevIdx = this.indexOfBlockId(prev.id);
        const currentBodyMd = domToInlineMarkdown(editable);
        const currentMd = this._readBlockContentFromEditable(editable, this.blocks[idx]);
        const sel0 = this.captureSelState();
        const oldPrevContent = String(prev.content ?? "");
        const oldCurContent = String(this.blocks[idx].content ?? "");
        const prevCallout = prev.type === "quote" ? parseCalloutContent(oldPrevContent) : null;
        const nextPrevContent = prevCallout
          ? joinCalloutContent(prevCallout, prevCallout.body + currentBodyMd)
          : oldPrevContent + currentMd;
        const mergeOps = [];
        if (currentMd !== oldCurContent) {
          const curDiff = this.diffTextRange(oldCurContent, currentMd);
          if (curDiff) mergeOps.push({ kind: "text", id: this.blocks[idx].id, field: "content", ...curDiff });
        }
        if (prevCallout && nextPrevContent !== oldPrevContent + currentMd) {
          const prevDiff = this.diffTextRange(oldPrevContent, nextPrevContent);
          if (prevDiff) {
            mergeOps.push({ kind: "text", id: prev.id, field: "content", ...prevDiff });
          }
          mergeOps.push({
            kind: "splice",
            index: idx,
            removed: [cloneBlock(this.blocks[idx])],
            inserted: [],
          });
        } else {
          mergeOps.push({
            kind: "merge",
            leftIndex: prevIdx,
            rightIndex: idx,
            offset: oldPrevContent.length,
            leftId: prev.id,
            rightMeta: stripBlockText(this.blocks[idx], false),
          });
        }
        prev.content = nextPrevContent;
        this.blocks.splice(idx, 1);
        this.rebuildIndexMap();
        this.recordUndoTransaction(mergeOps, sel0, { blockId: prev.id, offset: joinCharOffset });
        this.render(prev.id, "offset", joinCharOffset);
        this.onDirty();
        return;
      }
    }
  },
};
