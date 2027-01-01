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

import { isValidColorName } from "../inline.js";
import {
  captureEditableSelectionSnapshot,
  extractInlineMdBeforeAndAfterCaret,
  genBlockId,
  joinCalloutContent,
  MAX_HISTORY_BYTES,
  parseCalloutContent,
  stripBlockText,
} from "./helpers.js";
import {
  normalizeTableData,
  parseDelimiterRow,
  splitPipeRow,
  tryParseMarkdownTable,
  tryParseSinglePipeHeaderTrigger,
} from "./table-utils.js";

/**
 * Enter and Shift+Enter key handler for editable block elements.
 */
export const editorKeyEnterMethods = {
  _handleEditableEnterKey(editable, blockId, idx, block, e) {
    if (this._pendingInlineMarks?.editable === editable) {
      this._clearPendingInlineMarks({ syncBar: true });
    }
    const isShift = Boolean(e.shiftKey);
    if (isShift) {
      const shiftOv = this.getOversizedEditableEditInfo(editable, block, { insertStr: "\n" });
      if (shiftOv) {
        e.preventDefault();
        e.stopPropagation();
        this._runOversizedEditableSelectionEdit(idx, blockId, shiftOv, {
          isCut: false,
          action: "replace_text",
        });
        return;
      }
      // Soft newline within block
      return;
    }
    if (
      typeof block.content === "string" &&
      block.content.length * 2 + 512 > MAX_HISTORY_BYTES
    ) {
      const enterSnap = captureEditableSelectionSnapshot(editable, block, {
        insertStr: "",
        pageLookup: this.getPageLookup(),
      });
      if (enterSnap) {
        const before = enterSnap.coversAll ? "" : enterSnap.beforeMd;
        const after = enterSnap.coversAll ? "" : enterSnap.afterMd;
        const prevContent = enterSnap.expectedBlockContent;
        const nextBlockPreview =
          block.type === "bullet_list" || block.type === "numbered_list" || block.type === "todo"
            ? {
                id: genBlockId(),
                type: block.type,
                ...(block.type === "todo" ? { checked: false } : {}),
                ...(block.indent > 0 ? { indent: block.indent } : {}),
                ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
                content: after,
              }
            : {
                id: genBlockId(),
                type: "paragraph",
                ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
                content: after,
              };
        const wasCollapsed = block.type === "heading" && this.collapsedIds.has(block.id);
        const previewOps = [];
        let previewGap = "";
        if (
          prevContent.startsWith(before) &&
          prevContent.endsWith(after) &&
          before.length + after.length <= prevContent.length
        ) {
          previewGap = prevContent.slice(before.length, prevContent.length - after.length);
        } else {
          const normDiff = this.diffTextRange(prevContent, before + after);
          if (normDiff) previewOps.push({ kind: "text", id: block.id, field: "content", ...normDiff });
        }
        previewOps.push({
          kind: "split",
          index: idx,
          offset: before.length,
          leftId: block.id,
          removed: previewGap,
          rightMeta: stripBlockText(nextBlockPreview, false),
        });
        if (wasCollapsed) {
          previewOps.push({ kind: "collapse", added: [], removed: [block.id] });
        }
        const enterEstimatedBytes = this.estimateTxBytes(previewOps);
        if (enterEstimatedBytes > MAX_HISTORY_BYTES) {
          e.preventDefault();
          e.stopPropagation();
          const enterGen = this.docGen;
          const enterRev = this._docRevision || 0;
          const enterCtx = this.getDocContext?.() || null;
          this._runWithOversizedDeleteGuard(
            [idx],
            () => {
              if (
                this.docGen !== enterGen ||
                (this._docRevision || 0) !== enterRev ||
                !this._isDocContextStillValid(enterCtx)
              ) {
                this.onToast?.("Edit cancelled: note changed before applying.", true);
                return;
              }
              const liveIdx = this.indexOfBlockId(blockId);
              if (liveIdx === -1) return;
              const liveBlock = this.blocks[liveIdx];
              if (String(liveBlock.content ?? "") !== prevContent) {
                this.onToast?.("Edit cancelled: note changed before applying.", true);
                return;
              }
              const nextBlock = { ...nextBlockPreview, id: genBlockId() };
              const sel0 = this.captureSelState();
              const liveCollapsed = liveBlock.type === "heading" && this.collapsedIds.has(liveBlock.id);
              const splitOps = [];
              let splitGap = "";
              if (
                prevContent.startsWith(before) &&
                prevContent.endsWith(after) &&
                before.length + after.length <= prevContent.length
              ) {
                splitGap = prevContent.slice(before.length, prevContent.length - after.length);
              } else {
                const normDiff = this.diffTextRange(prevContent, before + after);
                if (normDiff) splitOps.push({ kind: "text", id: liveBlock.id, field: "content", ...normDiff });
              }
              splitOps.push({
                kind: "split",
                index: liveIdx,
                offset: before.length,
                leftId: liveBlock.id,
                removed: splitGap,
                rightMeta: stripBlockText(nextBlock, false),
              });
              if (liveCollapsed) {
                this.collapsedIds.delete(liveBlock.id);
                splitOps.push({ kind: "collapse", added: [], removed: [liveBlock.id] });
                this.onCollapseChange(this.getCollapsedIndices());
              }
              this.blocks[liveIdx].content = before;
              this.blocks.splice(liveIdx + 1, 0, nextBlock);
              this.rebuildIndexMap();
              this.recordUndoTransaction(splitOps, sel0, { blockId: nextBlock.id, offset: 0 });
              this.render(nextBlock.id, "start");
              this.onDirty();
            },
            {
              estimatedBytesOverride: enterEstimatedBytes,
              action: "replace_text",
              targetIds: [blockId],
            }
          );
          return;
        }
      }
    }
    e.preventDefault();
    const currentMd = this._readBlockContentFromEditable(editable, block);

    // ``` or ```lang + Enter -> Code block, $$ -> Math block, --- -> Divider, or Markdown table autogeneration
    if (block.type === "paragraph") {
      if (currentMd.trim() === "$$") {
        this.withBlockUndo(block.id, () => {
          this.blocks[idx] = { id: block.id, type: "math", content: "" };
        });
        this.editingMathIds.add(block.id);
        this.render(block.id, "start");
        this.onDirty();
        return;
      }

      const codeEnter = currentMd.trim().match(/^```([a-zA-Z0-9_+-]*)$/);
      if (codeEnter) {
        this.withBlockUndo(block.id, () => {
          this.blocks[idx] = {
            id: block.id,
            type: "code",
            language: codeEnter[1] || "",
            content: "",
          };
        });
        this.render(block.id, "start");
        this.onDirty();
        return;
      }

      if (/^(?:---|[*]{3}|___)$/.test(currentMd.trim())) {
        const np = { id: genBlockId(), type: "paragraph", content: "" };
        this.withSpliceUndo(idx, 1, () => {
          this.blocks[idx] = { id: block.id, type: "divider" };
          this.blocks.splice(idx + 1, 0, np);
        });
        this.render(np.id, "start");
        this.onDirty();
        return;
      }

      const fullTable = tryParseMarkdownTable(currentMd);
      if (fullTable) {
        this.withBlockUndo(block.id, () => {
          const norm = normalizeTableData(fullTable.rows, fullTable.alignments);
          if (norm.rows.length === 1) norm.rows.push(Array(norm.alignments.length).fill(""));
          this.blocks[idx] = { id: block.id, type: "table", ...norm };
        });
        this.render(block.id, { row: 1, col: 0, atEnd: false });
        this.onDirty();
        return;
      }

      if (idx > 0 && this.blocks[idx - 1]?.type === "paragraph") {
        const prevHeaders = splitPipeRow(this.blocks[idx - 1].content || "");
        const delimAligns = parseDelimiterRow(currentMd);
        if (prevHeaders && delimAligns && prevHeaders.length === delimAligns.length) {
          const prevBlock = this.blocks[idx - 1];
          this.withSpliceUndo(idx - 1, 2, () => {
            const norm = normalizeTableData(
              [prevHeaders, Array(prevHeaders.length).fill("")],
              delimAligns
            );
            this.blocks[idx - 1] = { id: prevBlock.id, type: "table", ...norm };
            this.blocks.splice(idx, 1);
          });
          this.render(prevBlock.id, { row: 1, col: 0, atEnd: false });
          this.onDirty();
          return;
        }
      }
    }

    const { before, after } = extractInlineMdBeforeAndAfterCaret(editable);
    if (block.type === "paragraph" && after.trim() === "") {
      const pipeHeaders = tryParseSinglePipeHeaderTrigger(currentMd);
      if (pipeHeaders) {
        this.withBlockUndo(block.id, () => {
          const norm = normalizeTableData([pipeHeaders, pipeHeaders.map(() => "")], []);
          this.blocks[idx] = { id: block.id, type: "table", ...norm };
        });
        const allEmpty = pipeHeaders.every((h) => !h.trim());
        this.render(block.id, { row: allEmpty ? 0 : 1, col: 0, atEnd: false });
        this.onDirty();
        return;
      }
    }
    const calloutEnter = block.type === "quote" ? parseCalloutContent(block.content) : null;
    if (
      !calloutEnter &&
      (block.type === "bullet_list" ||
        block.type === "numbered_list" ||
        block.type === "todo" ||
        block.type === "quote") &&
      before.trim() === "" &&
      after.trim() === ""
    ) {
      this.withBlockUndo(block.id, () => {
        const styleBase = {};
        if (isValidColorName(block.color)) styleBase.color = block.color;
        if (isValidColorName(block.bg)) styleBase.bg = block.bg;
        if (block.outdent > 0) styleBase.outdent = block.outdent;
        this.blocks[idx] = { id: block.id, ...styleBase, type: "paragraph", content: "" };
      });
      this.render(block.id, "start");
      this.onDirty();
      return;
    }
    const beforeContent = calloutEnter ? joinCalloutContent(calloutEnter, before) : before;
    const nextBlock =
      block.type === "bullet_list" || block.type === "numbered_list" || block.type === "todo"
        ? {
            id: genBlockId(),
            type: block.type,
            ...(block.type === "todo" ? { checked: false } : {}),
            ...(block.indent > 0 ? { indent: block.indent } : {}),
            ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
            content: after,
          }
        : {
            id: genBlockId(),
            type: "paragraph",
            ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
            content: after,
          };
    const sel0 = this.captureSelState();
    const prevContent = String(block.content ?? "");
    const wasCollapsed = block.type === "heading" && this.collapsedIds.has(block.id);
    const splitOps = [];
    let splitGap = "";
    if (
      prevContent.startsWith(beforeContent) &&
      prevContent.endsWith(after) &&
      beforeContent.length + after.length <= prevContent.length
    ) {
      splitGap = prevContent.slice(beforeContent.length, prevContent.length - after.length);
    } else {
      const normDiff = this.diffTextRange(prevContent, beforeContent + after);
      if (normDiff) splitOps.push({ kind: "text", id: block.id, field: "content", ...normDiff });
    }
    splitOps.push({
      kind: "split",
      index: idx,
      offset: beforeContent.length,
      leftId: block.id,
      removed: splitGap,
      rightMeta: stripBlockText(nextBlock, false),
    });
    if (wasCollapsed) {
      this.collapsedIds.delete(block.id);
      splitOps.push({ kind: "collapse", added: [], removed: [block.id] });
      this.onCollapseChange(this.getCollapsedIndices());
    }
    this.blocks[idx].content = beforeContent;
    this.blocks.splice(idx + 1, 0, nextBlock);
    this.rebuildIndexMap();
    this.recordUndoTransaction(splitOps, sel0, { blockId: nextBlock.id, offset: 0 });
    this.render(nextBlock.id, "start");
    this.onDirty();
    return;
  },
};
