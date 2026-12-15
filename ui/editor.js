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


import {
  buildPageLookup,
  domToInlineMarkdown,
  inlineMarkdownToHtml,
  isValidColorName,
  tryAutoFormatInline,
} from "./inline.js";
import { LinkAutocomplete } from "./links.js";
import { cancelMathHydration, hydrateMathElements } from "./math.js";
import { hydrateMermaidElements } from "./mermaid.js";
import { normalizeBareMermaidBlocks, shouldParseMarkdownPaste } from "./paste.js";
import { editorCardMethods } from "./editor/cards.js";
import { editorDragMethods } from "./editor/drag.js";
import { editorFormatBarMethods } from "./editor/format-bar.js";
import { InlineAiController } from "./editor/inline-ai.js";
import {
  cloneBlock,
  cloneBlocks,
  collectLocalImageSrcs,
  computeMaxListIndentAt,
  detectCodeLanguage,
  editableSelectionCoversAll,
  extractClipboardImage,
  extractInlineMdBeforeAndAfterCaret,
  genAnchorBlockId,
  genBlockId,
  getCaretOffsetInText,
  getSubtreeIndices,
  getTotalTextLength,
  insertPastedInlineMarkdown,
  isLocalAssetImageSrc,
  loadLastUsedColor,
  normalizeCodeLangAlias,
  readFileAsDataUrl,
  setCaretAtCharOffset,
  setCaretAtEdge,
} from "./editor/helpers.js";
import { editorSelectionMethods } from "./editor/selection.js";
import { editorSlashMethods } from "./editor/slash.js";
import { editorTableMethods } from "./editor/table.js";
import {
  normalizeTableData,
  parseDelimiterRow,
  splitPipeRow,
  tryParseMarkdownTable,
  tryParseSinglePipeHeaderTrigger,
} from "./editor/table-utils.js";

const MAX_HISTORY_ENTRIES = 100;
const MAX_HISTORY_BYTES = 8 * 1024 * 1024; // 8 MiB combined undo/redo budget

function estimateValueBytes(val) {
  if (typeof val === "string") return val.length * 2 + 8;
  if (!Array.isArray(val)) return 8;
  let total = 32;
  for (let i = 0; i < val.length; i++) {
    total += estimateValueBytes(val[i]);
  }
  return total;
}

export function estimateBlockBytes(block) {
  if (!block || typeof block !== "object") return 32;
  let bytes = 96;
  const keys = Object.keys(block);
  for (let k = 0; k < keys.length; k++) {
    const val = block[keys[k]];
    if (typeof val === "string") {
      bytes += val.length * 2;
    } else if (Array.isArray(val)) {
      bytes += estimateValueBytes(val);
    }
  }
  return bytes;
}

export function estimateBlocksBytes(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let total = 64;
  for (let i = 0; i < blocks.length; i++) {
    total += estimateBlockBytes(blocks[i]);
  }
  return total;
}

function valuesEqual(va, vb) {
  if (va === vb) return true;
  if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length) return false;
  for (let i = 0; i < va.length; i++) {
    if (!valuesEqual(va[i], vb[i])) return false;
  }
  return true;
}

export function blocksStructurallyEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ba = a[i];
    const bb = b[i];
    if (ba === bb) continue;
    if (!ba || !bb) return false;
    const keysA = Object.keys(ba);
    const keysB = Object.keys(bb);
    if (keysA.length !== keysB.length) return false;
    for (let k = 0; k < keysA.length; k++) {
      const key = keysA[k];
      if (!Object.prototype.hasOwnProperty.call(bb, key)) return false;
      if (!valuesEqual(ba[key], bb[key])) return false;
    }
  }
  return true;
}

export function classifyInlineAiEdit({
  mode = "create",
  action = "accept",
  blockId = null,
  blockIds = [],
  beforeMd = "",
  afterMd = "",
  blocks = [],
  insertedBlocks = [],
} = {}) {
  const totalExisting = Array.isArray(blocks) ? blocks.length : 0;
  const hasParsedList = Array.isArray(insertedBlocks) && insertedBlocks.length > 0;
  const insertedCount = hasParsedList ? insertedBlocks.length : 1;

  if (hasParsedList && insertedCount > 1) {
    return { isBulk: true };
  }

  if (mode === "blocks" && action === "replace") {
    const existingIds = new Set((blocks || []).map((b) => b?.id).filter(Boolean));
    const uniqueTargets = new Set(blockIds || []).size;
    const matchedRemoved = new Set((blockIds || []).filter((id) => existingIds.has(id))).size;
    const wholeNote =
      totalExisting <= 1 || (matchedRemoved > 0 && matchedRemoved >= totalExisting);
    return {
      isBulk: uniqueTargets > 1 || matchedRemoved > 1 || wholeNote,
    };
  }

  if (mode === "selection" && action === "replace") {
    const emptyBefore = !String(beforeMd || "").trim();
    const emptyAfter = !String(afterMd || "").trim();
    const target = blockId ? (blocks || []).find((b) => b?.id === blockId) : null;
    const insertedParagraph = !hasParsedList || insertedBlocks[0]?.type === "paragraph";
    const canMergeInline =
      insertedCount === 1 &&
      insertedParagraph &&
      (!target ||
        (target.type !== "code" &&
          target.type !== "math" &&
          target.type !== "table" &&
          target.type !== "image"));
    const actualSpan = canMergeInline
      ? 1
      : (emptyBefore ? 0 : 1) + insertedCount + (emptyAfter ? 0 : 1);
    const wholeNoteSelection = totalExisting <= 1 && emptyBefore && emptyAfter;
    return {
      isBulk: wholeNoteSelection || actualSpan > 1,
    };
  }

  if (mode === "create" && action === "accept") {
    const target = blockId ? (blocks || []).find((b) => b?.id === blockId) : null;
    const replacesNonEmptySoleBlock =
      totalExisting <= 1 &&
      Boolean(
        target &&
          (String(target.content || "").trim() ||
            String(target.raw || "").trim() ||
            (Array.isArray(target.rows) && target.rows.length))
      );
    return {
      isBulk: replacesNonEmptySoleBlock,
    };
  }

  return { isBulk: false };
}

/**
 * Block-based structured Markdown editor with inline formatting, collapse, drag-reorder, and AI edits.
 */
