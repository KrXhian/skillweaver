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

import { GIANT_CHUNK_CHARS, tryAutoFormatInline } from "../inline.js";
import {
  detectCodeLanguage,
  gcBitAdd,
  gcBitPrefixSum,
  genBlockId,
  GIANT_BLOCK_CHAR_THRESHOLD,
  normalizeCodeLangAlias,
} from "./helpers.js";

/**
 * Normal typing (input and beforeinput) handlers, including the single-chunk giant-block fast path.
 * Both handlers share state.pendingGiantEdit and must stay together.
 */
export const editorTypingMethods = {
  _handleEditableInput(editable, blockId, state, e) {
      if (this.readOnly) {
        e.preventDefault?.();
        this._guardReadOnly();
        return;
      }
      if (this._caretRevealRaf !== null || this._caretRevealCleanup) this._cancelPendingCaretReveal();
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;

      const block = this.blocks[idx];
      if (
        e?.isComposing ||
        state.localComposing ||
        (state.suppressNextCompositionInput && e?.inputType === "insertCompositionText")
      ) {
        return;
      }
      const nonCoalesce = state.forceNonCoalesceNextInput;
      state.forceNonCoalesceNextInput = false;
      const preEdit = state.pendingGiantEdit;
      state.pendingGiantEdit = null;
      const preBeforeSel = state.pendingBeforeSel;
      state.pendingBeforeSel = null;

      // Strict single-chunk fast path for giant blocks:
      // only runs when pre-edit beforeinput proved the entire edit stays inside one chunk.
      const gc = editable._swGiantChunks;
      if (
        preEdit &&
        gc &&
        preEdit.gcRef === gc &&
        (gc.dirty || gc.content === (block.content ?? "")) &&
        (this._docRevision || 0) === preEdit.docRev &&
        editable.classList.contains("is-giant-block") &&
        editable.childNodes.length === gc.chunks.length &&
        !this.slashState?.active &&
        (!e?.inputType || e.inputType === preEdit.inputType)
      ) {
        const cIdx = preEdit.cIdx;
        const chunkEl = preEdit.chunkEl;
        const sel = window.getSelection();
        if (
          sel &&
          sel.rangeCount > 0 &&
          sel.isCollapsed &&
          gc.chunks[cIdx] === chunkEl &&
          chunkEl.parentNode === editable &&
          chunkEl.classList?.contains("sw-giant-chunk") &&
          chunkEl.children.length === 0
        ) {
          const range = sel.getRangeAt(0);
          let postChunk = range.startContainer;
          while (postChunk && postChunk.parentNode !== editable) {
            postChunk = postChunk.parentNode;
          }
          const fastNodeTextLen = (el) =>
            el.childNodes.length === 1 && el.firstChild?.nodeType === 3
              ? el.firstChild.length
              : (el.textContent || "").length;
          const prevNeighborOk =
            cIdx === 0 ||
            fastNodeTextLen(gc.chunks[cIdx - 1]) === gc.texts[cIdx - 1].length;
          const nextNeighborOk =
            cIdx + 1 >= gc.chunks.length ||
            fastNodeTextLen(gc.chunks[cIdx + 1]) === gc.texts[cIdx + 1].length;
          if (postChunk === chunkEl && prevNeighborOk && nextNeighborOk) {
            const rawChunk =
              chunkEl.childNodes.length === 1 && chunkEl.firstChild?.nodeType === 3
                ? (chunkEl.firstChild.nodeValue || "")
                : (chunkEl.textContent || "");
            const newChunkText = rawChunk.includes("\u200B")
              ? rawChunk.replace(/\u200B/g, "")
              : rawChunk;
            const oldChunkText = gc.texts[cIdx];
            const firstChar =
              cIdx === 0 && block.type === "paragraph" && newChunkText.length > 0
                ? newChunkText.charCodeAt(0)
                : 0;
            const isBlockTriggerChar =
              firstChar === 35 ||
              firstChar === 96 ||
              firstChar === 45 ||
              firstChar === 42 ||
              firstChar === 43 ||
              firstChar === 95 ||
              firstChar === 91 ||
              (firstChar >= 48 && firstChar <= 57) ||
              firstChar === 62 ||
              firstChar === 47;
            if (
              newChunkText !== oldChunkText &&
              !isBlockTriggerChar &&
              !newChunkText.includes("\n") &&
              !newChunkText.includes("\r") &&
              newChunkText.length <= GIANT_CHUNK_CHARS * 2 &&
              Math.abs(newChunkText.length - oldChunkText.length) <= 64
            ) {
              if (tryAutoFormatInline(editable)) {
                this._invalidateGiantChunkState(editable);
              } else {
                let localDiff = null;
                if (preEdit.inputType === "insertText") {
                  const expectedLen =
                    oldChunkText.length -
                    (preEdit.endOff - preEdit.startOff) +
                    preEdit.insertStr.length;
                  if (
                    newChunkText.length === expectedLen &&
                    newChunkText.startsWith(preEdit.insertStr, preEdit.startOff) &&
                    oldChunkText.slice(0, preEdit.startOff) ===
                      newChunkText.slice(0, preEdit.startOff) &&
                    oldChunkText.slice(preEdit.endOff) ===
                      newChunkText.slice(preEdit.startOff + preEdit.insertStr.length)
                  ) {
                    localDiff = {
                      start: preEdit.startOff,
                      removed: oldChunkText.slice(preEdit.startOff, preEdit.endOff),
                      inserted: preEdit.insertStr,
                    };
                  }
                } else if (
                  preEdit.inputType === "deleteContentForward" ||
                  preEdit.inputType === "deleteContentBackward"
                ) {
                  if (preEdit.endOff > preEdit.startOff) {
                    const removedLen = preEdit.endOff - preEdit.startOff;
                    if (
                      newChunkText.length === oldChunkText.length - removedLen &&
                      oldChunkText.slice(0, preEdit.startOff) ===
                        newChunkText.slice(0, preEdit.startOff) &&
                      oldChunkText.slice(preEdit.endOff) ===
                        newChunkText.slice(preEdit.startOff)
                    ) {
                      localDiff = {
                        start: preEdit.startOff,
                        removed: oldChunkText.slice(preEdit.startOff, preEdit.endOff),
                        inserted: "",
                      };
                    }
                  } else {
                    const removedLen = oldChunkText.length - newChunkText.length;
                    if (removedLen > 0 && removedLen <= 64) {
                      if (
                        preEdit.inputType === "deleteContentForward" &&
                        preEdit.startOff + removedLen <= oldChunkText.length &&
                        oldChunkText.slice(0, preEdit.startOff) ===
                          newChunkText.slice(0, preEdit.startOff) &&
                        oldChunkText.slice(preEdit.startOff + removedLen) ===
                          newChunkText.slice(preEdit.startOff)
                      ) {
                        localDiff = {
                          start: preEdit.startOff,
                          removed: oldChunkText.slice(
                            preEdit.startOff,
                            preEdit.startOff + removedLen
                          ),
                          inserted: "",
                        };
                      } else if (
                        preEdit.inputType === "deleteContentBackward" &&
                        preEdit.endOff >= removedLen &&
                        oldChunkText.slice(0, preEdit.endOff - removedLen) ===
                          newChunkText.slice(0, preEdit.endOff - removedLen) &&
                        oldChunkText.slice(preEdit.endOff) ===
                          newChunkText.slice(preEdit.endOff - removedLen)
                      ) {
                        localDiff = {
                          start: preEdit.endOff - removedLen,
                          removed: oldChunkText.slice(
                            preEdit.endOff - removedLen,
                            preEdit.endOff
                          ),
                          inserted: "",
                        };
                      }
                    }
                  }
                }
                if (!localDiff) {
                  localDiff = this.diffTextRange(oldChunkText, newChunkText);
                }
                if (localDiff) {
                  const chunkStart = gcBitPrefixSum(gc.bit, cIdx);
                  const globalStart = chunkStart + localDiff.start;
                  let postLocalOff = 0;
                  if (
                    range.startContainer.nodeType === Node.TEXT_NODE &&
                    range.startContainer.parentNode === chunkEl &&
                    chunkEl.childNodes.length === 1
                  ) {
                    const postVal = range.startContainer.nodeValue || "";
                    postLocalOff = postVal.includes("\u200B")
                      ? postVal.slice(0, range.startOffset).replace(/\u200B/g, "").length
                      : range.startOffset;
                  } else {
                    const localPost = document.createRange();
                    localPost.selectNodeContents(chunkEl);
                    localPost.setEnd(range.startContainer, range.startOffset);
                    const postStr = localPost.toString();
                    postLocalOff = postStr.includes("\u200B")
                      ? postStr.replace(/\u200B/g, "").length
                      : postStr.length;
                  }
                  const delta = newChunkText.length - oldChunkText.length;
                  gcBitAdd(gc.bit, cIdx, delta);
                  gc.texts[cIdx] = newChunkText;
                  chunkEl._swCleanLen = newChunkText.length;
                  gc.totalLen += delta;
                  this._markGiantChunkDirty(editable, block, blockId);
                  if (gc.totalLen <= GIANT_BLOCK_CHAR_THRESHOLD) {
                    this._flushGiantChunkContent(editable, block);
                    this._syncGiantBlockClass(editable, block.content);
                    this._invalidateGiantChunkState(editable);
                  }
                  const beforeSel = {
                    blockId,
                    offset: preEdit.preChunkStart + preEdit.focusOff,
                    ...(preEdit.anchorOff !== preEdit.focusOff
                      ? {
                          anchorOffset: preEdit.preChunkStart + preEdit.anchorOff,
                          focusOffset: preEdit.preChunkStart + preEdit.focusOff,
                        }
                      : {}),
                    selectedIds: null,
                  };
                  const afterSel = {
                    blockId,
                    offset: chunkStart + postLocalOff,
                    selectedIds: null,
                  };
                  this.recordUndoTransaction(
                    [
                      {
                        kind: "text",
                        id: blockId,
                        field: "content",
                        start: globalStart,
                        removed: localDiff.removed,
                        inserted: localDiff.inserted,
                      },
                    ],
                    beforeSel,
                    afterSel,
                    {
                      coalesceKey: !nonCoalesce
                        ? `${blockId}:content:${this._typingGroupSeq}`
                        : null,
                    }
                  );
                  if (this.linkAutocomplete.active || newChunkText.includes("@@")) {
                    this.linkAutocomplete.inspectCaret(editable);
                  }
                  this.onDirty("auto", {
                    blockId,
                    structural: false,
                    headingChanged: block.type === "heading",
                  });
                  return;
                }
                this._invalidateGiantChunkState(editable);
              }
            } else {
              this._invalidateGiantChunkState(editable);
            }
          } else {
            this._invalidateGiantChunkState(editable);
          }
        } else {
          this._invalidateGiantChunkState(editable);
        }
      } else if (gc) {
        this._invalidateGiantChunkState(editable);
      }

      const prevContent = block.content ?? "";

      const sel0 =
        preBeforeSel ||
        (preEdit
          ? {
              blockId,
              offset: preEdit.preChunkStart + preEdit.focusOff,
              ...(preEdit.anchorOff !== preEdit.focusOff
                ? {
                    anchorOffset: preEdit.preChunkStart + preEdit.anchorOff,
                    focusOffset: preEdit.preChunkStart + preEdit.focusOff,
                  }
                : {}),
              selectedIds: null,
            }
          : this.captureSelState());
      const rawMd = this._readBlockContentFromEditable(editable, block);

      if (block.type === "paragraph") {
        const c0 = rawMd.length > 0 ? rawMd.charCodeAt(0) : 0;
        // Heading trigger: # .. ##### (with trailing space or nbsp)
        if (c0 === 35) {
          const hMatch = rawMd.match(/^(#{1,5})[\u00A0 ]([\s\S]*)$/);
          if (hMatch) {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "heading", level: hMatch[1].length, content: hMatch[2] };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }

        // Code block trigger: ``` immediately (empty or engulfing trailing text), or ```lang + space
        if (c0 === 96 && rawMd.startsWith("```")) {
          const afterFence = rawMd.slice(3);
          const langSpaceMatch = afterFence.match(/^([a-zA-Z0-9_+-]+)[\u00A0 ]$/);
          const explicitLang = langSpaceMatch ? normalizeCodeLangAlias(langSpaceMatch[1]) : "";
          if (afterFence === "") {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "code", language: "", content: "" };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
          if (explicitLang) {
            this.autoDetectedCodeIds.add(block.id);
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "code", language: explicitLang, content: "" };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
          const engulfed = afterFence.replace(/^[\u00A0 ]/, "");
          const detected = detectCodeLanguage(engulfed);
          if (detected) {
            this.autoDetectedCodeIds.add(block.id);
          }
          this.withBlockUndo(block.id, () => {
            this.blocks[idx] = { id: block.id, type: "code", language: detected, content: engulfed };
          }, { beforeSel: sel0 });
          this.render(block.id, engulfed ? "end" : "start");
          this.onDirty();
          return;
        }

        // Divider trigger: --- / *** / ___ + space
        if ((c0 === 45 || c0 === 42 || c0 === 95) && /^(?:---|[*]{3}|___)[\u00A0 ]$/.test(rawMd)) {
          let focusId = block.id;
          this.withSpliceUndo(idx, 1, () => {
            this.blocks[idx] = { id: block.id, type: "divider" };
            if (idx === this.blocks.length - 1) {
              const np = { id: genBlockId(), type: "paragraph", content: "" };
              this.blocks.push(np);
              focusId = np.id;
            } else {
              focusId = this.blocks[idx + 1].id;
            }
          }, { beforeSel: sel0 });
          this.render(focusId, "start");
          this.onDirty();
          return;
        }

        // To-do checklist trigger: - [ ] , - [x] , [] + space
        if (c0 === 45 || c0 === 42 || c0 === 43 || c0 === 91) {
          const todoMatch = rawMd.match(/^(?:[-*+][\u00A0 ]*\[([ xX])\]|\[\])[\u00A0 ]([\s\S]*)$/);
          if (todoMatch) {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = {
                id: block.id,
                type: "todo",
                checked: /[xX]/.test(todoMatch[1] || ""),
                content: todoMatch[2] || "",
              };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }

        // Bullet list trigger: - , * , + + space
        if (c0 === 45 || c0 === 42 || c0 === 43) {
          const bulletMatch = rawMd.match(/^([-*+])[\u00A0 ]([\s\S]*)$/);
          if (bulletMatch) {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "bullet_list", content: bulletMatch[2] || "" };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }

        // Numbered list trigger: 1. + space
        if (c0 >= 48 && c0 <= 57) {
          const numMatch = rawMd.match(/^(\d+)\.[\u00A0 ]([\s\S]*)$/);
          if (numMatch) {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "numbered_list", content: numMatch[2] || "" };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }

        // Quote trigger: > + space
        if (c0 === 62) {
          const quoteMatch = rawMd.match(/^>[\u00A0 ]([\s\S]*)$/);
          if (quoteMatch) {
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "quote", content: quoteMatch[1] || "" };
            }, { beforeSel: sel0 });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }

        // Slash menu trigger: /...
        const slashMatch = c0 === 47 ? rawMd.match(/^\/([^\n]*)$/) : null;
        if (slashMatch) {
          this.openSlashMenu(block.id, editable, slashMatch[1]);
        } else if (this.slashState.active && this.slashState.blockId === blockId) {
          this.closeSlashMenu();
        }
      }

      const didAutoFormat = tryAutoFormatInline(editable);
      const nextContent = didAutoFormat
        ? this._readBlockContentFromEditable(editable, block)
        : rawMd;
      this.blocks[idx].content = nextContent;
      this._syncGiantBlockClass(editable, nextContent);
      this.recordTextUndo(blockId, "content", prevContent, nextContent, {
        coalesce: !nonCoalesce,
        beforeSel: sel0,
      });
      if (this.linkAutocomplete.active || nextContent.includes("@@")) {
        this.linkAutocomplete.inspectCaret(editable);
      }
      this.onDirty("auto", {
        blockId,
        structural: false,
        headingChanged: block.type === "heading",
      });
  },

  _handleEditableBeforeInput(editable, blockId, state, e) {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly();
        return;
      }
      if (this._caretRevealRaf !== null || this._caretRevealCleanup) this._cancelPendingCaretReveal();
      state.pendingGiantEdit = null;
      state.pendingBeforeSel = null;
      if (e.isComposing || state.localComposing) return;
      if (this._handlePendingMarksBeforeInput(editable, blockId, e)) return;
      const inputType = String(e.inputType || "");
      if (this.hasBlockSelection() && inputType.startsWith("delete")) {
        e.preventDefault();
        return;
      }
      if (
        !inputType.startsWith("delete") &&
        inputType !== "insertText" &&
        inputType !== "insertReplacementText" &&
        inputType !== "insertFromPaste" &&
        inputType !== "insertFromDrop" &&
        inputType !== "insertParagraph" &&
        inputType !== "insertLineBreak"
      ) {
        return;
      }
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;
      const block = this.blocks[idx];
      const insertStr =
        inputType === "insertLineBreak" || inputType === "insertParagraph"
          ? "\n"
          : inputType === "insertFromPaste" || inputType === "insertFromDrop"
            ? String(e.dataTransfer?.getData?.("text/plain") ?? e.data ?? "")
            : inputType === "insertText" || inputType === "insertReplacementText"
              ? String(e.data ?? "")
              : "";
      const isInlinePaste = inputType === "insertFromPaste" || inputType === "insertFromDrop";
      const ov = this.getOversizedEditableEditInfo(editable, block, { insertStr, isInlinePaste });
      if (ov) {
        e.preventDefault();
        e.stopPropagation();
        this._runOversizedEditableSelectionEdit(idx, blockId, ov, {
          isCut: inputType === "deleteByCut",
          action:
            inputType === "deleteByCut"
              ? "cut_text"
              : inputType.startsWith("delete")
                ? "delete_text"
                : "replace_text",
        });
        return;
      }

      // Prove pre-edit target range is strictly contained within one pure giant chunk.
      const gc = editable._swGiantChunks;
      if (
        gc &&
        (gc.dirty || gc.content === String(block.content ?? "")) &&
        editable.classList.contains("is-giant-block") &&
        editable.childNodes.length === gc.chunks.length &&
        !this.slashState?.active &&
        (inputType === "insertText" ||
          inputType === "deleteContentBackward" ||
          inputType === "deleteContentForward")
      ) {
        const directChunkOf = (node) => {
          let cur = node;
          while (cur && cur.parentNode !== editable) cur = cur.parentNode;
          return cur;
        };
        const sel = window.getSelection();
        if (sel && sel.rangeCount === 1) {
          const selRange = sel.getRangeAt(0);
          const startChunk = directChunkOf(selRange.startContainer);
          const endChunk = directChunkOf(selRange.endContainer);
          const cIdx = startChunk?._swChunkIdx;
          if (
            startChunk &&
            startChunk === endChunk &&
            typeof cIdx === "number" &&
            gc.chunks[cIdx] === startChunk &&
            startChunk.classList?.contains("sw-giant-chunk") &&
            startChunk.children.length === 0 &&
            startChunk.childNodes.length === 1 &&
            selRange.startContainer.nodeType === Node.TEXT_NODE &&
            selRange.endContainer.nodeType === Node.TEXT_NODE &&
            selRange.startContainer.parentNode === startChunk &&
            selRange.endContainer.parentNode === startChunk
          ) {
            let targetsOk = true;
            if (typeof e.getTargetRanges === "function") {
              const trs = e.getTargetRanges();
              if (!trs || trs.length !== 1) {
                targetsOk = false;
              } else {
                const tr = trs[0];
                if (
                  directChunkOf(tr.startContainer) !== startChunk ||
                  directChunkOf(tr.endContainer) !== startChunk
                ) {
                  targetsOk = false;
                }
              }
            }
            const sOff = selRange.startOffset;
            const eOff = selRange.endOffset;
            const chunkLen = gc.texts[cIdx].length;
            const nodeLen = selRange.startContainer.nodeValue?.length ?? 0;
            const maxEnd = Math.min(chunkLen, nodeLen);
            let boundsOk = targetsOk;
            if (boundsOk && inputType === "deleteContentBackward" && sOff === eOff && sOff <= 0) {
              boundsOk = false;
            }
            if (boundsOk && inputType === "deleteContentForward" && sOff === eOff && eOff >= maxEnd) {
              boundsOk = false;
            }
            if (
              boundsOk &&
              inputType === "insertText" &&
              (insertStr.length === 0 ||
                insertStr.length > 64 ||
                insertStr.includes("\n") ||
                insertStr.includes("\r"))
            ) {
              boundsOk = false;
            }
            if (boundsOk) {
              const textNode = selRange.startContainer;
              const rawVal = textNode.nodeValue || "";
              const hasZwsp = rawVal.includes("\u200B");
              const toLocalClean = (domOff) =>
                hasZwsp ? rawVal.slice(0, domOff).replace(/\u200B/g, "").length : domOff;
              const rawAnchorOff =
                sel.anchorNode === textNode ? sel.anchorOffset : selRange.startOffset;
              const rawFocusOff =
                sel.focusNode === textNode ? sel.focusOffset : selRange.endOffset;
              state.pendingGiantEdit = {
                inputType,
                cIdx,
                chunkEl: startChunk,
                gcRef: gc,
                preChunkStart: gcBitPrefixSum(gc.bit, cIdx),
                docRev: this._docRevision || 0,
                startOff: toLocalClean(sOff),
                endOff: toLocalClean(eOff),
                anchorOff: toLocalClean(rawAnchorOff),
                focusOff: toLocalClean(rawFocusOff),
                insertStr,
              };
            }
          }
        }
      }
      if (!state.pendingGiantEdit) {
        if (gc?.dirty) this._flushGiantChunkContent(editable, block);
        state.pendingBeforeSel = this.captureSelState();
      }
  },
};
