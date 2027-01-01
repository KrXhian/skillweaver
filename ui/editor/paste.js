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
import { hydrateMathElements } from "../math.js";
import { normalizeBareMermaidBlocks, shouldParseMarkdownPaste } from "../paste.js";
import {
  captureEditableSelectionSnapshot,
  cloneBlock,
  editableSelectionCoversAll,
  extractClipboardImage,
  extractInlineMdBeforeAndAfterCaret,
  genBlockId,
  insertPastedInlineMarkdown,
  joinCalloutContent,
  MAX_HISTORY_BYTES,
  parseCalloutContent,
  setCaretAtCharOffset,
} from "./helpers.js";
import { normalizeTableData, tryParseMarkdownTable } from "./table-utils.js";

/**
 * Paste and cut handlers for editable block elements.
 */
export const editorPasteMethods = {
  _handleEditableCutReadOnlyGuard(e) {
    if (this.readOnly) {
      e.preventDefault();
      this._guardReadOnly();
      return;
    }
  },

  _computeMarkdownPasteInsertion(cur, mapped, before, after) {
    let start = this.indexOfBlockId(cur.id);
    if (start === -1) return null;
    let delCount = 1;
    let inserted = [];
    let focusId = mapped[mapped.length - 1].id;
    for (const mb of mapped) {
      if (mb.type === "code" && mb.language) {
        this.autoDetectedCodeIds.add(mb.id);
      }
    }
    if (!before && !after) {
      if (cur.type !== "paragraph" && mapped.length === 1 && mapped[0].type === "paragraph") {
        inserted = [{ ...cloneBlock(cur), content: mapped[0].content }];
        focusId = cur.id;
      } else {
        inserted = mapped;
      }
    } else if (before && !after) {
      if (cur.type === "paragraph" && mapped[0].type === "paragraph") {
        const first = { ...cloneBlock(cur), content: before + mapped[0].content };
        const rest = mapped.slice(1);
        inserted = [first, ...rest];
        focusId = rest.length > 0 ? rest[rest.length - 1].id : cur.id;
      } else {
        inserted = [{ ...cloneBlock(cur), content: before }, ...mapped];
      }
    } else if (!before && after) {
      const lastPasted = mapped[mapped.length - 1];
      if (cur.type === "paragraph" && lastPasted.type === "paragraph") {
        const clonedMapped = mapped.map((b, i) =>
          i === mapped.length - 1
            ? { ...cloneBlock(b), content: (b.content || "") + after }
            : b
        );
        inserted = clonedMapped;
        focusId = clonedMapped[clonedMapped.length - 1].id;
      } else {
        inserted = [...mapped, { ...cloneBlock(cur), content: after }];
      }
    } else {
      let rest = mapped;
      if (cur.type === "paragraph" && mapped[0].type === "paragraph") {
        const first = { ...cloneBlock(cur), content: before + mapped[0].content };
        rest = mapped.slice(1);
        if (rest.length === 0) {
          first.content += after;
          inserted = [first];
          focusId = cur.id;
        } else {
          const lastPasted = rest[rest.length - 1];
          if (lastPasted.type === "paragraph") {
            const clonedRest = rest.map((b, i) =>
              i === rest.length - 1
                ? { ...cloneBlock(b), content: (b.content || "") + after }
                : b
            );
            inserted = [first, ...clonedRest];
            focusId = clonedRest[clonedRest.length - 1].id;
          } else {
            const trailing = { id: genBlockId(), type: "paragraph", content: after };
            inserted = [first, ...rest, trailing];
            focusId = lastPasted.id;
          }
        }
      } else {
        const head = { ...cloneBlock(cur), content: before };
        const lastPasted = rest[rest.length - 1];
        if (lastPasted.type === "paragraph") {
          const clonedRest = rest.map((b, i) =>
            i === rest.length - 1
              ? { ...cloneBlock(b), content: (b.content || "") + after }
              : b
          );
          inserted = [head, ...clonedRest];
          focusId = clonedRest[clonedRest.length - 1].id;
        } else {
          const trailing = { id: genBlockId(), type: "paragraph", content: after };
          inserted = [head, ...rest, trailing];
          focusId = lastPasted.id;
        }
      }
    }
    return { start, delCount, inserted, focusId };
  },

  async _handleEditablePaste(editable, blockId, state, e) {
    if (this.readOnly) {
      e.preventDefault();
      this._guardReadOnly();
      return;
    }
    state.pendingGiantEdit = null;
    state.pendingBeforeSel = null;
    if (editable._swGiantChunks?.dirty) this._flushGiantChunkContent(editable);
    const imgFile = extractClipboardImage(e.clipboardData);
    if (imgFile) {
      e.preventDefault();
      this.insertImageFromFile(imgFile, blockId);
      return;
    }
    e.preventDefault();
    const plain = e.clipboardData?.getData("text/plain") || "";
    const forcePlain = this._pastePlainNext;
    this._pastePlainNext = false;
    if (this._pastePlainTimer) {
      clearTimeout(this._pastePlainTimer);
      this._pastePlainTimer = null;
    }
    if (!plain) return;

    const pasteDocGen = this.docGen;
    const pasteDocRev = this._docRevision || 0;
    const pasteDocCtx = this.getDocContext?.() || null;
    const pasteIdx = this.indexOfBlockId(blockId);
    const pasteBlock = pasteIdx !== -1 ? this.blocks[pasteIdx] : null;
    const pasteSnap = pasteBlock
      ? captureEditableSelectionSnapshot(editable, pasteBlock, {
          insertStr: plain,
          isInlinePaste: true,
          pageLookup: this.getPageLookup(),
        })
      : null;
    const isPasteStillValid = (expectedContent) => {
      if (this.docGen !== pasteDocGen || (this._docRevision || 0) !== pasteDocRev) return false;
      if (!this._isDocContextStillValid(pasteDocCtx)) return false;
      const liveIdx = this.indexOfBlockId(blockId);
      if (liveIdx === -1) return false;
      if (
        typeof expectedContent === "string" &&
        String(this.blocks[liveIdx]?.content ?? "") !== expectedContent
      ) {
        return false;
      }
      return true;
    };

    const savedCoversAll = pasteSnap ? pasteSnap.coversAll : null;
    const savedBeforeAfter = pasteSnap
      ? { before: pasteSnap.beforeMd, after: pasteSnap.afterMd }
      : null;
    const savedRange = window.getSelection()?.rangeCount
      ? window.getSelection().getRangeAt(0).cloneRange()
      : null;

    if (!forcePlain) {
      const parsedTable = tryParseMarkdownTable(plain.trim());
      if (parsedTable && pasteIdx !== -1 && pasteBlock) {
        const norm = normalizeTableData(parsedTable.rows, parsedTable.alignments);
        const replaceCur =
          pasteBlock.type === "paragraph" &&
          (savedCoversAll === true || (pasteSnap ? pasteSnap.liveContent.trim() === "" : domToInlineMarkdown(editable).trim() === ""));
        const nextId = replaceCur ? pasteBlock.id : genBlockId();
        const newTable = { id: nextId, type: "table", ...norm };
        const removed = replaceCur ? [cloneBlock(pasteBlock)] : [];
        const ops = this._buildSpliceUndoOps(replaceCur ? pasteIdx : pasteIdx + 1, removed, [newTable]);
        const estimatedBytes = this.estimateTxBytes(ops);
        const applyTablePaste = () => {
          if (!isPasteStillValid(pasteSnap?.expectedBlockContent)) {
            this.onToast?.("Paste cancelled: note changed before applying.", true);
            return;
          }
          const curIdx = this.indexOfBlockId(blockId);
          if (curIdx === -1) return;
          this.withSpliceUndo(replaceCur ? curIdx : curIdx + 1, replaceCur ? 1 : 0, () => {
            if (replaceCur) {
              this.blocks[curIdx] = newTable;
            } else {
              this.blocks.splice(curIdx + 1, 0, newTable);
            }
          });
          this.render(nextId, { row: 0, col: 0, atEnd: false });
          this.onDirty();
        };
        if (estimatedBytes > MAX_HISTORY_BYTES) {
          this._runWithOversizedDeleteGuard([pasteIdx], applyTablePaste, {
            estimatedBytesOverride: estimatedBytes,
            action: "replace_text",
            targetIds: [blockId],
          });
          return;
        }
        applyTablePaste();
        return;
      }

      const coversAll =
        typeof savedCoversAll === "boolean"
          ? savedCoversAll
          : editableSelectionCoversAll(editable);
      const isCurEmpty =
        pasteBlock?.type === "paragraph" &&
        (coversAll || (pasteSnap ? pasteSnap.liveContent.trim() === "" : domToInlineMarkdown(editable).trim() === ""));

      if (pasteBlock && this.onParseMarkdown && shouldParseMarkdownPaste(plain, isCurEmpty)) {
        const pasteCallout =
          pasteBlock.type === "quote" ? parseCalloutContent(pasteBlock.content) : null;
        const { before: rawBefore, after } = savedBeforeAfter
          ? savedBeforeAfter
          : coversAll
            ? { before: "", after: "" }
            : extractInlineMdBeforeAndAfterCaret(editable);
        const before =
          pasteCallout && !savedBeforeAfter
            ? rawBefore
              ? joinCalloutContent(pasteCallout, rawBefore)
              : pasteCallout.sep
                ? pasteCallout.prefix
                : `${pasteCallout.leading}${pasteCallout.rawTag}\n`
            : rawBefore;
        const normalizedMd = normalizeBareMermaidBlocks(plain);
        let parsed = null;
        try {
          parsed = await this.onParseMarkdown(normalizedMd);
        } catch {
          parsed = null;
        }
        if (!isPasteStillValid(pasteSnap?.expectedBlockContent)) return;

        if (Array.isArray(parsed) && parsed.length > 0) {
          const mapped = parsed.map((b) => this.normalizeBlock(b));
          const curIdx = this.indexOfBlockId(blockId);
          if (curIdx === -1) return;
          const curBlock = this.blocks[curIdx];
          const plan = this._computeMarkdownPasteInsertion(curBlock, mapped, before, after);
          if (plan) {
            const ops = this._buildSpliceUndoOps(plan.start, [cloneBlock(curBlock)], plan.inserted);
            const estimatedBytes = this.estimateTxBytes(ops);
            const applyMarkdownPaste = () => {
              if (!isPasteStillValid(pasteSnap?.expectedBlockContent)) {
                this.onToast?.("Paste cancelled: note changed before applying.", true);
                return;
              }
              const liveIdx = this.indexOfBlockId(blockId);
              if (liveIdx === -1) return;
              this.withSpliceUndo(liveIdx, 1, () => {
                this.blocks.splice(liveIdx, 1, ...plan.inserted);
              });
              this.render(plan.focusId, "end");
              this.onDirty();
              this.scheduleFormatBarSync();
            };
            if (estimatedBytes > MAX_HISTORY_BYTES) {
              this._runWithOversizedDeleteGuard([curIdx], applyMarkdownPaste, {
                estimatedBytesOverride: estimatedBytes,
                action: "replace_text",
                targetIds: [blockId],
              });
              return;
            }
            applyMarkdownPaste();
            return;
          }
        }
      }
    }

    if (pasteIdx !== -1 && pasteBlock) {
      const inlineOv = this.getOversizedEditableEditInfo(editable, pasteBlock, {
        insertStr: plain,
        isInlinePaste: true,
        precomputedSnap: pasteSnap,
      });
      if (inlineOv) {
        this._runOversizedEditableSelectionEdit(pasteIdx, blockId, inlineOv, {
          isCut: false,
          action: "replace_text",
        });
        return;
      }
    }

    if (savedCoversAll === true && pasteSnap) {
      const liveIdx = this.indexOfBlockId(blockId);
      if (liveIdx === -1) return;
      const liveBlock = this.blocks[liveIdx];
      const prevContent = liveBlock.content ?? "";
      const sel0 = this.captureSelState();
      liveBlock.content = pasteSnap.nextContent;
      const liveRow = this._getMountedRow(blockId);
      const liveEditable = liveRow?.querySelector?.(".block-editable") || editable;
      if (liveEditable?.isConnected) {
        this._renderEditableHtml(liveEditable, liveBlock.content);
        hydrateMathElements(liveEditable);
        setCaretAtCharOffset(liveEditable, pasteSnap.caretAfterOffset, true);
      }
      this.recordTextUndo(blockId, "content", prevContent, liveBlock.content, {
        coalesce: false,
        beforeSel: sel0,
      });
      this.onDirty("auto", {
        blockId,
        structural: false,
        headingChanged: liveBlock.type === "heading",
      });
      return;
    }

    if (savedRange && editable.isConnected && editable.contains(savedRange.commonAncestorContainer)) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(savedRange);
    }

    state.forceNonCoalesceNextInput = true;
    insertPastedInlineMarkdown(editable, plain, this.getPageLookup());
    editable.dispatchEvent(new Event("input", { bubbles: true }));
  },

  _handleEditableCut(editable, blockId, state, e) {
    state.pendingGiantEdit = null;
    state.pendingBeforeSel = null;
    if (editable._swGiantChunks?.dirty) this._flushGiantChunkContent(editable);
    if (this.hasBlockSelection()) {
      e.preventDefault();
      e.stopPropagation();
      const firstId = Array.from(this.selectedBlockIds)[0] || blockId;
      this.cutBlocksToClipboard(firstId);
      return;
    }
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;
    const block = this.blocks[idx];
    const ov = this.getOversizedEditableEditInfo(editable, block, { insertStr: "" });
    if (!ov) return;
    e.preventDefault();
    e.stopPropagation();
    this._runOversizedEditableSelectionEdit(idx, blockId, ov, {
      isCut: true,
      action: "cut_text",
    });
  },
};