export class BlockEditor {
  constructor(
    {
      containerEl,
      selectionToolbarEl,
      boldBtn,
      italicBtn,
      strikeBtn,
      inlineCodeBtn,
      highlightBtn,
      colorSelBtn,
      inlineAiSelBtn = null,
      askAiSelBtn,
      formatBarEl = null,
      fmtUndoBtn = null,
      fmtRedoBtn = null,
      fmtHeadingBtn = null,
      fmtHeadingLabel = null,
      fmtBoldBtn = null,
      fmtItalicBtn = null,
      fmtStrikeBtn = null,
      fmtHighlightBtn = null,
      fmtColorBtn = null,
      fmtCodeBtn = null,
      fmtMathBtn = null,
      fmtLinkBtn = null,
      fmtBulletBtn = null,
      fmtNumberedBtn = null,
      fmtTodoBtn = null,
      fmtCodeBlockBtn = null,
      fmtMathBlockBtn = null,
      fmtTableBtn = null,
      fmtImageBtn = null,
      fmtImageInput = null,
      fmtMoreBtn = null,
      mathPopoverEl = null,
      mathPopoverInput = null,
      mathPopoverPreview = null,
      mathPopoverApply = null,
      mathPopoverCancel = null,
      mathPopoverDelete = null,
      linkPopoverEl,
      slashPopoverEl,
      blockMenuEl,
      blockSelectionBarEl,
      blockSelectionCountEl,
      blocksInlineAiBtn = null,
      blocksAskAiBtn,
      blocksColorBtn,
      blocksOutdentBtn,
      blocksDupBtn,
      blocksDelBtn,
      blocksClearBtn,
      blockMarqueeEl,
    },
    {
      getPages,
      onDirty,
      onOpenLink,
      onCreatePage,
      onCollapseChange,
      onSavePastedImage,
      onResolveImageUrl,
      getCachedImageUrl,
      onAskAiBlock,
      onAskAiBlocks,
      onAskAiSelection,
      onCopyBlockLink,
      onBlockSelectionChange,
      onImagesRemoved,
      onImagesRestored,
      onParseMarkdown = null,
      onToast = null,
      searchPagesRemote = null,
      invoke = null,
      getCurrentFile = null,
      onOpenAiSettings = null,
      onContinueInlineAiInSidebar = null,
      isAiSidebarStreaming = null,
      ensureBulkAiRollbackReady = null,
      getDocContext = null,
    }
  ) {
    this.containerEl = containerEl;
    this.selectionToolbarEl = selectionToolbarEl;
    this.selBoldBtn = boldBtn;
    this.selItalicBtn = italicBtn;
    this.selStrikeBtn = strikeBtn;
    this.selCodeBtn = inlineCodeBtn;
    this.selHighlightBtn = highlightBtn;
    this.colorSelBtn = colorSelBtn;
    this.formatBarEl = formatBarEl;
    this.fmtUndoBtn = fmtUndoBtn;
    this.fmtRedoBtn = fmtRedoBtn;
    this.fmtHeadingBtn = fmtHeadingBtn;
    this.fmtHeadingLabel = fmtHeadingLabel;
    this.fmtBoldBtn = fmtBoldBtn;
    this.fmtItalicBtn = fmtItalicBtn;
    this.fmtStrikeBtn = fmtStrikeBtn;
    this.fmtHighlightBtn = fmtHighlightBtn;
    this.fmtColorBtn = fmtColorBtn;
    this.fmtCodeBtn = fmtCodeBtn;
    this.fmtMathBtn = fmtMathBtn;
    this.fmtLinkBtn = fmtLinkBtn;
    this.fmtBulletBtn = fmtBulletBtn;
    this.fmtNumberedBtn = fmtNumberedBtn;
    this.fmtTodoBtn = fmtTodoBtn;
    this.fmtCodeBlockBtn = fmtCodeBlockBtn;
    this.fmtMathBlockBtn = fmtMathBlockBtn;
    this.fmtTableBtn = fmtTableBtn;
    this.fmtImageBtn = fmtImageBtn;
    this.fmtImageInput = fmtImageInput;
    this.fmtMoreBtn = fmtMoreBtn;
    this.mathPopoverEl = mathPopoverEl;
    this.mathPopoverInput = mathPopoverInput;
    this.mathPopoverPreview = mathPopoverPreview;
    this.mathPopoverApply = mathPopoverApply;
    this.mathPopoverCancel = mathPopoverCancel;
    this.mathPopoverDelete = mathPopoverDelete;
    this.slashPopoverEl = slashPopoverEl;
    this.blockMenuEl = blockMenuEl;
    this.blockSelectionBarEl = blockSelectionBarEl;
    this.blockSelectionCountEl = blockSelectionCountEl;
    this.blocksColorBtn = blocksColorBtn;
    this.blocksOutdentBtn = blocksOutdentBtn;
    this.blockMarqueeEl = blockMarqueeEl;

    this.getPages = getPages;
    this.onDirty = onDirty;
    this.onOpenLink = onOpenLink;
    this.onCreatePage = onCreatePage;
    this.onCollapseChange = onCollapseChange;
    this.onSavePastedImage = onSavePastedImage;
    this.onResolveImageUrl = onResolveImageUrl;
    this.getCachedImageUrl = getCachedImageUrl;
    this.onAskAiBlock = onAskAiBlock;
    this.onAskAiBlocks = onAskAiBlocks;
    this.onAskAiSelection = onAskAiSelection;
    this.onCopyBlockLink = onCopyBlockLink;
    this.onBlockSelectionChange = onBlockSelectionChange;
    this.onImagesRemoved = onImagesRemoved;
    this.onImagesRestored = onImagesRestored;
    this.onParseMarkdown = onParseMarkdown;
    this.onToast = onToast;
    this.invoke = invoke;
    this.getCurrentFile = getCurrentFile;
    this.onOpenAiSettings = onOpenAiSettings;
    this.onContinueInlineAiInSidebar = onContinueInlineAiInSidebar;
    this.isAiSidebarStreaming = isAiSidebarStreaming;
    this.ensureBulkAiRollbackReady = ensureBulkAiRollbackReady;
    this.getDocContext = getDocContext;
    this._spaceInlineAiDismissedId = null;

    this.blocks = [];
    this.docGen = 0;
    this._docRevision = 0;
    this.isRendering = false;
    this.autoDetectedCodeIds = new Set();
    this.editingMathIds = new Set();
    this.editingMermaidIds = new Set();
    this.collapsedIds = new Set();
    this.collapsedFrontmatterIds = new Set();
    this.rawFrontmatterIds = new Set();
    this._pastePlainNext = false;
    this._pastePlainTimer = null;
    this.selectedBlockIds = new Set();
    this.blockClipboard = null;
    this.lastSelectedBlockId = null;
    this._lastFocusedBlockId = null;
    this._formatBarSyncRaf = null;
    this._mathPopoverCtx = null;
    this.menuTargetBlockId = null;
    this.undoStack = [];
    this.redoStack = [];
    this._undoOverflowNotified = false;
    this.pointerDrag = null;
    this.tableResizeDrag = null;
    this.tableColResize = null;
    this.marquee = null;
    this.suppressNextBottomClick = false;
    this._lastSelectionSig = "";
    this.lastUsedColor = loadLastUsedColor();
    this._colorFlyoutTimer = null;
    this._cachedPagesRef = null;
    this._cachedPageLookup = null;
    this._renderChunkRaf = null;
    this._pendingRenderFlush = null;

    this.formatPopoverEl = document.createElement("div");
    this.formatPopoverEl.className = "popover format-dropdown-popover";
    this.formatPopoverEl.hidden = true;
    this.formatPopoverEl.setAttribute("role", "menu");
    document.body.appendChild(this.formatPopoverEl);

    this.colorPopoverEl = document.createElement("div");
    this.colorPopoverEl.className = "popover color-popover";
    this.colorPopoverEl.hidden = true;
    this.colorPopoverEl.setAttribute("role", "menu");
    this.colorPopoverEl.addEventListener("mouseenter", () => {
      clearTimeout(this._colorFlyoutTimer);
    });
    document.body.appendChild(this.colorPopoverEl);

    this.tableMenuEl = document.createElement("div");
    this.tableMenuEl.className = "popover table-menu";
    this.tableMenuEl.hidden = true;
    this.tableMenuEl.setAttribute("role", "menu");
    document.body.appendChild(this.tableMenuEl);
    this.activeTableSelection = null;

    this.dropIndicatorEl = document.createElement("div");
    this.dropIndicatorEl.className = "drop-indicator";
    this.dropIndicatorEl.hidden = true;
    document.body.appendChild(this.dropIndicatorEl);

    window.addEventListener("pointermove", (e) => {
      this.handleMarqueeMove(e);
      this.handlePointerMove(e);
      this.handleTableResizeMove(e);
      this.handleTableColResizeMove(e);
    });
    window.addEventListener("pointerup", (e) => {
      this.handleMarqueeUp(e);
      this.handlePointerUp(e);
      this.handleTableResizeUp(e);
      this.handleTableColResizeUp(e);
    });
    window.addEventListener("pointercancel", () => {
      this.cleanupMarquee();
      this.cleanupPointerDrag();
      this.cleanupTableResizeDrag();
      this.cleanupTableColResize(true);
    });
    window.addEventListener("resize", () => this.updateBlockSelectionBar());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (this.pointerDrag?.started) {
          e.preventDefault();
          this.cleanupPointerDrag();
        }
        if (this.tableResizeDrag) {
          e.preventDefault();
          this.cleanupTableResizeDrag();
        }
        if (this.tableColResize) {
          e.preventDefault();
          this.cleanupTableColResize(true);
        }
        if (!this.tableMenuEl.hidden) {
          e.preventDefault();
          this.closeTableMenu();
        }
        if (!this.colorPopoverEl.hidden) {
          e.preventDefault();
          this.closeColorPopover();
        }
        if (!this.formatPopoverEl.hidden) {
          e.preventDefault();
          this.closeFormatPopover();
        }
        if (this.mathPopoverEl && !this.mathPopoverEl.hidden) {
          e.preventDefault();
          this.closeMathPopover();
        }
        if (this.inlineAi?.isOpen()) {
          e.preventDefault();
          if (this.inlineAi.isStreaming) {
            this.inlineAi.stop();
          } else {
            this.closeInlineAi(true);
          }
          return;
        }
        if (!this.blockMenuEl.hidden) {
          e.preventDefault();
          this.closeBlockMenu();
          return;
        }
        if (this.selectedBlockIds.size > 0) {
          e.preventDefault();
          this.clearBlockSelection();
        }
      }
      if (!this.tableMenuEl.hidden && this.activeTableSelection) {
        if (
          (e.ctrlKey || e.metaKey) &&
          !e.shiftKey &&
          !e.altKey &&
          e.key.toLowerCase() === "d"
        ) {
          e.preventDefault();
          const sel = this.activeTableSelection;
          this.closeTableMenu();
          if (sel.type === "col") {
            this.duplicateTableColumn(sel.blockId, sel.index);
          } else if (sel.type === "row") {
            this.duplicateTableRow(sel.blockId, sel.index);
          }
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const items = Array.from(
            this.tableMenuEl.querySelectorAll(".popover-item:not(:disabled)")
          );
          if (items.length > 0) {
            e.preventDefault();
            const curIdx = items.findIndex((el) => el.classList.contains("selected"));
            items.forEach((el) => el.classList.remove("selected"));
            const step = e.key === "ArrowDown" ? 1 : -1;
            const nextIdx =
              curIdx < 0
                ? step > 0
                  ? 0
                  : items.length - 1
                : (curIdx + step + items.length) % items.length;
            items[nextIdx].classList.add("selected");
            items[nextIdx].scrollIntoView({ block: "nearest" });
          }
          return;
        }
        if (e.key === "Enter") {
          const activeItem = this.tableMenuEl.querySelector(".popover-item.selected:not(:disabled)");
          if (activeItem) {
            e.preventDefault();
            activeItem.click();
          }
        }
      }
    });

    const wireSelBarBtn = (btn, fn) => {
      if (!btn) return;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!btn.disabled) fn();
      });
    };
    wireSelBarBtn(blocksInlineAiBtn, () => {
      const selected = this.getSelectedBlocks();
      if (!selected.length) return;
      const firstRow = this.containerEl.querySelector(
        `.block-row[data-id="${CSS.escape(selected[0].block.id)}"]`
      );
      const anchorRect = (firstRow?.querySelector(".block-main") || firstRow)?.getBoundingClientRect() || {
        left: 120,
        top: 120,
        bottom: 148,
      };
      this.openInlineAi({
        mode: "blocks",
        trigger: "selection_bar",
        blockIds: selected.map((s) => s.block.id),
        selectedBlocksText: selected.map((s) => s.block.content || s.block.raw || "").filter(Boolean).join("\n\n"),
        anchorRect,
      });
    });
    wireSelBarBtn(blocksAskAiBtn, () => this.onAskAiBlocks?.(this.getSelectedBlocksForAi()));
    wireSelBarBtn(blocksColorBtn, () => {
      if (!this.selectedBlockIds.size || !blocksColorBtn) return;
      const firstId = Array.from(this.selectedBlockIds)[0];
      const firstBlock = this.blocks.find((b) => b.id === firstId);
      this.openColorPopover({
        mode: "blocks",
        anchorRect: blocksColorBtn.getBoundingClientRect(),
        sideFlyout: false,
        activeColor: this.selectedBlockIds.size === 1 ? firstBlock?.color || "" : "",
        activeBg: this.selectedBlockIds.size === 1 ? firstBlock?.bg || "" : "",
        onPick: (kind, value) => {
          this.closeColorPopover();
          this.applyColorToBlocks(Array.from(this.selectedBlockIds), kind, value);
        },
      });
    });
    wireSelBarBtn(blocksOutdentBtn, () => this.outdentSelectedBlocks(1));
    wireSelBarBtn(blocksDupBtn, () => this.duplicateSelectedBlocks());
    wireSelBarBtn(blocksDelBtn, () => this.deleteSelectedBlocks());
    wireSelBarBtn(blocksClearBtn, () => this.clearBlockSelection());

    this.slashState = {
      active: false,
      blockId: null,
      selectedIndex: 0,
      filtered: [],
    };

    this.linkAutocomplete = new LinkAutocomplete(linkPopoverEl, {
      getPages: this.getPages,
      searchPagesRemote,
      onCreatePage: this.onCreatePage,
      onInserted: (editableEl) => {
        const idx = this.findBlockIndexByEl(editableEl);
        if (idx !== -1) {
          this.pushUndoSnapshot();
          this.syncEditableElToBlock(editableEl, idx);
          this.onDirty();
        }
      },
    });

    boldBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.toggleInlineTag("STRONG");
    });

    italicBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.toggleInlineTag("EM");
    });

    strikeBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.toggleInlineTag("DEL");
    });

    inlineCodeBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.toggleInlineTag("CODE");
    });

    highlightBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      this.toggleInlineTag("MARK");
    });

    colorSelBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!this.colorPopoverEl.hidden && this.colorPopoverEl.dataset.mode === "inline") {
        this.closeColorPopover();
        return;
      }
      const { color, bg } = this.getActiveInlineColorState();
      this.openColorPopover({
        mode: "inline",
        anchorRect: colorSelBtn.getBoundingClientRect(),
        sideFlyout: false,
        activeColor: color,
        activeBg: bg,
        onPick: (kind, value) => {
          this.closeColorPopover();
          this.applyInlineColor(kind, value);
        },
      });
    });

    inlineAiSelBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
      const range = sel.getRangeAt(0);
      const editable = (
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement
      )?.closest(".block-editable");
      if (!editable || !this.containerEl.contains(editable) || !editable.contains(range.endContainer)) {
        return;
      }
      this.syncAllEditableFromDom();
      const idx = this.findBlockIndexByEl(editable);
      if (idx === -1) return;
      const block = this.blocks[idx];
      const { before, after } = extractInlineMdBeforeAndAfterCaret(editable);
      const selWrap = document.createElement("div");
      selWrap.appendChild(range.cloneContents());
      const selectedMd = domToInlineMarkdown(selWrap);
      if (!selectedMd.trim()) return;
      const anchorRect = range.getBoundingClientRect();
      this.hideSelectionToolbar();
      this.openInlineAi({
        mode: "selection",
        trigger: "toolbar",
        blockId: block.id,
        beforeMd: before,
        selectedMd,
        afterMd: after,
        anchorRect,
      });
    });

    askAiSelBtn?.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const selCtx = this.getSelectedTextContext();
      if (selCtx) {
        this.hideSelectionToolbar();
        this.onAskAiSelection?.(selCtx);
      }
    });

    document.addEventListener("selectionchange", () => {
      this.updateSelectionToolbar();
      this.scheduleFormatBarSync();
    });

    this.containerEl.addEventListener("focusin", (e) => {
      const row = e.target?.closest?.(".block-row");
      if (row?.dataset?.id) {
        this._lastFocusedBlockId = row.dataset.id;
      }
      this.scheduleFormatBarSync();
    });
    this.containerEl.addEventListener("keyup", () => this.scheduleFormatBarSync());
    this.containerEl.addEventListener("mouseup", () => this.scheduleFormatBarSync());
    this.containerEl.addEventListener("input", () => this.scheduleFormatBarSync());

    this.initFormatBar();
    this.initMathPopover();
    this.inlineAi =
      typeof document !== "undefined"
        ? new InlineAiController(
            {
              containerEl: this.containerEl,
              scrollEl: this.containerEl.closest?.(".editor-scroll") || null,
            },
            {
              invoke: this.invoke,
              getNoteContext: () => ({
                currentFile: this.getCurrentFile?.() || "",
              }),
              onApplyResult: (res) => this.applyInlineAiResult(res),
              onContinueInSidebar: (payload) => this.onContinueInlineAiInSidebar?.(payload),
              onOpenAiSettings: () => this.onOpenAiSettings?.(),
              onSpaceDismissed: (bid, restoreFocus) => {
                if (bid) {
                  this._spaceInlineAiDismissedId = bid;
                  if (restoreFocus) {
                    this.focusBlock(bid, "end");
                  }
                }
              },
              onToast: this.onToast,
              isSidebarStreaming: () => Boolean(this.isAiSidebarStreaming?.()),
            }
          )
        : null;

    document.addEventListener("mousedown", (e) => {
      if (!this.slashPopoverEl.hidden && !this.slashPopoverEl.contains(e.target)) {
        this.closeSlashMenu();
      }
      if (
        !this.blockMenuEl.hidden &&
        !this.blockMenuEl.contains(e.target) &&
        !this.colorPopoverEl.contains(e.target)
      ) {
        this.closeBlockMenu();
      }
      if (!this.tableMenuEl.hidden && !this.tableMenuEl.contains(e.target)) {
        this.closeTableMenu();
      }
      if (
        !this.formatPopoverEl.hidden &&
        !this.formatPopoverEl.contains(e.target) &&
        (!this.fmtHeadingBtn || !this.fmtHeadingBtn.contains(e.target)) &&
        (!this.fmtMoreBtn || !this.fmtMoreBtn.contains(e.target))
      ) {
        this.closeFormatPopover();
      }
      if (
        this.mathPopoverEl &&
        !this.mathPopoverEl.hidden &&
        !this.mathPopoverEl.contains(e.target) &&
        !e.target.closest?.(".sw-inline-math") &&
        !e.target.closest?.(".math-ac-popover") &&
        (!this.fmtMathBtn || !this.fmtMathBtn.contains(e.target))
      ) {
        this.closeMathPopover();
      }
      if (
        !this.colorPopoverEl.hidden &&
        !this.colorPopoverEl.contains(e.target) &&
        !this.blockMenuEl.contains(e.target) &&
        (!this.colorSelBtn || !this.colorSelBtn.contains(e.target)) &&
        (!this.fmtColorBtn || !this.fmtColorBtn.contains(e.target)) &&
        (!this.blocksColorBtn || !this.blocksColorBtn.contains(e.target))
      ) {
        this.closeColorPopover();
      }
    });

    document.addEventListener("paste", (e) => {
      const scrollEl = this.containerEl.closest(".editor-scroll");
      if (!scrollEl || scrollEl.hidden) return;
      const target = e.target;
      if (
        target?.closest(".block-editable, .table-cell-editable, .ai-input") ||
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA"
      ) {
        return;
      }
      const imgFile = extractClipboardImage(e.clipboardData);
      if (!imgFile) return;
      e.preventDefault();
      const activeImageRow = document.activeElement?.closest?.(".block-row");
      this.insertImageFromFile(imgFile, activeImageRow?.dataset?.id || null);
    });

    const scrollEl = this.containerEl.closest(".editor-scroll");
    if (scrollEl) {
      scrollEl.addEventListener("dragover", (e) => {
        if (this.pointerDrag || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
      });
      scrollEl.addEventListener("drop", (e) => {
        if (this.pointerDrag) return;
        const imgFile = extractClipboardImage(e.dataTransfer);
        if (!imgFile) return;
        e.preventDefault();
        const row = e.target?.closest?.(".block-row");
        this.insertImageFromFile(imgFile, row?.dataset?.id || null);
      });
      const pointerOnScrollbar = (e) => {
        const rect = scrollEl.getBoundingClientRect();
        const onVertical =
          scrollEl.scrollHeight > scrollEl.clientHeight + 1 &&
          e.clientX >= rect.left + scrollEl.clientWidth - 1;
        const onHorizontal =
          scrollEl.scrollWidth > scrollEl.clientWidth + 1 &&
          e.clientY >= rect.top + scrollEl.clientHeight - 1;
        return onVertical || onHorizontal;
      };
      scrollEl.addEventListener("scroll", () => {
        this.updateBlockSelectionBar();
        if (this.marquee?.active) {
          this.updateMarqueeSelection(this.marquee.lastClientX, this.marquee.lastClientY);
        }
      }, { passive: true });
      scrollEl.addEventListener("pointerdown", (e) => {
        if (
          e.button !== 0 ||
          pointerOnScrollbar(e) ||
          e.target.closest(".block-row, .doc-header, .backlinks-section, .popover, .block-selection-bar")
        ) {
          return;
        }
        this.cleanupMarquee();
        const scrollRect = scrollEl.getBoundingClientRect();
        this.marquee = {
          startContentX: e.clientX - scrollRect.left + scrollEl.scrollLeft,
          startContentY: e.clientY - scrollRect.top + scrollEl.scrollTop,
          startClientX: e.clientX,
          startClientY: e.clientY,
          lastClientX: e.clientX,
          lastClientY: e.clientY,
          additive: e.ctrlKey || e.metaKey || e.shiftKey,
          active: false,
          baseSelection: new Set(this.selectedBlockIds),
          scrollRaf: null,
        };
      });
      scrollEl.addEventListener("mousedown", (e) => {
        if (pointerOnScrollbar(e)) return;
        if (
          e.button === 0 &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.target.closest(".block-row") &&
          this.selectedBlockIds.size > 0
        ) {
          this.clearBlockSelection();
        }
      });
    }

    // Direct drag from highlighted block body (when already selected via Ctrl/Shift+Click)
    this.containerEl.addEventListener(
      "pointerdown",
      (e) => {
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        if (this.selectedBlockIds.size === 0) return;
        const row = e.target.closest(".block-row");
        if (!row || !this.selectedBlockIds.has(row.dataset.id)) return;
        if (
          e.target.closest(
            ".gutter-btn, .heading-toggle, .collapsed-badge, .code-copy-btn, .code-lang-select, .table-expand-btn, .table-col-handle, .table-row-handle, .table-col-resizer, .block-frontmatter-card button, .block-frontmatter-card input, .block-frontmatter-card textarea"
          )
        ) {
          return;
        }

        e.preventDefault();
        e.stopPropagation();
        const blockId = row.dataset.id;
        const idx = Number(row.dataset.idx);
        const mainEl = row.querySelector(".block-main");
        const mainRect = mainEl ? mainEl.getBoundingClientRect() : row.getBoundingClientRect();
        this.cleanupPointerDrag();
        this.pointerDrag = {
          sourceKind: "body",
          blockId,
          sourceIdx: idx,
          dragCount: 1,
          pointerId: e.pointerId,
          captureEl: null,
          startX: e.clientX,
          startY: e.clientY,
          grabOffsetX: Math.max(0, Math.min(180, e.clientX - mainRect.left)),
          grabOffsetY: Math.max(0, Math.min(32, e.clientY - mainRect.top)),
          lastClientX: e.clientX,
          lastClientY: e.clientY,
          started: false,
          btnRect: mainRect,
          ghostEl: null,
          insertIndex: null,
          scrollRaf: null,
        };
      },
      true
    );

    // Ctrl+Click / Shift+Click multi-block selection
    this.containerEl.addEventListener(
      "mousedown",
      (e) => {
        if (e.button !== 0) return;
        const row = e.target.closest(".block-row");
        if (!row) return;

        const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
        const shiftRange = e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && this.selectedBlockIds.size > 0;

        if (mod || shiftRange) {
          if (
            e.target.closest(
              ".heading-toggle, .collapsed-badge, .code-copy-btn, .code-lang-select, .gutter-btn, .table-expand-btn, .table-col-handle, .table-row-handle, .table-col-resizer, .block-frontmatter-card button, .block-frontmatter-card input, .block-frontmatter-card textarea"
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          if (document.activeElement && this.containerEl.contains(document.activeElement)) {
            document.activeElement.blur();
          }
          window.getSelection()?.removeAllRanges();
          this.closeBlockMenu();
          this.closeSlashMenu();
          this.hideSelectionToolbar();
          this.toggleBlockSelection(row.dataset.id, e.shiftKey);
          return;
        }

        if (this.selectedBlockIds.size > 0) {
          if (this.selectedBlockIds.has(row.dataset.id)) {
            return;
          }
          this.clearBlockSelection();
        }
      },
      true
    );
  }

  cancelPendingRender() {
    if (this._renderChunkRaf) {
      cancelAnimationFrame(this._renderChunkRaf);
      this._renderChunkRaf = null;
    }
    this._pendingRenderFlush = null;
    cancelMathHydration(this.containerEl);
  }

  flushPendingRender() {
    if (this._renderChunkRaf) {
      cancelAnimationFrame(this._renderChunkRaf);
      this._renderChunkRaf = null;
    }
    const fn = this._pendingRenderFlush;
    this._pendingRenderFlush = null;
    if (fn) {
      fn();
    }
  }

  getPageLookup() {
    const pages = this.getPages();
    if (pages !== this._cachedPagesRef || !this._cachedPageLookup) {
      this._cachedPagesRef = pages;
      this._cachedPageLookup = buildPageLookup(pages);
    }
    return this._cachedPageLookup;
  }

  getDocRevision() {
    return this._docRevision;
  }

  loadDocument(blocks, collapsedIndices = []) {
    this.cancelPendingRender();
    this.docGen += 1;
    this._docRevision += 1;
    this.blocks = blocks?.length
      ? cloneBlocks(blocks)
      : [{ id: genBlockId(), type: "paragraph", content: "" }];
    this.autoDetectedCodeIds = new Set();
    this.editingMathIds = new Set();
    this.editingMermaidIds = new Set();
    this._lastFocusedBlockId = this.blocks[0]?.id || null;
    for (const b of this.blocks) {
      if (b.type === "code") this.autoDetectedCodeIds.add(b.id);
    }
    this.collapsedIds = new Set();
    this.collapsedFrontmatterIds = new Set();
    this.rawFrontmatterIds = new Set();
    this.selectedBlockIds.clear();
    this.lastSelectedBlockId = null;
    this.menuTargetBlockId = null;
    this.containerEl.classList.remove("has-block-selection");
    this.cleanupMarquee();
    this.suppressNextBottomClick = false;
    for (const idx of collapsedIndices || []) {
      const b = this.blocks[idx];
      if (b && b.type === "heading") {
        this.collapsedIds.add(b.id);
      }
    }
    this.undoStack = [];
    this.redoStack = [];
    this._undoOverflowNotified = false;
    this.cleanupPointerDrag();
    this.cleanupTableResizeDrag();
    this.cleanupTableColResize(false);
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.closeTableMenu();
    this.closeColorPopover();
    this.closeFormatPopover();
    this.closeMathPopover();
    this.closeInlineAi(false);
    this.linkAutocomplete.close();
    this.hideSelectionToolbar();
    this.render();
    this.notifyBlockSelectionChange();
    this.updateBlockSelectionBar();
    this.scheduleFormatBarSync();
  }

  isInteracting() {
    return Boolean(
      this.pointerDrag?.started ||
        this.marquee?.active ||
        this.tableResizeDrag ||
        this.tableColResize
    );
  }

  captureViewState() {
    this.syncAllEditableFromDom();
    const scrollEl = this.containerEl.closest(".editor-scroll");
    const scrollTop = scrollEl ? scrollEl.scrollTop : 0;

    const occByKey = new Map();
    const collapsedHeadings = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (b.type !== "heading") continue;
      const key = `${b.level}::${(b.content || "").trim()}`;
      const occ = occByKey.get(key) || 0;
      occByKey.set(key, occ + 1);
      if (this.collapsedIds.has(b.id)) {
        collapsedHeadings.push({ key, occ, idx: i, level: b.level });
      }
    }

    let focus = null;
    const active = document.activeElement;
    const row = active?.closest?.(".block-row");
    if (row && this.containerEl.contains(row)) {
      const blockIdx = this.blocks.findIndex((b) => b.id === row.dataset.id);
      if (blockIdx !== -1) {
        const block = this.blocks[blockIdx];
        const base = {
          blockIdx,
          anchorId: block.block_id || null,
          type: block.type,
          content: block.content || "",
        };
        if (active.classList.contains("block-editable")) {
          focus = { ...base, kind: "editable", charOffset: getCaretOffsetInText(active) };
        } else if (active.classList.contains("code-textarea")) {
          focus = {
            ...base,
            kind: "code",
            selectionStart: active.selectionStart ?? 0,
            selectionEnd: active.selectionEnd ?? 0,
          };
        } else if (active.classList.contains("raw-markdown-textarea")) {
          focus = {
            ...base,
            kind: "raw",
            selectionStart: active.selectionStart ?? 0,
            selectionEnd: active.selectionEnd ?? 0,
          };
        } else if (active.classList.contains("math-textarea")) {
          focus = {
            ...base,
            kind: "math",
            selectionStart: active.selectionStart ?? 0,
            selectionEnd: active.selectionEnd ?? 0,
          };
        } else if (active.classList.contains("table-cell-editable")) {
          focus = {
            ...base,
            kind: "table",
            row: Number(active.dataset.row) || 0,
            col: Number(active.dataset.col) || 0,
            charOffset: getCaretOffsetInText(active),
          };
        } else {
          focus = { ...base, kind: "card" };
        }
      }
    }

    return { scrollTop, collapsedHeadings, focus };
  }

  hotReloadDocument(blocks, viewState = null) {
    this.syncAllEditableFromDom();
    this.pushUndoSnapshot();

    const prevFm = this.blocks.find((b) => b.type === "frontmatter");
    const fmWasCollapsed = Boolean(prevFm && this.collapsedFrontmatterIds.has(prevFm.id));
    const fmWasRaw = Boolean(prevFm && this.rawFrontmatterIds.has(prevFm.id));

    this.docGen += 1;
    this._docRevision += 1;
    this.blocks = blocks?.length
      ? cloneBlocks(blocks)
      : [{ id: genBlockId(), type: "paragraph", content: "" }];
    this.autoDetectedCodeIds = new Set();
    this.editingMathIds = new Set();
    this.editingMermaidIds = new Set();
    this._lastFocusedBlockId = this.blocks[0]?.id || null;
    for (const b of this.blocks) {
      if (b.type === "code") this.autoDetectedCodeIds.add(b.id);
    }

    this.collapsedIds = new Set();
    this.collapsedFrontmatterIds = new Set();
    this.rawFrontmatterIds = new Set();
    const nextFm = this.blocks.find((b) => b.type === "frontmatter");
    if (nextFm) {
      if (fmWasCollapsed) this.collapsedFrontmatterIds.add(nextFm.id);
      if (fmWasRaw) this.rawFrontmatterIds.add(nextFm.id);
    }
    this.selectedBlockIds.clear();
    this.lastSelectedBlockId = null;
    this.menuTargetBlockId = null;
    this.containerEl.classList.remove("has-block-selection");
    this.cleanupMarquee();
    this.suppressNextBottomClick = false;

    if (viewState?.collapsedHeadings?.length) {
      const headingsByKeyOcc = new Map();
      const occByKey = new Map();
      for (let i = 0; i < this.blocks.length; i++) {
        const b = this.blocks[i];
        if (b.type !== "heading") continue;
        const key = `${b.level}::${(b.content || "").trim()}`;
        const occ = occByKey.get(key) || 0;
        occByKey.set(key, occ + 1);
        headingsByKeyOcc.set(`${key}#${occ}`, b.id);
      }

      for (const ch of viewState.collapsedHeadings) {
        const byKey = headingsByKeyOcc.get(`${ch.key}#${ch.occ}`);
        if (byKey) {
          this.collapsedIds.add(byKey);
          continue;
        }
        const byIdx = this.blocks[ch.idx];
        if (byIdx && byIdx.type === "heading" && byIdx.level === ch.level) {
          this.collapsedIds.add(byIdx.id);
        }
      }
    }

    this.cleanupPointerDrag();
    this.cleanupTableResizeDrag();
    this.cleanupTableColResize(false);
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.closeTableMenu();
    this.closeColorPopover();
    this.closeFormatPopover();
    this.closeMathPopover();
    this.closeInlineAi(false);
    this.linkAutocomplete.close();
    this.hideSelectionToolbar();
    this.render();
    this.notifyBlockSelectionChange();
    this.updateBlockSelectionBar();
    this.scheduleFormatBarSync();

    const scrollEl = this.containerEl.closest(".editor-scroll");
    const targetScrollTop = typeof viewState?.scrollTop === "number" ? viewState.scrollTop : null;

    if (viewState?.focus && this.blocks.length) {
      const f = viewState.focus;
      let target = null;

      if (f.anchorId) {
        target = this.blocks.find((b) => b.block_id === f.anchorId) || null;
      }
      if (!target && f.blockIdx >= 0 && f.blockIdx < this.blocks.length) {
        const cand = this.blocks[f.blockIdx];
        if (cand.type === f.type) {
          target = cand;
        }
      }
      if (!target) {
        let bestDist = Infinity;
        for (let i = 0; i < this.blocks.length; i++) {
          const b = this.blocks[i];
          if (b.type === f.type && (b.content || "") === f.content) {
            const dist = Math.abs(i - f.blockIdx);
            if (dist < bestDist) {
              bestDist = dist;
              target = b;
            }
          }
        }
      }
      if (!target) {
        const clampedIdx = Math.min(this.blocks.length - 1, Math.max(0, f.blockIdx));
        target = this.blocks[clampedIdx];
      }

      if (target) {
        const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(target.id)}"]`);
        if (row) {
          if (f.kind === "editable") {
            const ed = row.querySelector(".block-editable");
            if (ed) {
              setCaretAtCharOffset(ed, f.charOffset || 0, true);
            }
          } else if (f.kind === "code") {
            const ta = row.querySelector(".code-textarea");
            if (ta) {
              ta.focus({ preventScroll: true });
              const start = Math.min(f.selectionStart || 0, ta.value.length);
              const end = Math.min(f.selectionEnd || 0, ta.value.length);
              ta.setSelectionRange(start, end);
            }
          } else if (f.kind === "raw") {
            const ta = row.querySelector(".raw-markdown-textarea");
            if (ta) {
              ta.focus({ preventScroll: true });
              const start = Math.min(f.selectionStart || 0, ta.value.length);
              const end = Math.min(f.selectionEnd || 0, ta.value.length);
              ta.setSelectionRange(start, end);
            }
          } else if (f.kind === "math") {
            const ta = row.querySelector(".math-textarea");
            if (ta) {
              ta.focus({ preventScroll: true });
              const start = Math.min(f.selectionStart || 0, ta.value.length);
              const end = Math.min(f.selectionEnd || 0, ta.value.length);
              ta.setSelectionRange(start, end);
            }
          } else if (f.kind === "table") {
            const cell =
              row.querySelector(
                `.table-cell-editable[data-row="${f.row}"][data-col="${f.col}"]`
              ) || row.querySelector(".table-cell-editable");
            if (cell) {
              setCaretAtCharOffset(cell, f.charOffset || 0, true);
            }
          } else {
            const card = row.querySelector(".block-image-card, .block-divider-card");
            if (card) card.focus({ preventScroll: true });
          }
        }
      }
    }

    if (scrollEl && targetScrollTop !== null) {
      scrollEl.scrollTop = targetScrollTop;
      requestAnimationFrame(() => {
        if (scrollEl.isConnected) {
          scrollEl.scrollTop = targetScrollTop;
        }
      });
    }
  }

  getBlocksReadOnly() {
    return this.blocks;
  }

  getBlocks() {
    this.syncAllEditableFromDom();
    return cloneBlocks(this.blocks);
  }

  getCollapsedIndices() {
    const indices = [];
    this.blocks.forEach((b, idx) => {
      if (b.type === "heading" && this.collapsedIds.has(b.id)) {
        indices.push(idx);
      }
    });
    return indices;
  }

  refreshLinkStyles() {
    const lookup = this.getPageLookup();
    this.containerEl.querySelectorAll(".page-link").forEach((span) => {
      const target = span.dataset.target || "";
      span.classList.toggle("page-link-missing", !lookup.has(target));
    });
  }

  areVisibleHeadingsCollapsed() {
    const { visible } = this.computeVisibility();
    let hasVisibleHeading = false;
    for (let i = 0; i < this.blocks.length; i++) {
      if (!visible[i]) continue;
      const b = this.blocks[i];
      if (b.type === "heading") {
        hasVisibleHeading = true;
        if (!this.collapsedIds.has(b.id)) {
          return false;
        }
      }
    }
    return hasVisibleHeading;
  }

  toggleCollapseAll() {
    if (this.areVisibleHeadingsCollapsed()) {
      this.expandAll();
    } else {
      this.collapseAll();
    }
  }

  collapseAll() {
    for (const b of this.blocks) {
      if (b.type === "heading") this.collapsedIds.add(b.id);
    }
    this.render();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  expandAll() {
    this.collapsedIds.clear();
    this.render();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  _totalHistoryBytes() {
    let total = 0;
    for (let i = 0; i < this.undoStack.length; i++) {
      total += this.undoStack[i].bytes || 0;
    }
    for (let i = 0; i < this.redoStack.length; i++) {
      total += this.redoStack[i].bytes || 0;
    }
    return total;
  }

  _trimHistoryBudget(preferDropRedo = false) {
    while (this.undoStack.length > MAX_HISTORY_ENTRIES) {
      this.undoStack.shift();
    }
    while (this.redoStack.length > MAX_HISTORY_ENTRIES) {
      this.redoStack.shift();
    }
    while (this._totalHistoryBytes() > MAX_HISTORY_BYTES) {
      if (preferDropRedo) {
        if (this.redoStack.length > 0) {
          this.redoStack.shift();
        } else if (this.undoStack.length > 0) {
          this.undoStack.shift();
        } else {
          break;
        }
      } else if (this.undoStack.length > 0) {
        this.undoStack.shift();
      } else if (this.redoStack.length > 0) {
        this.redoStack.shift();
      } else {
        break;
      }
    }
  }

  pushUndoSnapshot() {
    const last = this.undoStack[this.undoStack.length - 1];
    if (last && blocksStructurallyEqual(last.blocks, this.blocks)) {
      return;
    }
    const bytes = estimateBlocksBytes(this.blocks);
    this.redoStack = [];
    if (bytes > MAX_HISTORY_BYTES) {
      if (!this._undoOverflowNotified) {
        this._undoOverflowNotified = true;
        this.onToast?.("Undo snapshot skipped: note exceeds 8 MiB history limit", false);
      }
      this.scheduleFormatBarSync();
      return;
    }
    this._docRevision += 1;
    this.undoStack.push({
      blocks: cloneBlocks(this.blocks),
      collapsed: Array.from(this.collapsedIds),
      bytes,
    });
    this._trimHistoryBudget(true);
    this.scheduleFormatBarSync();
  }

  notifyImageSrcDiff(beforeSrcs, afterSrcs) {
    const removed = [];
    for (const src of beforeSrcs) {
      if (!afterSrcs.has(src)) removed.push(src);
    }
    const restored = [];
    for (const src of afterSrcs) {
      if (!beforeSrcs.has(src)) restored.push(src);
    }
    if (removed.length) this.onImagesRemoved?.(removed);
    if (restored.length) this.onImagesRestored?.(restored);
  }

  undo() {
    if (!this.undoStack.length) return false;
    this.syncAllEditableFromDom();
    const prev = this.undoStack.pop();
    const curBytes = estimateBlocksBytes(this.blocks);
    if (curBytes > MAX_HISTORY_BYTES) {
      this.redoStack = [];
      this.onToast?.("Redo unavailable: current note state exceeds 8 MiB history limit", false);
    } else {
      this.redoStack.push({
        blocks: cloneBlocks(this.blocks),
        collapsed: Array.from(this.collapsedIds),
        bytes: curBytes,
      });
      this._trimHistoryBudget(false);
    }
    const hasImg =
      this.blocks.some((b) => b.type === "image") ||
      (prev.blocks || []).some((b) => b.type === "image");
    const beforeSrcs = hasImg ? collectLocalImageSrcs(this.blocks) : null;
    this._docRevision += 1;
    this.blocks = cloneBlocks(prev.blocks);
    this.collapsedIds = new Set(prev.collapsed);
    if (hasImg) {
      this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
    }
    this.render();
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
    this.scheduleFormatBarSync();
    return true;
  }

  redo() {
    if (!this.redoStack.length) return false;
    this.syncAllEditableFromDom();
    const next = this.redoStack.pop();
    const curBytes = estimateBlocksBytes(this.blocks);
    if (curBytes > MAX_HISTORY_BYTES) {
      this.undoStack = [];
      this.onToast?.("Undo unavailable: current note state exceeds 8 MiB history limit", false);
    } else {
      this._docRevision += 1;
    this.undoStack.push({
        blocks: cloneBlocks(this.blocks),
        collapsed: Array.from(this.collapsedIds),
        bytes: curBytes,
      });
      this._trimHistoryBudget(true);
    }
    const hasImg =
      this.blocks.some((b) => b.type === "image") ||
      (next.blocks || []).some((b) => b.type === "image");
    const beforeSrcs = hasImg ? collectLocalImageSrcs(this.blocks) : null;
    this._docRevision += 1;
    this.blocks = cloneBlocks(next.blocks);
    this.collapsedIds = new Set(next.collapsed);
    if (hasImg) {
      this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
    }
    this.render();
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
    this.scheduleFormatBarSync();
    return true;
  }

  syncEditableElToBlock(editableEl, idx) {
    const b = this.blocks[idx];
    if (!b || !editableEl) return;
    if (editableEl.classList.contains("table-cell-editable")) {
      const r = Number(editableEl.dataset.row);
      const c = Number(editableEl.dataset.col);
      if (b.type === "table" && Array.isArray(b.rows?.[r]) && c >= 0 && c < b.rows[r].length) {
        b.rows[r][c] = domToInlineMarkdown(editableEl);
      }
      return;
    }
    b.content = domToInlineMarkdown(editableEl);
  }

  syncAllEditableFromDom() {
    if (this.containerEl.dataset.docGen !== String(this.docGen)) return;
    if (this._pendingRenderFlush) {
      this.flushPendingRender();
    }
    const blockById = new Map();
    for (let i = 0; i < this.blocks.length; i++) {
      blockById.set(this.blocks[i].id, this.blocks[i]);
    }
    this.containerEl.querySelectorAll(".block-editable").forEach((el) => {
      const row = el.closest(".block-row");
      const id = row?.dataset.id;
      const b = blockById.get(id);
      if (b) {
        b.content = domToInlineMarkdown(el);
      }
    });
    this.containerEl.querySelectorAll(".raw-markdown-textarea").forEach((el) => {
      const row = el.closest(".block-row");
      const id = row?.dataset.id;
      const b = blockById.get(id);
      if (b && b.type === "raw_markdown") {
        b.raw = el.value;
      }
    });
    this.containerEl.querySelectorAll(".fm-raw-textarea").forEach((el) => {
      const row = el.closest(".block-row");
      const id = row?.dataset.id;
      const b = blockById.get(id);
      if (b && b.type === "frontmatter") {
        b.raw = el.value;
      }
    });
    this.containerEl.querySelectorAll(".math-textarea").forEach((el) => {
      const row = el.closest(".block-row");
      const id = row?.dataset.id;
      const b = blockById.get(id);
      if (b && b.type === "math") {
        b.content = el.value;
      }
    });
    this.containerEl.querySelectorAll(".table-cell-editable").forEach((el) => {
      const row = el.closest(".block-row");
      const id = row?.dataset.id;
      const b = blockById.get(id);
      const r = Number(el.dataset.row);
      const c = Number(el.dataset.col);
      if (b && b.type === "table" && Array.isArray(b.rows?.[r]) && c >= 0 && c < b.rows[r].length) {
        b.rows[r][c] = domToInlineMarkdown(el);
      }
    });
  }

  findBlockIndexByEl(el) {
    const row = el?.closest(".block-row");
    if (!row) return -1;
    const id = row.dataset.id;
    return this.blocks.findIndex((b) => b.id === id);
  }

  computeVisibility() {
    const visible = new Array(this.blocks.length).fill(true);
    const hiddenCounts = new Array(this.blocks.length).fill(0);
    const depths = new Array(this.blocks.length).fill(0);

    const headingStack = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      if (block.type === "heading") {
        while (headingStack.length > 0 && headingStack[headingStack.length - 1] >= block.level) {
          headingStack.pop();
        }
        depths[i] = Math.min(4, headingStack.length);
        headingStack.push(block.level);
      } else {
        const outdent = Math.max(0, Number(block.outdent) || 0);
        if (outdent > 0) {
          const popCount = Math.min(headingStack.length, outdent);
          for (let p = 0; p < popCount; p++) {
            headingStack.pop();
          }
        }
        depths[i] = Math.min(4, headingStack.length);
      }
    }

    let hiddenByDepth = null;
    let ownerIdx = -1;

    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i];

      if (hiddenByDepth !== null) {
        if (depths[i] <= hiddenByDepth) {
          hiddenByDepth = null;
          ownerIdx = -1;
        } else {
          visible[i] = false;
          if (ownerIdx !== -1) {
            hiddenCounts[ownerIdx] += 1;
          }
          continue;
        }
      }

      if (block.type === "heading" && this.collapsedIds.has(block.id)) {
        hiddenByDepth = depths[i];
        ownerIdx = i;
      }
    }

    return { visible, hiddenCounts, depths };
  }

  render(focusBlockId = null, caretMode = "end", charOffset = null) {
    this.cancelPendingRender();
    this.closeTableMenu();
    const lookup = this.getPageLookup();
    const { visible, hiddenCounts, depths } = this.computeVisibility();

    const visibleItems = [];
    const numberedStack = [];
    let focusVisibleIdx = -1;
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      const blkIndent = Math.max(0, Number(block.indent) || 0);
      let numberedSeq = 0;
      if (block.type === "numbered_list") {
        while (numberedStack.length && numberedStack[numberedStack.length - 1].indent > blkIndent) {
          numberedStack.pop();
        }
        const top = numberedStack[numberedStack.length - 1];
        const explicitStart =
          Number.isInteger(Number(block.start)) && Number(block.start) > 0
            ? Number(block.start)
            : null;
        if (top && top.indent === blkIndent) {
          numberedSeq = explicitStart ?? top.count + 1;
          top.count = numberedSeq;
        } else {
          numberedSeq = explicitStart ?? 1;
          numberedStack.push({ indent: blkIndent, count: numberedSeq });
        }
      } else if (
        (block.type === "bullet_list" || block.type === "todo" || blkIndent > 0) &&
        block.type !== "heading" &&
        block.type !== "frontmatter" &&
        block.type !== "raw_markdown" &&
        block.type !== "divider" &&
        block.type !== "table"
      ) {
        if (blkIndent === 0) {
          numberedStack.length = 0;
        } else {
          while (numberedStack.length && numberedStack[numberedStack.length - 1].indent >= blkIndent) {
            numberedStack.pop();
          }
        }
      } else {
        numberedStack.length = 0;
      }
      if (!visible[i]) continue;
      if (focusBlockId && block.id === focusBlockId) {
        focusVisibleIdx = visibleItems.length;
      }
      visibleItems.push({
        block,
        idx: i,
        hiddenCount: hiddenCounts[i],
        depth: depths[i],
        numberedSeq,
      });
    }

    const genSnapshot = this.docGen;
    const initialCount =
      visibleItems.length > 400
        ? Math.min(
            visibleItems.length,
            Math.max(160, focusVisibleIdx !== -1 ? focusVisibleIdx + 24 : 160)
          )
        : visibleItems.length;

    this.isRendering = true;
    try {
      this.containerEl.innerHTML = "";
      this.containerEl.dataset.docGen = String(genSnapshot);
      const frag = document.createDocumentFragment();
      for (let k = 0; k < initialCount; k++) {
        const item = visibleItems[k];
        frag.appendChild(
          this.createBlockRow(
            item.block,
            item.idx,
            item.hiddenCount,
            item.depth,
            lookup,
            item.numberedSeq
          )
        );
      }
      this.containerEl.appendChild(frag);
      hydrateMathElements(this.containerEl, {
        scrollRoot: this.containerEl.closest?.(".editor-scroll") || null,
        owner: this.containerEl,
      });
      hydrateMermaidElements(this.containerEl);
    } finally {
      this.isRendering = false;
    }

    if (this.selectedBlockIds.size > 0 || this.menuTargetBlockId) {
      this.syncSelectedClasses();
    }

    if (initialCount < visibleItems.length) {
      let cursor = initialCount;
      const mountBatch = (limit) => {
        if (this.docGen !== genSnapshot) return;
        this.isRendering = true;
        try {
          const frag = document.createDocumentFragment();
          const stop = limit === Infinity ? visibleItems.length : Math.min(visibleItems.length, cursor + limit);
          for (; cursor < stop; cursor++) {
            const item = visibleItems[cursor];
            frag.appendChild(
              this.createBlockRow(
                item.block,
                item.idx,
                item.hiddenCount,
                item.depth,
                lookup,
                item.numberedSeq
              )
            );
          }
          this.containerEl.appendChild(frag);
          hydrateMathElements(this.containerEl, {
            scrollRoot: this.containerEl.closest?.(".editor-scroll") || null,
            owner: this.containerEl,
          });
          hydrateMermaidElements(this.containerEl);
        } finally {
          this.isRendering = false;
        }
      };

      this._pendingRenderFlush = () => mountBatch(Infinity);

      const pumpChunks = () => {
        this._renderChunkRaf = null;
        if (this.docGen !== genSnapshot) {
          this._pendingRenderFlush = null;
          return;
        }
        mountBatch(200);
        if (cursor < visibleItems.length) {
          this._renderChunkRaf = requestAnimationFrame(pumpChunks);
        } else {
          this._pendingRenderFlush = null;
        }
      };
      this._renderChunkRaf = requestAnimationFrame(pumpChunks);
    }

    if (focusBlockId) {
      this.focusBlock(focusBlockId, caretMode, charOffset);
    }
    this.scheduleFormatBarSync();
  }

  ensureElementVisible(scrollEl, targetEl, padding = 16) {
    if (
      !scrollEl ||
      !targetEl ||
      typeof scrollEl.getBoundingClientRect !== "function" ||
      typeof targetEl.getBoundingClientRect !== "function"
    ) {
      return;
    }
    const viewRect = scrollEl.getBoundingClientRect();
    const elRect = targetEl.getBoundingClientRect();
    if (!viewRect || !elRect || viewRect.height <= 0 || elRect.height <= 0) {
      return;
    }
    const topLimit = viewRect.top + padding;
    const bottomLimit = viewRect.bottom - padding;
    if (elRect.top >= topLimit && elRect.bottom <= bottomLimit) {
      return;
    }
    if (elRect.top < topLimit) {
      scrollEl.scrollTop += elRect.top - topLimit;
    } else if (elRect.bottom > bottomLimit) {
      const neededDown = elRect.bottom - bottomLimit;
      const maxDown = Math.max(0, elRect.top - topLimit);
      scrollEl.scrollTop += Math.min(neededDown, maxDown);
    }
  }

  /**
   * Swaps a single `.block-math-card` in place for non-structural mode toggles,
   * preserving unrelated rows and keeping the focused editor visible without jumping centered cards.
   */
  updateMathCard(blockId, { focusBlockId = null, caretMode = "end", charOffset = null } = {}) {
    const idx = this.blocks.findIndex((b) => b.id === blockId);
    if (idx === -1 || this.blocks[idx]?.type !== "math") {
      return false;
    }
    this.flushPendingRender?.();
    const row = this.containerEl?.querySelector?.(`.block-row[data-id="${CSS.escape(blockId)}"]`);
    const oldCard = row?.querySelector?.(".block-math-card");
    if (!row || !oldCard) {
      this.render(focusBlockId, caretMode, charOffset);
      return true;
    }

    const scrollEl = this.containerEl?.closest?.(".editor-scroll") || null;
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : null;
    const prevScrollLeft = scrollEl ? scrollEl.scrollLeft : null;
    const genSnapshot = this.docGen;

    let newCard = null;
    this.isRendering = true;
    try {
      newCard = this.createMathCard(this.blocks[idx], idx);
      oldCard.replaceWith(newCard);
      if (
        !this.editingMathIds.has(blockId) &&
        newCard.querySelector?.('.math-card-display[data-latex]:not([data-math-rendered])')
      ) {
        hydrateMathElements(newCard, {
          scrollRoot: scrollEl,
          owner: newCard,
        });
      }
    } finally {
      this.isRendering = false;
    }

    if (this.docGen !== genSnapshot) {
      return false;
    }
    if (focusBlockId) {
      this.focusBlock(focusBlockId, caretMode, charOffset);
    }
    if (!focusBlockId) {
      if (scrollEl && prevScrollTop !== null) {
        scrollEl.scrollTop = prevScrollTop;
        if (prevScrollLeft !== null) {
          scrollEl.scrollLeft = prevScrollLeft;
        }
      }
    } else if (focusBlockId === blockId) {
      if (scrollEl && prevScrollTop !== null) {
        scrollEl.scrollTop = prevScrollTop;
        if (prevScrollLeft !== null) {
          scrollEl.scrollLeft = prevScrollLeft;
        }
      }
      const activeTarget = newCard.querySelector?.(".math-textarea") || newCard;
      this.ensureElementVisible(scrollEl, activeTarget, 16);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (this.docGen !== genSnapshot || !activeTarget?.isConnected) return;
          if (typeof document !== "undefined" && document.activeElement !== activeTarget) return;
          this.ensureElementVisible(scrollEl, activeTarget, 16);
        });
      }
    } else if (scrollEl && typeof document !== "undefined" && scrollEl.contains?.(document.activeElement)) {
      this.ensureElementVisible(scrollEl, document.activeElement, 16);
    }
    if (this.selectedBlockIds?.size > 0 || this.menuTargetBlockId) {
      this.syncSelectedClasses?.();
    }
    this.scheduleFormatBarSync?.();
    return true;
  }

  focusTableCell(blockId, rowIdx, colIdx, atEnd = false) {
    this.flushPendingRender();
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(blockId)}"]`);
    if (!row) return;
    const cellEl = row.querySelector(
      `.table-cell-editable[data-row="${rowIdx}"][data-col="${colIdx}"]`
    );
    if (cellEl) {
      setCaretAtEdge(cellEl, atEnd);
    }
  }

  focusBlock(blockId, caretMode = "end", charOffset = null) {
    this.flushPendingRender();
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(blockId)}"]`);
    if (!row) return;
    const block = this.blocks.find((b) => b.id === blockId);
    if (!block) return;

    if (block.type === "code") {
      const ta = row.querySelector(".code-textarea");
      if (ta) {
        ta.focus();
        const pos = caretMode === "start" ? 0 : ta.value.length;
        ta.setSelectionRange(pos, pos);
      } else {
        const card = row.querySelector(".block-mermaid-card");
        if (card) card.focus();
      }
    } else if (block.type === "frontmatter") {
      const rawTa = row.querySelector(".fm-raw-textarea");
      if (rawTa) {
        rawTa.focus();
        const pos = caretMode === "start" ? 0 : rawTa.value.length;
        rawTa.setSelectionRange(pos, pos);
      } else {
        const inputs = row.querySelectorAll(".fm-key-input, .fm-value-input, .fm-bool-check, .fm-chip-add-input");
        const target =
          inputs.length > 0
            ? caretMode === "start"
              ? inputs[0]
              : inputs[inputs.length - 1]
            : row.querySelector(".fm-toggle-pill");
        if (target) {
          target.focus();
        }
      }
    } else if (block.type === "raw_markdown") {
      const ta = row.querySelector(".raw-markdown-textarea");
      if (ta) {
        ta.focus();
        const pos = caretMode === "start" ? 0 : ta.value.length;
        ta.setSelectionRange(pos, pos);
      }
    } else if (block.type === "math") {
      const ta = row.querySelector(".math-textarea");
      if (ta) {
        ta.focus();
        const pos = caretMode === "start" ? 0 : ta.value.length;
        ta.setSelectionRange(pos, pos);
      } else {
        const card = row.querySelector(".block-math-card");
        if (card) card.focus();
      }
    } else if (block.type === "image") {
      const card = row.querySelector(".block-image-card");
      if (card) card.focus();
    } else if (block.type === "divider") {
      const card = row.querySelector(".block-divider-card");
      if (card) card.focus();
    } else if (block.type === "table") {
      const norm = normalizeTableData(block.rows, block.alignments, block.col_widths);
      const lastR = Math.max(0, norm.rows.length - 1);
      const lastC = Math.max(0, (norm.rows[lastR]?.length || 1) - 1);
      if (caretMode && typeof caretMode === "object") {
        const r = Math.min(lastR, Math.max(0, Number(caretMode.row) || 0));
        const c = Math.min(lastC, Math.max(0, Number(caretMode.col) || 0));
        this.focusTableCell(blockId, r, c, Boolean(caretMode.atEnd));
      } else if (caretMode === "start") {
        this.focusTableCell(blockId, 0, 0, false);
      } else {
        this.focusTableCell(blockId, lastR, lastC, true);
      }
    } else {
      const ed = row.querySelector(".block-editable");
      if (ed) {
        if (typeof charOffset === "number") {
          setCaretAtCharOffset(ed, charOffset);
        } else {
          setCaretAtEdge(ed, caretMode !== "start");
        }
      }
    }
  }

  focusBottomOrCreate() {
    if (!this.blocks.length) {
      this.blocks.push({ id: genBlockId(), type: "paragraph", content: "" });
      this.render(this.blocks[0].id, "end");
      return;
    }
    const last = this.blocks[this.blocks.length - 1];
    if (last.type !== "paragraph" || (last.content || "").trim() !== "") {
      const nb = { id: genBlockId(), type: "paragraph", content: "" };
      this.pushUndoSnapshot();
      this.blocks.push(nb);
      this.render(nb.id, "start");
      this.onDirty();
    } else {
      this.focusBlock(last.id, "end");
    }
  }

  createBlockRow(block, idx, hiddenCount, depth, pageLookup, numberedIndex = 1) {
    const row = document.createElement("div");
    row.className = "block-row";
    row.dataset.id = block.id;
    row.dataset.idx = String(idx);
    row.dataset.depth = String(depth);
    row.style.setProperty("--block-depth", String(depth));
    const indentSpaces = Math.max(0, Number(block.indent) || 0);
    const indentLevel = Math.min(6, Math.ceil(indentSpaces / 2));
    row.dataset.indent = String(indentSpaces);
    row.style.setProperty("--block-indent", String(indentLevel));

    if (block.type === "heading") {
      row.classList.add("block-heading", `block-heading-${Math.min(5, Math.max(1, block.level))}`);
    } else if (block.type === "bullet_list") {
      row.classList.add("block-bullet-list");
    } else if (block.type === "numbered_list") {
      row.classList.add("block-numbered-list");
    } else if (block.type === "todo") {
      row.classList.add("block-todo");
      if (block.checked) row.classList.add("block-todo-checked");
    } else if (block.type === "quote") {
      row.classList.add("block-quote");
      if (/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test((block.content || "").trimStart())) {
        row.classList.add("block-callout");
      }
    } else if (block.type === "divider") {
      row.classList.add("block-divider");
    } else if (block.type === "math") {
      row.classList.add("block-math");
    } else if (block.type === "frontmatter") {
      row.classList.add("block-frontmatter");
    } else if (block.type === "raw_markdown") {
      row.classList.add("block-raw-markdown");
    }
    if (isValidColorName(block.color)) {
      row.dataset.color = block.color;
    }
    if (isValidColorName(block.bg)) {
      row.dataset.bg = block.bg;
    }
    if (this.selectedBlockIds.has(block.id) || this.menuTargetBlockId === block.id) {
      row.classList.add("block-selected");
    }

    // Gutter (+ and ⋮⋮)
    const gutter = document.createElement("div");
    gutter.className = "block-gutter";

    const addBtn = document.createElement("button");
    addBtn.className = "gutter-btn";
    addBtn.title = "Click to add block below · Alt+Click to add above";
    addBtn.textContent = "+";
    addBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      if (e.altKey) {
        this.insertParagraphBefore(idx);
      } else {
        this.insertParagraphAfter(idx);
      }
    });

    const dragBtn = document.createElement("button");
    dragBtn.className = "gutter-btn gutter-drag";
    dragBtn.title = "Drag to reorder, or click for block menu";
    dragBtn.innerHTML = `<svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true"><circle cx="3.5" cy="3.5" r="1.2"/><circle cx="8.5" cy="3.5" r="1.2"/><circle cx="3.5" cy="8" r="1.2"/><circle cx="8.5" cy="8" r="1.2"/><circle cx="3.5" cy="12.5" r="1.2"/><circle cx="8.5" cy="12.5" r="1.2"/></svg>`;

    dragBtn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (document.activeElement && this.containerEl.contains(document.activeElement)) {
          document.activeElement.blur();
        }
        window.getSelection()?.removeAllRanges();
        this.closeBlockMenu();
        if (!e.shiftKey) {
          const { depths } = this.computeVisibility();
          const curIdx = this.blocks.findIndex((b) => b.id === block.id);
          const subtree = getSubtreeIndices(this.blocks, depths, curIdx);
          if (subtree.length > 1) {
            const shouldSelect = !this.selectedBlockIds.has(block.id);
            for (const si of subtree) {
              const sid = this.blocks[si]?.id;
              if (!sid) continue;
              if (shouldSelect) this.selectedBlockIds.add(sid);
              else this.selectedBlockIds.delete(sid);
            }
            this.lastSelectedBlockId = block.id;
            this.syncSelectedClasses();
            return;
          }
        }
        this.toggleBlockSelection(block.id, e.shiftKey);
        return;
      }
      if (e.shiftKey && !e.altKey && this.selectedBlockIds.size > 0) {
        if (document.activeElement && this.containerEl.contains(document.activeElement)) {
          document.activeElement.blur();
        }
        window.getSelection()?.removeAllRanges();
        this.closeBlockMenu();
        this.toggleBlockSelection(block.id, true);
        return;
      }
      this.cleanupPointerDrag();
      try {
        dragBtn.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }
      const mainEl = row.querySelector(".block-main");
      const mainRect = mainEl ? mainEl.getBoundingClientRect() : row.getBoundingClientRect();
      this.pointerDrag = {
        sourceKind: "handle",
        blockId: block.id,
        sourceIdx: idx,
        dragCount: 1,
        pointerId: e.pointerId,
        captureEl: dragBtn,
        startX: e.clientX,
        startY: e.clientY,
        grabOffsetX: Math.max(0, e.clientX - mainRect.left),
        grabOffsetY: Math.max(0, Math.min(32, e.clientY - mainRect.top)),
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        started: false,
        btnRect: dragBtn.getBoundingClientRect(),
        ghostEl: null,
        insertIndex: null,
        scrollRaf: null,
      };
    });

    gutter.appendChild(addBtn);
    gutter.appendChild(dragBtn);
    row.appendChild(gutter);

    const main = document.createElement("div");
    main.className = "block-main";

    if (block.type === "code") {
      main.appendChild(this.createCodeCard(block, idx));
    } else if (block.type === "math") {
      main.appendChild(this.createMathCard(block, idx));
    } else if (block.type === "frontmatter") {
      main.appendChild(this.createFrontmatterCard(block, idx));
    } else if (block.type === "raw_markdown") {
      main.appendChild(this.createRawCard(block, idx));
    } else if (block.type === "image") {
      main.appendChild(this.createImageCard(block, idx));
    } else if (block.type === "table") {
      main.appendChild(this.createTableCard(block, idx, pageLookup));
    } else if (block.type === "divider") {
      const card = document.createElement("div");
      card.className = "block-divider-card";
      card.tabIndex = 0;
      const hr = document.createElement("hr");
      hr.className = "block-divider-line";
      card.appendChild(hr);
      card.addEventListener("keydown", (e) => {
        const curIdx = this.blocks.findIndex((b) => b.id === block.id);
        if (curIdx === -1) return;
        if (e.key === "Backspace" || e.key === "Delete") {
          e.preventDefault();
          this.deleteBlock(curIdx);
        } else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          this.insertParagraphAfter(curIdx);
        } else if (e.key === "ArrowUp") {
          const prev = this.findPreviousVisibleBlock(curIdx);
          if (prev) {
            e.preventDefault();
            this.focusBlock(prev.id, "end");
          }
        } else if (e.key === "ArrowDown") {
          const next = this.findNextVisibleBlock(curIdx);
          if (next) {
            e.preventDefault();
            this.focusBlock(next.id, "start");
          }
        }
      });
      main.appendChild(card);
    } else {
      if (block.type === "heading") {
        const isCollapsed = this.collapsedIds.has(block.id);
        const toggleBtn = document.createElement("button");
        toggleBtn.className = `heading-toggle${isCollapsed ? " collapsed" : ""}`;
        toggleBtn.title = isCollapsed ? "Expand section" : "Collapse section";
        toggleBtn.innerHTML = `<svg viewBox="0 0 12 12" fill="currentColor"><path d="M2.5 4L6 8L9.5 4z"/></svg>`;
        toggleBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this.toggleHeadingCollapse(block.id);
        });
        main.appendChild(toggleBtn);
      } else if (block.type === "bullet_list") {
        const marker = document.createElement("span");
        marker.className = "block-list-marker block-bullet-marker";
        marker.setAttribute("aria-hidden", "true");
        marker.textContent = "•";
        main.appendChild(marker);
      } else if (block.type === "numbered_list") {
        const marker = document.createElement("span");
        marker.className = "block-list-marker block-number-marker";
        marker.setAttribute("aria-hidden", "true");
        marker.textContent = `${numberedIndex}.`;
        main.appendChild(marker);
      } else if (block.type === "todo") {
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "block-todo-checkbox";
        checkbox.checked = Boolean(block.checked);
        checkbox.setAttribute("aria-label", "Toggle to-do");
        checkbox.addEventListener("change", () => {
          const curIdx = this.blocks.findIndex((b) => b.id === block.id);
          if (curIdx === -1) return;
          this.pushUndoSnapshot();
          this.blocks[curIdx].checked = checkbox.checked;
          row.classList.toggle("block-todo-checked", checkbox.checked);
          this.onDirty();
        });
        main.appendChild(checkbox);
      }

      const editable = document.createElement("div");
      editable.className = "block-editable";
      editable.contentEditable = "true";
      editable.spellcheck = false;
      editable.setAttribute("spellcheck", "false");
      editable.dataset.placeholder =
        block.type === "heading"
          ? `Heading ${block.level}`
          : block.type === "bullet_list" || block.type === "numbered_list"
            ? "List item"
            : block.type === "todo"
              ? "To-do"
              : block.type === "quote"
                ? "Quote"
                : "Type text, # for header, - for list, / for blocks, @@ to link...";
      editable.innerHTML = inlineMarkdownToHtml(block.content, pageLookup);

      this.attachEditableHandlers(editable, block.id);
      main.appendChild(editable);

      if (block.type === "heading" && this.collapsedIds.has(block.id) && hiddenCount > 0) {
        const badge = document.createElement("button");
        badge.className = "collapsed-badge";
        badge.textContent = `${hiddenCount} block${hiddenCount === 1 ? "" : "s"}`;
        badge.title = "Click to expand";
        badge.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this.toggleHeadingCollapse(block.id);
        });
        main.appendChild(badge);
      }
    }

    row.appendChild(main);
    return row;
  }

  async insertImageFromFile(file, anchorBlockId = null) {
    if (!file || !this.onSavePastedImage) return;
    let dataUrl;
    try {
      dataUrl = await readFileAsDataUrl(file);
    } catch {
      return;
    }
    const src = await this.onSavePastedImage(dataUrl);
    if (!src) return;

    this.syncAllEditableFromDom();
    this.pushUndoSnapshot();

    const anchorIdx = anchorBlockId
      ? this.blocks.findIndex((b) => b.id === anchorBlockId)
      : this.blocks.length - 1;

    const anchor = anchorIdx !== -1 ? this.blocks[anchorIdx] : null;
    const isListAnchor =
      anchor &&
      (anchor.type === "bullet_list" || anchor.type === "numbered_list" || anchor.type === "todo");
    const isEmptyListAnchor = Boolean(isListAnchor && (anchor.content || "").trim() === "" && anchorIdx > 0);
    const anchorIndent = anchor ? Math.max(0, Number(anchor.indent) || 0) : 0;
    const prevListIndent = isEmptyListAnchor ? computeMaxListIndentAt(this.blocks, anchorIdx) : 0;
    const imageIndent =
      isEmptyListAnchor && prevListIndent > 0
        ? prevListIndent
        : isListAnchor
          ? Math.min(12, anchorIndent + 2)
          : anchorIndent > 0
            ? Math.min(12, anchorIndent)
            : 0;
    const anchorOutdent =
      anchor && anchor.type !== "heading" && (Number(anchor.outdent) || 0) > 0
        ? Number(anchor.outdent)
        : 0;

    const makeImageBlock = (id) => ({
      id,
      type: "image",
      ...(imageIndent > 0 ? { indent: imageIndent } : {}),
      ...(anchorOutdent > 0 ? { outdent: anchorOutdent } : {}),
      src,
      alt: "",
    });
    const makeFollowParagraph = () => ({
      id: genBlockId(),
      type: "paragraph",
      ...(imageIndent > 0 ? { indent: imageIndent } : {}),
      ...(anchorOutdent > 0 ? { outdent: anchorOutdent } : {}),
      content: "",
    });

    let imageIdx;
    if (anchorIdx !== -1 && anchor) {
      if (anchor.type === "heading" && this.collapsedIds.has(anchor.id)) {
        this.collapsedIds.delete(anchor.id);
        this.onCollapseChange(this.getCollapsedIndices());
      }
      if (
        (anchor.type === "paragraph" && anchor.content.trim() === "") ||
        (isEmptyListAnchor && prevListIndent > 0)
      ) {
        this.blocks[anchorIdx] = makeImageBlock(anchor.id);
        imageIdx = anchorIdx;
      } else {
        this.blocks.splice(anchorIdx + 1, 0, makeImageBlock(genBlockId()));
        imageIdx = anchorIdx + 1;
      }
    } else {
      this.blocks.push(makeImageBlock(genBlockId()));
      imageIdx = this.blocks.length - 1;
    }

    const afterBlock = this.blocks[imageIdx + 1];
    let nextFocusId;
    if (
      afterBlock &&
      afterBlock.type === "paragraph" &&
      (afterBlock.content || "").trim() === "" &&
      (Number(afterBlock.indent) || 0) === imageIndent
    ) {
      nextFocusId = afterBlock.id;
    } else {
      const nextPara = makeFollowParagraph();
      this.blocks.splice(imageIdx + 1, 0, nextPara);
      nextFocusId = nextPara.id;
    }

    this.render(nextFocusId, "start");
    this.onDirty();
  }

  adjustBlockIndent(idx, delta) {
    const block = this.blocks[idx];
    if (!block || block.type === "heading") return;
    const current = Math.max(0, Number(block.indent) || 0);
    const maxAllowed = delta > 0 ? computeMaxListIndentAt(this.blocks, idx) : 12;
    const next = Math.max(0, Math.min(maxAllowed, current + delta));
    if (next === current) return;
    this.pushUndoSnapshot();
    if (next > 0) {
      block.indent = next;
    } else {
      delete block.indent;
    }
    this.render(block.id, "end");
    this.onDirty();
  }

  attachEditableHandlers(editable, blockId) {
    let undoArmed = true;

    editable.addEventListener("click", (e) => {
      const mathSpan = e.target.closest(".sw-inline-math");
      if (mathSpan) {
        e.preventDefault();
        e.stopPropagation();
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
    });

    editable.addEventListener("paste", async (e) => {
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

      if (!forcePlain) {
        const parsedTable = tryParseMarkdownTable(plain.trim());
        if (parsedTable) {
          this.syncAllEditableFromDom();
          const curIdx = this.blocks.findIndex((b) => b.id === blockId);
          if (curIdx !== -1) {
            this.pushUndoSnapshot();
            const norm = normalizeTableData(parsedTable.rows, parsedTable.alignments);
            const curBlock = this.blocks[curIdx];
            if (curBlock.type === "paragraph" && domToInlineMarkdown(editable).trim() === "") {
              this.blocks[curIdx] = { id: curBlock.id, type: "table", ...norm };
              this.render(curBlock.id, { row: 0, col: 0, atEnd: false });
            } else {
              const nb = { id: genBlockId(), type: "table", ...norm };
              this.blocks.splice(curIdx + 1, 0, nb);
              this.render(nb.id, { row: 0, col: 0, atEnd: false });
            }
            this.onDirty();
            return;
          }
        }

        const initialIdx = this.blocks.findIndex((b) => b.id === blockId);
        const initialBlock = initialIdx !== -1 ? this.blocks[initialIdx] : null;
        const curMd = domToInlineMarkdown(editable);
        const coversAll = editableSelectionCoversAll(editable);
        const isCurEmpty =
          initialBlock?.type === "paragraph" && (curMd.trim() === "" || coversAll);

        if (initialBlock && this.onParseMarkdown && shouldParseMarkdownPaste(plain, isCurEmpty)) {
          const { before, after } = coversAll
            ? { before: "", after: "" }
            : extractInlineMdBeforeAndAfterCaret(editable);
          const pasteDocGen = this.docGen;
          const normalizedMd = normalizeBareMermaidBlocks(plain);
          let parsed = null;
          try {
            parsed = await this.onParseMarkdown(normalizedMd);
          } catch {
            parsed = null;
          }
          if (pasteDocGen !== this.docGen) return;

          if (Array.isArray(parsed) && parsed.length > 0) {
            const mapped = parsed.map((b) => this.normalizeBlock(b));
            this.syncAllEditableFromDom();
            const curIdx = this.blocks.findIndex((b) => b.id === blockId);
            if (curIdx === -1) return;

            this.pushUndoSnapshot();
            const cur = this.blocks[curIdx];
            for (const mb of mapped) {
              if (mb.type === "code" && mb.language) {
                this.autoDetectedCodeIds.add(mb.id);
              }
            }

            let focusId = mapped[mapped.length - 1].id;
            if (!before && !after) {
              if (cur.type !== "paragraph" && mapped.length === 1 && mapped[0].type === "paragraph") {
                cur.content = mapped[0].content;
                focusId = cur.id;
              } else {
                this.blocks.splice(curIdx, 1, ...mapped);
              }
            } else if (before && !after) {
              if (cur.type === "paragraph" && mapped[0].type === "paragraph") {
                cur.content = before + mapped[0].content;
                const rest = mapped.slice(1);
                if (rest.length > 0) {
                  this.blocks.splice(curIdx + 1, 0, ...rest);
                  focusId = rest[rest.length - 1].id;
                } else {
                  focusId = cur.id;
                }
              } else {
                cur.content = before;
                this.blocks.splice(curIdx + 1, 0, ...mapped);
              }
            } else if (!before && after) {
              const lastPasted = mapped[mapped.length - 1];
              if (cur.type === "paragraph" && lastPasted.type === "paragraph") {
                lastPasted.content = (lastPasted.content || "") + after;
                this.blocks.splice(curIdx, 1, ...mapped);
              } else {
                cur.content = after;
                this.blocks.splice(curIdx, 0, ...mapped);
              }
            } else {
              let rest = mapped;
              if (cur.type === "paragraph" && mapped[0].type === "paragraph") {
                cur.content = before + mapped[0].content;
                rest = mapped.slice(1);
                if (rest.length === 0) {
                  cur.content += after;
                  focusId = cur.id;
                }
              } else {
                cur.content = before;
              }
              if (rest.length > 0) {
                const lastPasted = rest[rest.length - 1];
                if (lastPasted.type === "paragraph") {
                  lastPasted.content = (lastPasted.content || "") + after;
                  this.blocks.splice(curIdx + 1, 0, ...rest);
                  focusId = lastPasted.id;
                } else {
                  const trailing = { id: genBlockId(), type: "paragraph", content: after };
                  this.blocks.splice(curIdx + 1, 0, ...rest, trailing);
                  focusId = lastPasted.id;
                }
              }
            }

            this.render(focusId, "end");
            this.onDirty();
            this.scheduleFormatBarSync();
            return;
          }
        }
      }

      this.pushUndoSnapshot();
      insertPastedInlineMarkdown(editable, plain, this.getPageLookup());
      editable.dispatchEvent(new Event("input", { bubbles: true }));
    });

    editable.addEventListener("input", () => {
      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx === -1) return;

      if (undoArmed) {
        this.pushUndoSnapshot();
        undoArmed = false;
      }

      // Check block-start markdown shortcuts on paragraph
      const block = this.blocks[idx];
      const rawMd = domToInlineMarkdown(editable);

      if (block.type === "paragraph") {
        // Heading trigger: # .. ##### (with trailing space or nbsp)
        const hMatch = rawMd.match(/^(#{1,5})[\u00A0 ]([\s\S]*)$/);
        if (hMatch) {
          const level = hMatch[1].length;
          const rest = hMatch[2];
          this.blocks[idx] = { id: block.id, type: "heading", level, content: rest };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }

        // Code block trigger: ``` immediately (empty or engulfing trailing text), or ```lang + space
        if (rawMd.startsWith("```")) {
          const afterFence = rawMd.slice(3);
          const langSpaceMatch = afterFence.match(/^([a-zA-Z0-9_+-]+)[\u00A0 ]$/);
          const explicitLang = langSpaceMatch ? normalizeCodeLangAlias(langSpaceMatch[1]) : "";
          if (afterFence === "") {
            this.blocks[idx] = {
              id: block.id,
              type: "code",
              language: "",
              content: "",
            };
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
          if (explicitLang) {
            this.autoDetectedCodeIds.add(block.id);
            this.blocks[idx] = {
              id: block.id,
              type: "code",
              language: explicitLang,
              content: "",
            };
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
          const engulfed = afterFence.replace(/^[\u00A0 ]/, "");
          const detected = detectCodeLanguage(engulfed);
          if (detected) {
            this.autoDetectedCodeIds.add(block.id);
          }
          this.blocks[idx] = {
            id: block.id,
            type: "code",
            language: detected,
            content: engulfed,
          };
          this.render(block.id, engulfed ? "end" : "start");
          this.onDirty();
          return;
        }

        // Divider trigger: --- / *** / ___ + space
        if (/^(?:---|[*]{3}|___)[\u00A0 ]$/.test(rawMd)) {
          this.blocks[idx] = { id: block.id, type: "divider" };
          let focusId = block.id;
          if (idx === this.blocks.length - 1) {
            const np = { id: genBlockId(), type: "paragraph", content: "" };
            this.blocks.push(np);
            focusId = np.id;
          } else {
            focusId = this.blocks[idx + 1].id;
          }
          this.render(focusId, "start");
          this.onDirty();
          return;
        }

        // To-do checklist trigger: - [ ] , - [x] , [] + space
        const todoMatch = rawMd.match(/^(?:[-*+][\u00A0 ]*\[([ xX])\]|\[\])[\u00A0 ]([\s\S]*)$/);
        if (todoMatch) {
          this.blocks[idx] = {
            id: block.id,
            type: "todo",
            checked: /[xX]/.test(todoMatch[1] || ""),
            content: todoMatch[2] || "",
          };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }

        // Bullet list trigger: - , * , + + space
        const bulletMatch = rawMd.match(/^([-*+])[\u00A0 ]([\s\S]*)$/);
        if (bulletMatch) {
          this.blocks[idx] = {
            id: block.id,
            type: "bullet_list",
            content: bulletMatch[2] || "",
          };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }

        // Numbered list trigger: 1. + space
        const numMatch = rawMd.match(/^(\d+)\.[\u00A0 ]([\s\S]*)$/);
        if (numMatch) {
          this.blocks[idx] = {
            id: block.id,
            type: "numbered_list",
            content: numMatch[2] || "",
          };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }

        // Quote trigger: > + space
        const quoteMatch = rawMd.match(/^>[\u00A0 ]([\s\S]*)$/);
        if (quoteMatch) {
          this.blocks[idx] = {
            id: block.id,
            type: "quote",
            content: quoteMatch[1] || "",
          };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }

        // Slash menu trigger: /...
        const slashMatch = rawMd.match(/^\/([^\n]*)$/);
        if (slashMatch) {
          this.openSlashMenu(block.id, editable, slashMatch[1]);
        } else if (this.slashState.active && this.slashState.blockId === blockId) {
          this.closeSlashMenu();
        }
      }

      tryAutoFormatInline(editable);
      this.blocks[idx].content = domToInlineMarkdown(editable);
      this.linkAutocomplete.inspectCaret(editable);
      this.onDirty();
    });

    editable.addEventListener("focus", () => {
      editable.spellcheck = true;
      editable.setAttribute("spellcheck", "true");
    });

    editable.addEventListener("blur", () => {
      undoArmed = true;
      editable.spellcheck = false;
      editable.setAttribute("spellcheck", "false");
      if (this.isRendering || !editable.isConnected) return;
      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx === -1) return;
      const cur = this.blocks[idx];
      if (!cur || cur.type === "code" || cur.type === "math" || cur.type === "divider" || cur.type === "table" || cur.type === "image") {
        return;
      }
      const rawMd = domToInlineMarkdown(editable);
      cur.content = rawMd;
      editable.innerHTML = inlineMarkdownToHtml(rawMd, this.getPageLookup());
      hydrateMathElements(editable);
    });

    editable.addEventListener("keydown", (e) => {
      if (this.linkAutocomplete.handleKeyDown(e)) return;
      if (this.handleSlashKeyDown(e)) return;

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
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

      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx === -1) return;
      const block = this.blocks[idx];

      if (
        e.key === " " &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        block.type === "paragraph" &&
        !this.slashState.active &&
        !this.linkAutocomplete.isOpen() &&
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
        if (block.type !== "heading") {
          const isListBlock =
            block.type === "bullet_list" ||
            block.type === "numbered_list" ||
            block.type === "todo";
          if (e.shiftKey) {
            if (isListBlock && (Number(block.indent) || 0) > 0) {
              e.preventDefault();
              const caretOffset = getCaretOffsetInText(editable);
              this.pushUndoSnapshot();
              const nextIndent = Math.max(0, (Number(block.indent) || 0) - 2);
              if (nextIndent > 0) {
                block.indent = nextIndent;
              } else {
                delete block.indent;
              }
              this.render(block.id, "offset", caretOffset);
              this.onDirty();
              return;
            }
            const { depths } = this.computeVisibility();
            if (depths[idx] > 0) {
              e.preventDefault();
              const caretOffset = getCaretOffsetInText(editable);
              this.pushUndoSnapshot();
              block.outdent = (block.outdent || 0) + 1;
              this.render(block.id, "offset", caretOffset);
              this.onDirty();
              this.onCollapseChange(this.getCollapsedIndices());
              return;
            }
          } else if ((block.outdent || 0) > 0) {
            e.preventDefault();
            const caretOffset = getCaretOffsetInText(editable);
            this.pushUndoSnapshot();
            if (block.outdent > 1) {
              block.outdent -= 1;
            } else {
              delete block.outdent;
            }
            this.render(block.id, "offset", caretOffset);
            this.onDirty();
            this.onCollapseChange(this.getCollapsedIndices());
            return;
          } else if (isListBlock && idx > 0) {
            e.preventDefault();
            const caretOffset = getCaretOffsetInText(editable);
            this.pushUndoSnapshot();
            block.indent = Math.min(12, (Number(block.indent) || 0) + 2);
            this.render(block.id, "offset", caretOffset);
            this.onDirty();
            return;
          }
        }
      }

      // Enter key
      if (e.key === "Enter") {
        if (e.shiftKey) {
          // Soft newline within block
          return;
        }
        e.preventDefault();
        const currentMd = domToInlineMarkdown(editable);

        // ``` or ```lang + Enter -> Code block, $$ -> Math block, --- -> Divider, or Markdown table autogeneration
        if (block.type === "paragraph") {
          if (currentMd.trim() === "$$") {
            this.pushUndoSnapshot();
            this.blocks[idx] = {
              id: block.id,
              type: "math",
              content: "",
            };
            this.editingMathIds.add(block.id);
            this.render(block.id, "start");
            this.onDirty();
            return;
          }

          const codeEnter = currentMd.trim().match(/^```([a-zA-Z0-9_+-]*)$/);
          if (codeEnter) {
            this.pushUndoSnapshot();
            this.blocks[idx] = {
              id: block.id,
              type: "code",
              language: codeEnter[1] || "",
              content: "",
            };
            this.render(block.id, "start");
            this.onDirty();
            return;
          }

          if (/^(?:---|[*]{3}|___)$/.test(currentMd.trim())) {
            this.pushUndoSnapshot();
            this.blocks[idx] = { id: block.id, type: "divider" };
            const np = { id: genBlockId(), type: "paragraph", content: "" };
            this.blocks.splice(idx + 1, 0, np);
            this.render(np.id, "start");
            this.onDirty();
            return;
          }

          const fullTable = tryParseMarkdownTable(currentMd);
          if (fullTable) {
            this.pushUndoSnapshot();
            const norm = normalizeTableData(fullTable.rows, fullTable.alignments);
            if (norm.rows.length === 1) {
              norm.rows.push(Array(norm.alignments.length).fill(""));
            }
            this.blocks[idx] = { id: block.id, type: "table", ...norm };
            this.render(block.id, { row: 1, col: 0, atEnd: false });
            this.onDirty();
            return;
          }

          if (idx > 0 && this.blocks[idx - 1]?.type === "paragraph") {
            const prevHeaders = splitPipeRow(this.blocks[idx - 1].content || "");
            const delimAligns = parseDelimiterRow(currentMd);
            if (prevHeaders && delimAligns && prevHeaders.length === delimAligns.length) {
              this.pushUndoSnapshot();
              const norm = normalizeTableData(
                [prevHeaders, Array(prevHeaders.length).fill("")],
                delimAligns
              );
              const prevBlock = this.blocks[idx - 1];
              this.blocks[idx - 1] = { id: prevBlock.id, type: "table", ...norm };
              this.blocks.splice(idx, 1);
              this.render(prevBlock.id, { row: 1, col: 0, atEnd: false });
              this.onDirty();
              return;
            }
          }
        }

        // Expand collapsed heading before inserting paragraph beneath it
        if (block.type === "heading" && this.collapsedIds.has(block.id)) {
          this.collapsedIds.delete(block.id);
          this.onCollapseChange(this.getCollapsedIndices());
        }

        const { before, after } = extractInlineMdBeforeAndAfterCaret(editable);
        if (block.type === "paragraph" && after.trim() === "") {
          const pipeHeaders = tryParseSinglePipeHeaderTrigger(currentMd);
          if (pipeHeaders) {
            this.pushUndoSnapshot();
            const norm = normalizeTableData([pipeHeaders, pipeHeaders.map(() => "")], []);
            this.blocks[idx] = { id: block.id, type: "table", ...norm };
            const allEmpty = pipeHeaders.every((h) => !h.trim());
            this.render(block.id, { row: allEmpty ? 0 : 1, col: 0, atEnd: false });
            this.onDirty();
            return;
          }
        }
        this.pushUndoSnapshot();
        if (
          (block.type === "bullet_list" ||
            block.type === "numbered_list" ||
            block.type === "todo" ||
            block.type === "quote") &&
          before.trim() === "" &&
          after.trim() === ""
        ) {
          const styleBase = {};
          if (isValidColorName(block.color)) styleBase.color = block.color;
          if (isValidColorName(block.bg)) styleBase.bg = block.bg;
          if (block.outdent > 0) styleBase.outdent = block.outdent;
          this.blocks[idx] = { id: block.id, ...styleBase, type: "paragraph", content: "" };
          this.render(block.id, "start");
          this.onDirty();
          return;
        }
        this.blocks[idx].content = before;
        let nextBlock;
        if (block.type === "bullet_list" || block.type === "numbered_list" || block.type === "todo") {
          nextBlock = {
            id: genBlockId(),
            type: block.type,
            ...(block.type === "todo" ? { checked: false } : {}),
            ...(block.indent > 0 ? { indent: block.indent } : {}),
            ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
            content: after,
          };
        } else {
          nextBlock = {
            id: genBlockId(),
            type: "paragraph",
            ...(block.outdent > 0 ? { outdent: block.outdent } : {}),
            content: after,
          };
        }
        this.blocks.splice(idx + 1, 0, nextBlock);
        this.render(nextBlock.id, "start");
        this.onDirty();
        return;
      }

      // Backspace at start or right after a .page-link pill
      if (e.key === "Backspace") {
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
            this.pushUndoSnapshot();
            range.startContainer.previousSibling.remove();
            this.blocks[idx].content = domToInlineMarkdown(editable);
            this.onDirty();
            return;
          }
          if (range.startContainer === editable && range.startOffset > 0) {
            const prevChild = editable.childNodes[range.startOffset - 1];
            if (prevChild?.classList?.contains("page-link")) {
              e.preventDefault();
              this.pushUndoSnapshot();
              prevChild.remove();
              this.blocks[idx].content = domToInlineMarkdown(editable);
              this.onDirty();
              return;
            }
          }
        }

        const offset = getCaretOffsetInText(editable);
        if (offset === 0 && sel?.isCollapsed) {
          if (
            block.type === "heading" ||
            block.type === "bullet_list" ||
            block.type === "numbered_list" ||
            block.type === "todo" ||
            block.type === "quote"
          ) {
            e.preventDefault();
            this.pushUndoSnapshot();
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
            this.render(block.id, "start");
            this.onDirty();
            this.onCollapseChange(this.getCollapsedIndices());
            return;
          }

          if (block.type === "paragraph" && domToInlineMarkdown(editable) === "") {
            const { depths } = this.computeVisibility();
            if (depths[idx] > 0) {
              e.preventDefault();
              this.pushUndoSnapshot();
              block.outdent = (block.outdent || 0) + 1;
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
                this.pushUndoSnapshot();
                this.blocks.splice(idx, 1);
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

            this.pushUndoSnapshot();
            const currentMd = domToInlineMarkdown(editable);
            prev.content = prev.content + currentMd;
            this.blocks.splice(idx, 1);
            this.render(prev.id, "offset", joinCharOffset);
            this.onDirty();
            return;
          }
        }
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
    });
  }

  findPreviousVisibleBlock(fromIdx) {
    const { visible } = this.computeVisibility();
    for (let i = fromIdx - 1; i >= 0; i--) {
      if (visible[i]) return this.blocks[i];
    }
    return null;
  }

  findNextVisibleBlock(fromIdx) {
    const { visible } = this.computeVisibility();
    for (let i = fromIdx + 1; i < this.blocks.length; i++) {
      if (visible[i]) return this.blocks[i];
    }
    return null;
  }

  toggleHeadingCollapse(blockId) {
    if (this.collapsedIds.has(blockId)) {
      this.collapsedIds.delete(blockId);
    } else {
      this.collapsedIds.add(blockId);
    }
    this.syncAllEditableFromDom();
    this.render();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  openInlineAi(opts = {}) {
    if (!this.inlineAi) return;
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.linkAutocomplete.close();
    this.hideSelectionToolbar();

    let anchorIdx = -1;
    if (opts.blockId) {
      anchorIdx = this.blocks.findIndex((b) => b.id === opts.blockId);
    } else if (Array.isArray(opts.blockIds) && opts.blockIds.length) {
      anchorIdx = this.blocks.findIndex((b) => b.id === opts.blockIds[0]);
    }

    let anchorRect = opts.anchorRect || null;
    if (!anchorRect && anchorIdx !== -1) {
      const targetId = this.blocks[anchorIdx].id;
      const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(targetId)}"]`);
      const main = row?.querySelector(".block-main") || row;
      anchorRect = main?.getBoundingClientRect() || { left: 120, top: 120, bottom: 148 };
    }

    const beforeStart = Math.max(0, anchorIdx - 6);
    const contextBefore =
      anchorIdx > 0
        ? this.blocks
            .slice(beforeStart, anchorIdx)
            .map((b) => b.content || b.raw || "")
            .filter(Boolean)
            .join("\n")
            .slice(-1400)
        : "";
    const afterStart =
      opts.mode === "blocks" && Array.isArray(opts.blockIds) && opts.blockIds.length
        ? Math.max(
            anchorIdx + 1,
            ...opts.blockIds.map((id) => this.blocks.findIndex((b) => b.id === id) + 1)
          )
        : anchorIdx + 1;
    const contextAfter =
      afterStart >= 0 && afterStart < this.blocks.length
        ? this.blocks
            .slice(afterStart, afterStart + 4)
            .map((b) => b.content || b.raw || "")
            .filter(Boolean)
            .join("\n")
            .slice(0, 800)
        : "";

    this.inlineAi.open({
      ...opts,
      anchorRect,
      contextBefore,
      contextAfter,
    });
  }

  closeInlineAi(restoreFocus = false) {
    this.inlineAi?.close(restoreFocus);
  }

  async applyInlineAiResult({
    mode = "create",
    action = "accept",
    blockId = null,
    blockIds = [],
    beforeMd = "",
    afterMd = "",
    markdown = "",
  } = {}) {
    const rawMd = String(markdown || "").trim();
    if (!rawMd) return { ok: false };

    const startDocGen = this.docGen;
    const startRev = this._docRevision;
    const startCtx = this.getDocContext?.() || null;
    this.syncAllEditableFromDom();
    const startBlocks = cloneBlocks(this.blocks);

    const hasContextDrifted = () => {
      if (this.docGen !== startDocGen || this._docRevision !== startRev) return true;
      if (startCtx && this.getDocContext) {
        const nowCtx = this.getDocContext() || {};
        if (
          nowCtx.vaultRoot !== startCtx.vaultRoot ||
          nowCtx.currentFile !== startCtx.currentFile ||
          Boolean(nowCtx.rawMode) !== Boolean(startCtx.rawMode) ||
          Boolean(nowCtx.activatingVault)
        ) {
          return true;
        }
      }
      this.syncAllEditableFromDom();
      return !blocksStructurallyEqual(this.blocks, startBlocks);
    };

    let parsed = null;
    if (this.onParseMarkdown) {
      try {
        parsed = await this.onParseMarkdown(rawMd);
      } catch {
        parsed = null;
      }
    }
    if (hasContextDrifted()) {
      this.onToast?.("Note changed before AI edit could be applied", true);
      return { ok: false, cancelled: true };
    }
    if (!Array.isArray(parsed) || !parsed.length) {
      parsed = [{ type: "paragraph", content: rawMd }];
    }
    const normalized = parsed.map((b) => this.normalizeBlock(b));

    const { isBulk } = classifyInlineAiEdit({
      mode,
      action,
      blockId,
      blockIds,
      beforeMd,
      afterMd,
      blocks: this.blocks,
      insertedBlocks: normalized,
    });
    if (isBulk && this.ensureBulkAiRollbackReady) {
      const ready = await this.ensureBulkAiRollbackReady();
      if (!ready) return { ok: false, cancelled: true };
      if (hasContextDrifted()) {
        this.onToast?.("Note changed during rollback authorization; AI edit cancelled", true);
        return { ok: false, cancelled: true };
      }
    }
    this.pushUndoSnapshot();
    this._docRevision += 1;

    const touchedIds = [];
    let focusId = null;

    if (mode === "selection" && action === "replace" && blockId) {
      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx === -1) {
        this.blocks.push(...normalized);
        normalized.forEach((b) => touchedIds.push(b.id));
        focusId = normalized[normalized.length - 1]?.id || null;
      } else {
        const target = this.blocks[idx];
        const canMergeInline =
          normalized.length === 1 &&
          normalized[0].type === "paragraph" &&
          target.type !== "code" &&
          target.type !== "math" &&
          target.type !== "table" &&
          target.type !== "image";
        if (canMergeInline) {
          target.content = `${beforeMd || ""}${normalized[0].content || ""}${afterMd || ""}`;
          touchedIds.push(target.id);
          focusId = target.id;
        } else {
          const replacements = [];
          if ((beforeMd || "").trim()) {
            replacements.push({
              ...cloneBlock(target),
              id: genBlockId(),
              content: beforeMd,
            });
          }
          replacements.push(...normalized);
          if ((afterMd || "").trim()) {
            replacements.push({
              id: genBlockId(),
              type: "paragraph",
              ...(target.type !== "heading" && target.outdent > 0 ? { outdent: target.outdent } : {}),
              content: afterMd,
            });
          }
          this.blocks.splice(idx, 1, ...replacements);
          normalized.forEach((b) => touchedIds.push(b.id));
          focusId = normalized[normalized.length - 1]?.id || replacements[0]?.id || null;
        }
      }
    } else if (mode === "blocks" && action === "replace" && blockIds.length) {
      const idSet = new Set(blockIds);
      const indices = [];
      for (let i = 0; i < this.blocks.length; i++) {
        if (idSet.has(this.blocks[i].id)) indices.push(i);
      }
      const firstIdx = indices.length ? indices[0] : this.blocks.length;
      if (indices.length) {
        this.blocks = this.blocks.filter((b) => !idSet.has(b.id));
      }
      this.blocks.splice(Math.min(firstIdx, this.blocks.length), 0, ...normalized);
      this.selectedBlockIds.clear();
      this.lastSelectedBlockId = null;
      normalized.forEach((b) => touchedIds.push(b.id));
      focusId = normalized[normalized.length - 1]?.id || null;
    } else if (mode === "create" && action === "accept" && blockId) {
      const idx = this.blocks.findIndex((b) => b.id === blockId);
      if (idx !== -1) {
        const prev = this.blocks[idx];
        if (prev.indent > 0 && normalized[0] && normalized[0].type !== "heading" && !normalized[0].indent) {
          normalized[0].indent = prev.indent;
        }
        if (prev.outdent > 0 && normalized[0] && normalized[0].type !== "heading" && !normalized[0].outdent) {
          normalized[0].outdent = prev.outdent;
        }
        this.blocks.splice(idx, 1, ...normalized);
      } else {
        this.blocks.push(...normalized);
      }
      normalized.forEach((b) => touchedIds.push(b.id));
      focusId = normalized[normalized.length - 1]?.id || null;
    } else {
      let anchorIdx = -1;
      if (mode === "blocks" && blockIds.length) {
        const idSet = new Set(blockIds);
        for (let i = this.blocks.length - 1; i >= 0; i--) {
          if (idSet.has(this.blocks[i].id)) {
            anchorIdx = i;
            break;
          }
        }
      } else if (blockId) {
        anchorIdx = this.blocks.findIndex((b) => b.id === blockId);
      }
      const insertAt = anchorIdx !== -1 ? anchorIdx + 1 : this.blocks.length;
      this.blocks.splice(insertAt, 0, ...normalized);
      this.selectedBlockIds.clear();
      this.lastSelectedBlockId = null;
      normalized.forEach((b) => touchedIds.push(b.id));
      focusId = normalized[normalized.length - 1]?.id || null;
    }

    if (!this.blocks.length) {
      this.blocks.push({ id: genBlockId(), type: "paragraph", content: "" });
    }
    this.render(focusId, "end");
    this.syncSelectedClasses();
    this.onDirty(isBulk ? "ai_rollback" : "ai");
    this.onCollapseChange(this.getCollapsedIndices());

    for (const tid of touchedIds) {
      const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(tid)}"]`);
      if (row) {
        row.classList.add("block-highlight-flash");
        setTimeout(() => row.classList.remove("block-highlight-flash"), 2000);
      }
    }
    return { ok: true, isBulk };
  }

  insertParagraphBefore(idx) {
    this.syncAllEditableFromDom();
    this.pushUndoSnapshot();
    const target = this.blocks[idx];
    const nb = { id: genBlockId(), type: "paragraph", content: "" };
    if (target && target.type !== "heading" && (target.outdent || 0) > 0) {
      nb.outdent = target.outdent;
    }
    this.blocks.splice(idx, 0, nb);
    this.render(nb.id, "start");
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  insertParagraphAfter(idx) {
    this.syncAllEditableFromDom();
    const block = this.blocks[idx];
    if (block?.type === "heading" && this.collapsedIds.has(block.id)) {
      this.collapsedIds.delete(block.id);
      this.onCollapseChange(this.getCollapsedIndices());
    }
    this.pushUndoSnapshot();
    const np = { id: genBlockId(), type: "paragraph", content: "" };
    this.blocks.splice(idx + 1, 0, np);
    this.render(np.id, "start");
    this.onDirty();
  }

  ensureBlockId(idx) {
    const block = this.blocks[idx];
    if (!block) return null;
    if (block.block_id) return block.block_id;
    const bid = genAnchorBlockId(this.blocks);
    block.block_id = bid;
    this.onDirty();
    return bid;
  }

  duplicateBlock(idx) {
    this.syncAllEditableFromDom();
    const src = this.blocks[idx];
    if (!src) return;
    this.pushUndoSnapshot();
    const copy = { ...cloneBlock(src), id: genBlockId() };
    delete copy.block_id;
    this.blocks.splice(idx + 1, 0, copy);
    this.render(copy.id, "end");
    this.onDirty();
  }

  getFocusedBlock() {
    const active = document.activeElement;
    const row = active?.closest?.(".block-row");
    if (!row || !this.containerEl.contains(row)) return null;
    this.syncAllEditableFromDom();
    const idx = this.blocks.findIndex((b) => b.id === row.dataset.id);
    if (idx === -1) return null;
    return { idx, block: cloneBlock(this.blocks[idx]) };
  }

  getSelectedTextContext() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const editable = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !this.containerEl.contains(editable)) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    this.syncAllEditableFromDom();
    const idx = this.findBlockIndexByEl(editable);
    const block = idx !== -1 ? cloneBlock(this.blocks[idx]) : null;
    return { blockId: block?.id || "", block, text };
  }

  scrollToAnchor(anchor) {
    if (!anchor) return false;
    const clean = String(anchor).trim();
    let targetIdx = -1;

    if (clean.startsWith("^")) {
      const bid = clean.slice(1).toLowerCase();
      targetIdx = this.blocks.findIndex((b) => (b.block_id || "").toLowerCase() === bid);
    } else {
      const headingLower = clean.toLowerCase();
      targetIdx = this.blocks.findIndex(
        (b) => b.type === "heading" && (b.content || "").trim().toLowerCase() === headingLower
      );
    }

    if (targetIdx === -1) return false;

    // Expand any collapsed ancestor headings containing targetIdx
    let changedCollapse = false;
    let stack = [];
    for (let i = 0; i < targetIdx; i++) {
      const b = this.blocks[i];
      if (b.type === "heading") {
        while (stack.length && stack[stack.length - 1].level >= b.level) {
          stack.pop();
        }
        stack.push({ id: b.id, level: b.level });
      }
    }
    for (const ancestor of stack) {
      if (this.collapsedIds.has(ancestor.id)) {
        this.collapsedIds.delete(ancestor.id);
        changedCollapse = true;
      }
    }

    if (changedCollapse) {
      this.render();
      this.onCollapseChange(this.getCollapsedIndices());
    }
    this.flushPendingRender();

    const targetId = this.blocks[targetIdx].id;
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(targetId)}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      row.classList.remove("block-highlight-flash");
      void row.offsetWidth;
      row.classList.add("block-highlight-flash");
      setTimeout(() => row.classList.remove("block-highlight-flash"), 2000);
      return true;
    }
    return false;
  }

  scrollToBlockIndex(targetIdx) {
    if (typeof targetIdx !== "number" || targetIdx < 0 || targetIdx >= this.blocks.length) {
      return false;
    }

    let changedCollapse = false;
    const stack = [];
    for (let i = 0; i < targetIdx; i++) {
      const b = this.blocks[i];
      if (b.type === "heading") {
        while (stack.length && stack[stack.length - 1].level >= b.level) {
          stack.pop();
        }
        stack.push({ id: b.id, level: b.level });
      }
    }
    for (const ancestor of stack) {
      if (this.collapsedIds.has(ancestor.id)) {
        this.collapsedIds.delete(ancestor.id);
        changedCollapse = true;
      }
    }

    if (changedCollapse) {
      this.render();
      this.onCollapseChange(this.getCollapsedIndices());
    }
    this.flushPendingRender();

    const targetId = this.blocks[targetIdx].id;
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(targetId)}"]`);
    if (row) {
      row.scrollIntoView({ behavior: "smooth", block: "start" });
      row.classList.remove("block-highlight-flash");
      void row.offsetWidth;
      row.classList.add("block-highlight-flash");
      setTimeout(() => row.classList.remove("block-highlight-flash"), 2000);
      return true;
    }
    return false;
  }

  moveBlock(idx, delta) {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= this.blocks.length) return;
    this.pushUndoSnapshot();
    const [item] = this.blocks.splice(idx, 1);
    this.blocks.splice(nextIdx, 0, item);
    this.render(item.id, "end");
    this.onDirty();
  }

  deleteBlock(idx) {
    this.pushUndoSnapshot();
    const removed = this.blocks[idx];
    const trackImage = Boolean(removed?.type === "image" && isLocalAssetImageSrc(removed.src));
    const beforeSrcs = trackImage ? collectLocalImageSrcs(this.blocks) : null;
    if (removed) {
      this.collapsedIds.delete(removed.id);
      this.collapsedFrontmatterIds.delete(removed.id);
      this.rawFrontmatterIds.delete(removed.id);
    }
    if (this.blocks.length === 1) {
      this.blocks[0] = { id: genBlockId(), type: "paragraph", content: "" };
      if (trackImage) {
        this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
      }
      this.render(this.blocks[0].id, "start");
    } else {
      this.blocks.splice(idx, 1);
      if (trackImage) {
        this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
      }
      const focusIdx = Math.max(0, idx - 1);
      this.render(this.blocks[focusIdx].id, "end");
    }
    this.onDirty();
  }
}

Object.assign(
  BlockEditor.prototype,
  editorCardMethods,
  editorTableMethods,
  editorSelectionMethods,
  editorDragMethods,
  editorFormatBarMethods,
  editorSlashMethods
);
