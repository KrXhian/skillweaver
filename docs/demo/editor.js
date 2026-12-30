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
  GIANT_CHUNK_CHARS,
  inlineMarkdownToHtml,
  isValidColorName,
  tryAutoFormatInline,
} from "./inline.js";
import { LinkAutocomplete } from "./links.js";
import {
  cancelMathCacheWarmup,
  cancelMathHydration,
  hydrateMathElements,
  scheduleMathCacheWarmup,
} from "./math.js";
import { hydrateMermaidElements } from "./mermaid.js";
import { normalizeBareMermaidBlocks, shouldParseMarkdownPaste } from "./paste.js";
import { editorCardMethods } from "./editor/cards.js";
import { editorDragMethods } from "./editor/drag.js";
import { editorFormatBarMethods } from "./editor/format-bar.js";
import { InlineAiController } from "./editor/inline-ai.js";
import {
  CALLOUT_CHEVRON_SVG,
  CALLOUT_ICONS,
  CALLOUT_META_BY_ID,
  CALLOUT_TYPES,
  captureEditableSelectionSnapshot,
  cloneBlock,
  cloneBlocks,
  classifyImageSrc,
  collectLocalImageSrcs,
  computeMaxListIndentAt,
  createRangeAtCharOffsets,
  detectCodeLanguage,
  editableSelectionCoversAll,
  extractClipboardImage,
  extractInlineMdBeforeAndAfterCaret,
  gcBitAdd,
  gcBitFindIndex,
  gcBitPrefixSum,
  genAnchorBlockId,
  genBlockId,
  getCaretOffsetInText,
  getSelectionCharOffsets,
  getSubtreeIndices,
  getTotalTextLength,
  insertPastedInlineMarkdown,
  isEditableHtmlUnchanged,
  isLocalAssetImageSrc,
  joinCalloutContent,
  loadLastUsedColor,
  normalizeCodeLangAlias,
  parseCalloutContent,
  readFileAsDataUrl,
  replaceCalloutType,
  resolvePointOffsetInText,
  restoreSelectionOffsetsNoFocus,
  scrollRangeIntoContainer,
  setCaretAtCharOffset,
  setCaretAtEdge,
  setSelectionByCharOffsets,
} from "./editor/helpers.js";
import { editorSelectionMethods } from "./editor/selection.js";
import { editorSlashMethods } from "./editor/slash.js";
import { editorTableMethods } from "./editor/table.js";
import {
  HeightFenwick,
  HYSTERESIS_MARGIN_PX,
  OVERSCAN_PX,
  VIRTUALIZE_THRESHOLD,
  estimateBlockHeight,
} from "./editor/virtualizer.js";
import {
  normalizeTableData,
  parseDelimiterRow,
  splitPipeRow,
  tryParseMarkdownTable,
  tryParseSinglePipeHeaderTrigger,
} from "./editor/table-utils.js";

const MAX_HISTORY_ENTRIES = 100;
const MAX_HISTORY_BYTES = 8 * 1024 * 1024; // 8 MiB combined undo/redo budget
const MAX_VIRT_ROW_POOL = 40;
const GIANT_BLOCK_CHAR_THRESHOLD = 100000;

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

function stripBlockText(block, includeRaw = false) {
  if (!block || typeof block !== "object") return block;
  const out = {};
  const keys = Object.keys(block);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === "content" || (includeRaw && k === "raw")) continue;
    const v = block[k];
    out[k] = Array.isArray(v) ? cloneBlock({ v }).v : v;
  }
  return out;
}

function sameBlockMeta(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a).filter((k) => k !== "content");
  const keysB = Object.keys(b).filter((k) => k !== "content");
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!valuesEqual(a[k], b[k])) return false;
  }
  return true;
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
      onLoadRemoteImage = null,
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
      onConfirmOversizedDelete = null,
      getDocContext = null,
      onReadOnlyBlocked = null,
      onOpenImageViewer = null,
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
    this.calloutMenuEl = null;
    this._calloutMenuState = null;

    this.getPages = getPages;
    this.onDirty = onDirty;
    this.onOpenLink = onOpenLink;
    this.onCreatePage = onCreatePage;
    this.onCollapseChange = onCollapseChange;
    this.onSavePastedImage = onSavePastedImage;
    this.onResolveImageUrl = onResolveImageUrl;
    this.onLoadRemoteImage = onLoadRemoteImage;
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
    this.onConfirmOversizedDelete = onConfirmOversizedDelete;
    this.getDocContext = getDocContext;
    this.onReadOnlyBlocked = onReadOnlyBlocked;
    this.onOpenImageViewer = onOpenImageViewer;
    this.readOnly = false;
    this._spaceInlineAiDismissedId = null;

    this.blocks = [];
    this._indexById = new Map();
    this._dirtyDomIds = new Set();
    this._dirtyGiantIds = new Set();
    this._isComposing = false;
    this._composingBlockId = null;
    this._pendingInlineMarks = null;
    this._applyingPendingMarks = false;
    this._lastEditableSelection = null;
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
    this._typingGroupSeq = 0;
    this._remoteImageGrants = new Map();
    this.pointerDrag = null;
    this.tableResizeDrag = null;
    this.tableColResize = null;
    this.tableReorderDrag = null;
    this.marquee = null;
    this.suppressNextBottomClick = false;
    this._lastSelectionSig = "";
    this.lastUsedColor = loadLastUsedColor();
    this._colorFlyoutTimer = null;
    this._cachedPagesRef = null;
    this._cachedPageLookup = null;
    this._virt = null;
    this._mountedRows = new Map();
    this._virtRowPool = new Map();
    this._measuredHeights = new Map();
    this._visCache = null;
    this._virtScrollEl = null;
    this._virtScrollRaf = null;
    this._isScrolling = false;
    this._scrollEndTimer = null;
    this._scrollPointerStart = null;
    this._hoveredEls = new Set();
    this._virtResizeObserver = null;
    this._virtTopSpacer = null;
    this._virtBottomSpacer = null;
    this._virtOnScroll = null;
    this._virtOnWheel = null;
    this._virtOnPointerDown = null;
    this._virtOnPointerMove = null;
    this._virtGapSpacers = [];
    this._virtFirstWindowIdx = 0;
    this._virtDocGen = 0;
    this._lastVirtContainerWidth = 0;
    this._lastVirtDpr = 1;
    this._virtRowMarginPx = null;
    this._virtAnchor = null;
    this._virtContainerOffsetPx = null;
    this._cachedNoteZoom = null;
    this._lastVirtWin = null;
    this._lastVirtPinnedSig = null;
    this._revealSeq = 0;
    this._pendingReveal = null;
    this._virtCancelReveal = null;
    this._virtRevealRaf = null;
    this._caretRevealRaf = null;
    this._caretRevealSeq = 0;
    this._caretRevealCleanup = null;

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
      this.handleTableReorderMove(e);
    });
    window.addEventListener("pointerup", (e) => {
      this.handleMarqueeUp(e);
      this.handlePointerUp(e);
      this.handleTableResizeUp(e);
      this.handleTableColResizeUp(e);
      this.handleTableReorderUp(e);
    });
    window.addEventListener("pointercancel", () => {
      this.cleanupMarquee();
      this.cleanupPointerDrag();
      this.cleanupTableResizeDrag();
      this.cleanupTableColResize(true);
      this.cleanupTableReorderDrag();
    });
    window.addEventListener("blur", () => {
      this.cleanupTableReorderDrag();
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
        if (this.tableReorderDrag) {
          e.preventDefault();
          this.cleanupTableReorderDrag();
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
        if (this.calloutMenuEl && !this.calloutMenuEl.hidden) {
          e.preventDefault();
          this.closeCalloutMenu({ restoreFocus: true });
          return;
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
        if (this.turnIntoMenuEl && !this.turnIntoMenuEl.hidden) {
          e.preventDefault();
          const trigger = this._turnIntoTriggerBtn;
          this.closeTurnIntoSubmenu();
          trigger?.focus?.();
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
        const mod = e.ctrlKey || e.metaKey;
        if (mod && !e.shiftKey && !e.altKey) {
          const key = e.key.toLowerCase();
          const sel = this.activeTableSelection;
          if (key === "d") {
            e.preventDefault();
            const cols = sel.indices || [sel.index];
            this.closeTableMenu();
            if (sel.type === "col") {
              this.duplicateTableColumns(sel.blockId, cols);
            } else if (sel.type === "row") {
              this.duplicateTableRow(sel.blockId, sel.index);
            }
            return;
          }
          if (sel.type === "col") {
            const alignMap = { l: "left", e: "center", r: "right" };
            if (Object.prototype.hasOwnProperty.call(alignMap, key)) {
              e.preventDefault();
              e.stopPropagation();
              const cols = sel.indices || [sel.index];
              this.closeTableMenu();
              this.setTableColumnsAlignment(sel.blockId, cols, alignMap[key]);
              return;
            }
          }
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
          this.withBlockUndo(this.blocks[idx].id, () => {
            this.syncEditableElToBlock(editableEl, idx);
          });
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
      const { before: rawBefore, after } = extractInlineMdBeforeAndAfterCaret(editable);
      const callout = block.type === "quote" ? parseCalloutContent(block.content) : null;
      const before = callout
        ? rawBefore
          ? joinCalloutContent(callout, rawBefore)
          : callout.sep
            ? callout.prefix
            : `${callout.leading}${callout.rawTag}\n`
        : rawBefore;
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
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        let r = sel.getRangeAt(0);
        let startEl =
          r.startContainer.nodeType === Node.ELEMENT_NODE
            ? r.startContainer
            : r.startContainer.parentElement;
        const activeEd = startEl?.closest?.(".block-editable, .table-cell-editable");
        if (activeEd && this.containerEl.contains(activeEd) && activeEd.contains(r.endContainer)) {
          if (!r.collapsed && !this._normalizingAtomicSelection) {
            const endEl =
              r.endContainer.nodeType === Node.ELEMENT_NODE
                ? r.endContainer
                : r.endContainer.parentElement;
            const startAtomic = startEl?.closest?.(".page-link, .sw-inline-math");
            const endAtomic = endEl?.closest?.(".page-link, .sw-inline-math");
            if (startAtomic && startAtomic === endAtomic && activeEd.contains(startAtomic)) {
              this._normalizingAtomicSelection = true;
              try {
                const expanded = document.createRange();
                expanded.setStartBefore(startAtomic);
                expanded.setEndAfter(startAtomic);
                sel.removeAllRanges();
                sel.addRange(expanded);
                r = expanded;
                startEl =
                  r.startContainer.nodeType === Node.ELEMENT_NODE
                    ? r.startContainer
                    : r.startContainer.parentElement;
              } finally {
                this._normalizingAtomicSelection = false;
              }
            }
          }
          this._lastEditableSelection = {
            editable: activeEd,
            anchorNode: sel.anchorNode || r.startContainer,
            anchorOffset: sel.anchorNode ? sel.anchorOffset : r.startOffset,
            focusNode: sel.focusNode || r.endContainer,
            focusOffset: sel.focusNode ? sel.focusOffset : r.endOffset,
          };
        }
        if (this._pendingInlineMarks && !this._applyingPendingMarks && !this._isComposing) {
          if (!activeEd || !this._isPendingMarksValid(activeEd, r)) {
            this._clearPendingInlineMarks({ syncBar: true });
          }
        }
      } else if (this._pendingInlineMarks && !this._applyingPendingMarks && !this._isComposing) {
        this._clearPendingInlineMarks({ syncBar: true });
      }
      this.updateSelectionToolbar();
      this.scheduleFormatBarSync();
    });

    this.containerEl.addEventListener("pointerenter", (e) => {
      this.containerEl.classList.add("is-pointer-inside");
      if (!this._isScrolling) {
        this._updateHoverTarget(e?.target);
      }
    });
    this.containerEl.addEventListener(
      "pointermove",
      (e) => {
        if (!this._isScrolling) {
          this._updateHoverTarget(e?.target);
        }
      },
      { passive: true }
    );
    this.containerEl.addEventListener("pointerleave", () => {
      this.containerEl.classList.remove("is-pointer-inside");
      this._clearHoveredEls();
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
        !this.colorPopoverEl.contains(e.target) &&
        (!this.turnIntoMenuEl || !this.turnIntoMenuEl.contains(e.target))
      ) {
        this.closeBlockMenu();
      }
      if (
        !this.tableMenuEl.hidden &&
        !this.tableMenuEl.contains(e.target) &&
        !e.target.closest?.(".table-col-handle")
      ) {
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
        this.calloutMenuEl &&
        !this.calloutMenuEl.hidden &&
        !this.calloutMenuEl.contains(e.target) &&
        !e.target.closest?.(".callout-type-btn")
      ) {
        this.closeCalloutMenu();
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
      if (this._guardReadOnly()) return;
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
        if (this._guardReadOnly()) return;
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
        if (this.readOnly) return;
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

  _clearHoveredEls() {
    if (!this._hoveredEls || this._hoveredEls.size === 0) return;
    for (const el of this._hoveredEls) {
      el?.classList?.remove?.("is-hovered");
    }
    this._hoveredEls.clear();
  }

  _updateHoverTarget(target) {
    if (!this._hoveredEls) this._hoveredEls = new Set();
    const next = new Set();
    const row = target?.closest?.(".block-row");
    if (row && (!this.containerEl?.contains || this.containerEl.contains(row))) {
      next.add(row);
      const fmRow = target.closest?.(".fm-row");
      if (fmRow) next.add(fmRow);
      const mathCard = target.closest?.(".block-math-card");
      if (mathCard) next.add(mathCard);
      const inlineMath = target.closest?.(".sw-inline-math");
      if (inlineMath) next.add(inlineMath);
      const mermaidCard = target.closest?.(".block-mermaid-card");
      if (mermaidCard) next.add(mermaidCard);
      const imgFrame = target.closest?.(".block-image-frame");
      if (imgFrame) next.add(imgFrame);
      const tblWrap = target.closest?.(".block-table-wrap");
      if (tblWrap) {
        next.add(tblWrap);
        const tr = target.closest?.("tr");
        if (tr) next.add(tr);
        const cell = target.closest?.(".table-cell");
        if (cell) next.add(cell);
      }
    }
    for (const el of this._hoveredEls) {
      if (!next.has(el)) {
        el?.classList?.remove?.("is-hovered");
      }
    }
    for (const el of next) {
      if (!this._hoveredEls.has(el)) {
        el?.classList?.add?.("is-hovered");
      }
    }
    this._hoveredEls = next;
  }

  cancelPendingRender() {
    this._clearScrollingState();
    this._clearHoveredEls();
    if (this._virtScrollRaf) {
      cancelAnimationFrame(this._virtScrollRaf);
      this._virtScrollRaf = null;
    }
    cancelMathHydration(this.containerEl);
    cancelMathCacheWarmup();
  }

  _markScrolling() {
    if (!this._isScrolling) {
      this._isScrolling = true;
      this.containerEl?.classList?.add?.("is-scrolling");
    }
    this._clearHoveredEls();
    if (this._scrollEndTimer) clearTimeout(this._scrollEndTimer);
    this._scrollEndTimer = setTimeout(() => {
      this._scrollEndTimer = null;
      this._isScrolling = false;
      this._scrollPointerStart = null;
      this.containerEl?.classList?.remove?.("is-scrolling");
    }, 140);
  }

  _clearScrollingState() {
    if (this._scrollEndTimer) {
      clearTimeout(this._scrollEndTimer);
      this._scrollEndTimer = null;
    }
    this._scrollPointerStart = null;
    if (this._isScrolling) {
      this._isScrolling = false;
      this.containerEl?.classList?.remove?.("is-scrolling");
    }
  }

  flushPendingRender() {}

  _getVirtScrollEl() {
    return this.containerEl.closest?.(".editor-scroll") || this.containerEl.parentElement || this.containerEl.parentNode || null;
  }

  _getMountedRow(blockId) {
    if (!blockId) return null;
    const mapped = this._mountedRows?.get(blockId);
    if (mapped && mapped.isConnected !== false) return mapped;
    const esc = typeof CSS !== "undefined" ? CSS.escape(blockId) : blockId;
    return this.containerEl?.querySelector?.(`.block-row[data-id="${esc}"]`) || null;
  }

  disposeVirtualizer() {
    this._cancelPendingReveal();
    this._clearScrollingState();
    this._clearHoveredEls();
    if (this._virtScrollRaf) {
      cancelAnimationFrame(this._virtScrollRaf);
      this._virtScrollRaf = null;
    }
    if (this._virtResizeObserver) {
      this._virtResizeObserver.disconnect();
      this._virtResizeObserver = null;
    }
    if (this._virtScrollEl) {
      if (this._virtOnScroll) {
        this._virtScrollEl.removeEventListener?.("scroll", this._virtOnScroll);
      }
      if (this._virtOnWheel) {
        this._virtScrollEl.removeEventListener?.("wheel", this._virtOnWheel);
      }
      if (this._virtOnPointerDown) {
        this._virtScrollEl.removeEventListener?.("pointerdown", this._virtOnPointerDown);
      }
      if (this._virtOnPointerMove) {
        this._virtScrollEl.removeEventListener?.("pointermove", this._virtOnPointerMove);
      }
      if (this._virtCancelReveal) {
        this._virtScrollEl.removeEventListener?.("touchstart", this._virtCancelReveal);
      }
    }
    this._virtScrollEl = null;
    this._virtOnScroll = null;
    this._virtOnWheel = null;
    this._virtOnPointerDown = null;
    this._virtOnPointerMove = null;
    this._virtCancelReveal = null;
    this._mountedRows?.clear();
    this._virtRowPool?.clear?.();
    this._virtTopSpacer = null;
    this._virtBottomSpacer = null;
    this._virtGapSpacers = [];
    this._virt = null;
    this._lastVirtContainerWidth = 0;
    this._lastVirtDpr = 1;
    this._virtRowMarginPx = null;
    this._virtAnchor = null;
    this._virtContainerOffsetPx = null;
    this._lastVirtWin = null;
    this._lastVirtPinnedSig = null;
    this.containerEl?.classList?.remove?.("is-virtualized");
  }

  _cancelPendingReveal() {
    this._revealSeq += 1;
    this._pendingReveal = null;
    if (this._virtRevealRaf) {
      cancelAnimationFrame(this._virtRevealRaf);
      this._virtRevealRaf = null;
    }
    this._cancelPendingCaretReveal();
  }

  _cancelPendingCaretReveal() {
    this._caretRevealSeq = (this._caretRevealSeq || 0) + 1;
    if (this._caretRevealRaf !== null && this._caretRevealRaf !== undefined) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this._caretRevealRaf);
      }
      this._caretRevealRaf = null;
    }
    if (this._caretRevealCleanup) {
      const cleanup = this._caretRevealCleanup;
      this._caretRevealCleanup = null;
      cleanup();
    }
  }

  _getFocusEndpointRange(editable) {
    if (!editable || typeof window === "undefined" || typeof document === "undefined") return null;
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0) return null;
    const baseRange = sel.getRangeAt(0);
    const focusNode = sel.focusNode || baseRange?.endContainer;
    const focusOffset = sel.focusNode ? sel.focusOffset : baseRange?.endOffset;
    if (!focusNode || typeof focusOffset !== "number" || !editable.contains(focusNode)) return null;
    try {
      const r = document.createRange();
      r.setStart(focusNode, focusOffset);
      r.collapse(true);
      return r;
    } catch {
      return null;
    }
  }

  _revealRestoredSelectionEndpoint(editable, blockId) {
    this._cancelPendingCaretReveal();
    const scrollEl = this._getVirtScrollEl();
    if (!editable || !scrollEl || typeof scrollEl.getBoundingClientRect !== "function") {
      return false;
    }

    const measureFocusRect = (r) => {
      let rr = r.getBoundingClientRect();
      if (rr.height <= 0 && typeof r.getClientRects === "function") {
        const rects = r.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          if (rects[i] && rects[i].height > 0) {
            rr = rects[i];
            break;
          }
        }
      }
      return rr;
    };
    const isVisibleInScroll = (sr, rr) =>
      Boolean(sr && sr.height > 0 && rr && rr.height > 0 && rr.top >= sr.top - 1 && rr.bottom <= sr.bottom + 1);

    if (typeof requestAnimationFrame !== "function") {
      const focusRange = this._getFocusEndpointRange(editable);
      if (!focusRange || typeof focusRange.getBoundingClientRect !== "function") return false;
      const sr = scrollEl.getBoundingClientRect();
      if (!sr || sr.height <= 0) return false;
      const rr = measureFocusRect(focusRange);
      if (isVisibleInScroll(sr, rr)) return false;
      return scrollRangeIntoContainer(scrollEl, focusRange, "center");
    }

    const seq = this._caretRevealSeq;
    const docGen = this.docGen;
    const docRev = this._docRevision;
    let expectedScrollTop = scrollEl.scrollTop || 0;
    let remainingFrames = 2;

    const onUserScrollIntent = () => {
      this._cancelPendingCaretReveal();
    };
    if (typeof scrollEl.addEventListener === "function") {
      scrollEl.addEventListener("wheel", onUserScrollIntent, { passive: true });
      scrollEl.addEventListener("pointerdown", onUserScrollIntent, { passive: true });
      scrollEl.addEventListener("touchstart", onUserScrollIntent, { passive: true });
      this._caretRevealCleanup = () => {
        scrollEl.removeEventListener?.("wheel", onUserScrollIntent);
        scrollEl.removeEventListener?.("pointerdown", onUserScrollIntent);
        scrollEl.removeEventListener?.("touchstart", onUserScrollIntent);
      };
    }

    const settle = () => {
      if (this._caretRevealSeq !== seq) return;
      this._caretRevealRaf = null;
      if (
        docGen !== this.docGen ||
        docRev !== this._docRevision ||
        editable.isConnected === false ||
        (this._lastFocusedBlockId && blockId && this._lastFocusedBlockId !== blockId) ||
        Math.abs((scrollEl.scrollTop || 0) - expectedScrollTop) > 2
      ) {
        this._cancelPendingCaretReveal();
        return;
      }
      const r = this._getFocusEndpointRange(editable);
      if (!r || typeof r.getBoundingClientRect !== "function") {
        this._cancelPendingCaretReveal();
        return;
      }
      const sr = scrollEl.getBoundingClientRect();
      if (!sr || sr.height <= 0) {
        this._cancelPendingCaretReveal();
        return;
      }
      const rr = measureFocusRect(r);
      if (isVisibleInScroll(sr, rr)) {
        this._cancelPendingCaretReveal();
        return;
      }
      scrollRangeIntoContainer(scrollEl, r, "center");
      expectedScrollTop = scrollEl.scrollTop || 0;
      remainingFrames -= 1;
      if (remainingFrames > 0) {
        const rAfter = this._getFocusEndpointRange(editable);
        const rrAfter = rAfter && typeof rAfter.getBoundingClientRect === "function" ? measureFocusRect(rAfter) : null;
        if (isVisibleInScroll(sr, rrAfter)) {
          this._cancelPendingCaretReveal();
          return;
        }
        this._caretRevealRaf = requestAnimationFrame(settle);
      } else {
        this._cancelPendingCaretReveal();
      }
    };
    this._caretRevealRaf = requestAnimationFrame(settle);
    return true;
  }

  getTopVisibleBlockIndex() {
    if (!this._virt) return -1;
    const scrollEl = this._getVirtScrollEl();
    if (!scrollEl) return -1;
    const cOff = this._getContainerOffsetInScroll(scrollEl);
    const localOffset = Math.max(0, (scrollEl.scrollTop || 0) - cOff + 96);
    const found = this._virt.findRowAtOffset(localOffset);
    if (found >= 0) return found;
    return this.blocks.length > 0 && localOffset >= this._virt.totalHeight()
      ? this.blocks.length - 1
      : -1;
  }

  _getVirtContainerWidth() {
    const cr = typeof this.containerEl?.getBoundingClientRect === "function"
      ? this.containerEl.getBoundingClientRect()
      : null;
    if (cr && cr.width > 0) return cr.width;
    return this.containerEl?.clientWidth || this._getVirtScrollEl()?.clientWidth || 760;
  }

  _getContainerOffsetInScroll(scrollEl, { fresh = false } = {}) {
    if (!scrollEl || !this.containerEl) return 0;
    if (!fresh && typeof this._virtContainerOffsetPx === "number") {
      return this._virtContainerOffsetPx;
    }
    if (
      typeof scrollEl.getBoundingClientRect !== "function" ||
      typeof this.containerEl.getBoundingClientRect !== "function"
    ) {
      this._virtContainerOffsetPx = 0;
      return 0;
    }
    const sr = scrollEl.getBoundingClientRect();
    const cr = this.containerEl.getBoundingClientRect();
    const offset = Math.max(0, cr.top - sr.top + (scrollEl.scrollTop || 0));
    this._virtContainerOffsetPx = offset;
    return offset;
  }

  _getNoteZoom() {
    if (typeof this._cachedNoteZoom === "number" && this._cachedNoteZoom > 0) {
      return this._cachedNoteZoom;
    }
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") return 1;
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--sw-note-zoom");
    const z = parseFloat(raw);
    const resolved = Number.isFinite(z) && z > 0 ? z : 1;
    this._cachedNoteZoom = resolved;
    return resolved;
  }

  handleNoteZoomChange() {
    this._cachedNoteZoom = null;
    this._virtContainerOffsetPx = null;
    if (!this._virt || !this._visCache) return;
    const curDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    this._rebuildVirtForReflow(this._getVirtContainerWidth(), curDpr);
  }

  _measureRowExtent(row, cachedMarginPx = null) {
    if (!row) return 0;
    const z = this._getNoteZoom();
    let boxH = 0;
    if (typeof row.getBoundingClientRect === "function") {
      const r = row.getBoundingClientRect();
      if (r && r.height > 0) boxH = r.height;
    }
    if (boxH <= 0) boxH = (row.offsetHeight || 0) * z;
    if (boxH <= 0) return 0;
    let margin = 0;
    if (cachedMarginPx !== null) {
      margin = cachedMarginPx;
    } else if (typeof getComputedStyle === "function" && row.nodeType === 1) {
      const cs = getComputedStyle(row);
      margin = ((parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)) * z;
    }
    return Math.max(1, boxH + margin);
  }

  _findFirstVisibleMountedRow(scrollEl) {
    if (
      !scrollEl ||
      !this._lastVirtWin?.mountedIndices?.length ||
      typeof scrollEl.getBoundingClientRect !== "function"
    ) {
      return null;
    }
    const scrollRect = scrollEl.getBoundingClientRect();
    if (!scrollRect || scrollRect.height <= 0) return null;
    for (const idx of this._lastVirtWin.mountedIndices) {
      const id = this.blocks[idx]?.id;
      if (!id) continue;
      const row = this._mountedRows.get(id);
      if (!row || row.isConnected === false || typeof row.getBoundingClientRect !== "function") continue;
      const rr = row.getBoundingClientRect();
      if (rr.height > 0 && rr.bottom > scrollRect.top + 1) {
        return { id, idx, offsetInViewport: rr.top - scrollRect.top };
      }
    }
    return null;
  }

  _updateVirtAnchor(scrollEl) {
    const a = this._findFirstVisibleMountedRow(scrollEl);
    if (a) this._virtAnchor = a;
  }

  _measureMountedRowsBatch(targetRows = null) {
    if (!this._virt || !this._mountedRows?.size) return false;
    // Cache margin-top + margin-bottom for plain rows once per reflow to avoid repeated getComputedStyle.
    const updates = [];
    const iter = targetRows
      ? targetRows.map((row) => [row?.dataset?.id, row])
      : this._mountedRows.entries();
    for (const [id, row] of iter) {
      if (!id || !row || row.isConnected === false) continue;
      const idx = this.indexOfBlockId(id);
      if (idx === -1) continue;
      const isPlain = !row.classList?.contains?.("block-heading") && !row.classList?.contains?.("block-divider");
      let margin = null;
      if (isPlain) {
        if (this._virtRowMarginPx === null && typeof getComputedStyle === "function" && row.nodeType === 1) {
          const cs = getComputedStyle(row);
          const z = this._getNoteZoom();
          this._virtRowMarginPx = ((parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)) * z;
        }
        margin = this._virtRowMarginPx ?? 0;
      }
      const h = this._measureRowExtent(row, margin);
      if (h > 0) updates.push([id, idx, h]);
    }
    // Write phase: update Fenwick tree and spacer heights in one batch.
    let changed = false;
    for (let k = 0; k < updates.length; k++) {
      const [id, idx, h] = updates[k];
      if (this._virt.setHeight(idx, h, true)) {
        this._measuredHeights.set(id, h);
        changed = true;
      }
    }
    if (changed && this._virtTopSpacer && this._virtBottomSpacer && this._lastVirtWin) {
      this._syncVirtSpacers(this._lastVirtWin.mountedIndices);
    }
    return changed;
  }

  _rebuildVirtForReflow(newWidth, newDpr) {
    if (!this._virt || !this._visCache) return;
    const scrollEl = this._getVirtScrollEl();
    // Use the pre-reflow tracked anchor so CSS wrapping above the viewport cannot shift us off the row.
    const anchor = !this._pendingReveal
      ? (this._virtAnchor && this.indexOfBlockId(this._virtAnchor.id) !== -1
          ? { ...this._virtAnchor, idx: this.indexOfBlockId(this._virtAnchor.id) }
          : this._findFirstVisibleMountedRow(scrollEl))
      : null;
    this._lastVirtContainerWidth = newWidth;
    this._lastVirtDpr = newDpr;
    this._virtRowMarginPx = null;
    this._virtContainerOffsetPx = null;
    this._virtRowPool?.clear?.();
    this._lastVirtWin = null;
    this._lastVirtPinnedSig = null;
    this._measuredHeights.clear();

    const z = this._getNoteZoom();
    const unzoomedWidth = Math.max(180, newWidth / z);
    const heightsPx = new Array(this.blocks.length);
    for (let i = 0; i < this.blocks.length; i++) {
      heightsPx[i] = estimateBlockHeight(this.blocks[i], unzoomedWidth) * z;
    }
    this._virt.build(heightsPx, this._visCache.visible);

    if (this._pendingReveal) {
      const pr = this._pendingReveal;
      const cOff = this._getContainerOffsetInScroll(scrollEl);
      const rowTop = this._virt.prefixSum(pr.targetIdx);
      const rowH = this._virt.getHeight(pr.targetIdx);
      const vh = scrollEl?.clientHeight || 720;
      if (scrollEl) {
        scrollEl.scrollTop =
          pr.align === "start"
            ? Math.max(0, cOff + rowTop - 12)
            : Math.max(0, cOff + rowTop - Math.max(0, Math.floor((vh - rowH) / 2)));
      }
      this._applyVirtWindow(false, [pr.targetIdx]);
      this._scheduleRevealSettle(pr.seq);
      return;
    }

    if (anchor && scrollEl) {
      const cOff = this._getContainerOffsetInScroll(scrollEl);
      const nextTop = this._virt.prefixSum(anchor.idx);
      scrollEl.scrollTop = Math.max(0, cOff + nextTop - anchor.offsetInViewport);
      this._applyVirtWindow(false, [anchor.idx]);
      const row = this._mountedRows.get(anchor.id);
      if (row && typeof row.getBoundingClientRect === "function" && typeof scrollEl.getBoundingClientRect === "function") {
        const sr = scrollEl.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        const err = (rr.top - sr.top) - anchor.offsetInViewport;
        if (Math.abs(err) > 0.5) {
          scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + err);
        }
      }
      this._updateVirtAnchor(scrollEl);
      return;
    }

    this._applyVirtWindow(false);
  }

  _ensureVirtInfra(genSnapshot) {
    this._virtDocGen = genSnapshot;
    const scrollEl = this._getVirtScrollEl();
    if (scrollEl && this._virtScrollEl !== scrollEl) {
      if (this._virtScrollEl) {
        if (this._virtOnScroll) {
          this._virtScrollEl.removeEventListener?.("scroll", this._virtOnScroll);
        }
        if (this._virtOnWheel) {
          this._virtScrollEl.removeEventListener?.("wheel", this._virtOnWheel);
        }
        if (this._virtOnPointerDown) {
          this._virtScrollEl.removeEventListener?.("pointerdown", this._virtOnPointerDown);
        }
        if (this._virtOnPointerMove) {
          this._virtScrollEl.removeEventListener?.("pointermove", this._virtOnPointerMove);
        }
        if (this._virtCancelReveal) {
          this._virtScrollEl.removeEventListener?.("touchstart", this._virtCancelReveal);
        }
      }
      this._virtScrollEl = scrollEl;
      this._virtOnScroll = () => {
        if (this.docGen !== this._virtDocGen || !this._virt) return;
        this._markScrolling();
        if (this._virtScrollRaf) return;
        this._virtScrollRaf = requestAnimationFrame(() => {
          this._virtScrollRaf = null;
          if (this.docGen === this._virtDocGen && this._virt) this._applyVirtWindow();
        });
      };
      this._virtOnWheel = () => {
        if (this.docGen !== this._virtDocGen) return;
        this._markScrolling();
        if (this._pendingReveal) this._cancelPendingReveal();
      };
      this._virtOnPointerDown = () => {
        this._clearScrollingState();
        if (this._pendingReveal) this._cancelPendingReveal();
      };
      this._virtOnPointerMove = (e) => {
        if (!this._isScrolling) return;
        const x = Number(e?.clientX);
        const y = Number(e?.clientY);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        if (!this._scrollPointerStart) {
          this._scrollPointerStart = { x, y };
          return;
        }
        if (Math.hypot(x - this._scrollPointerStart.x, y - this._scrollPointerStart.y) > 2) {
          this._clearScrollingState();
          this._updateHoverTarget(e?.target);
        }
      };
      this._virtCancelReveal = () => {
        if (this._pendingReveal) this._cancelPendingReveal();
      };
      scrollEl.addEventListener?.("scroll", this._virtOnScroll, { passive: true });
      scrollEl.addEventListener?.("wheel", this._virtOnWheel, { passive: true });
      scrollEl.addEventListener?.("pointerdown", this._virtOnPointerDown, { passive: true });
      scrollEl.addEventListener?.("pointermove", this._virtOnPointerMove, { passive: true });
      scrollEl.addEventListener?.("touchstart", this._virtCancelReveal, { passive: true });
    }
    this._lastVirtContainerWidth = this._getVirtContainerWidth();
    this._lastVirtDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    if (typeof ResizeObserver !== "undefined" && !this._virtResizeObserver) {
      this._virtResizeObserver = new ResizeObserver((entries) => {
        if (this.docGen !== this._virtDocGen || !this._virt || this.isRendering) return;
        const sEl = this._virtScrollEl;
        const curDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        let widthChanged = Math.abs(curDpr - this._lastVirtDpr) > 0.001;
        let newWidth = this._lastVirtContainerWidth;

        // Read phase: detect container width changes and row extent changes before writes.
        const rowUpdates = [];
        for (const entry of entries) {
          const target = entry.target;
          if (target === this.containerEl) {
            const w = entry.contentRect?.width || this._getVirtContainerWidth();
            if (w > 0 && Math.abs(w - this._lastVirtContainerWidth) > 1) {
              widthChanged = true;
              newWidth = w;
            }
            continue;
          }
          const id = target?.dataset?.id;
          if (!id) continue;
          const idx = this.indexOfBlockId(id);
          if (idx === -1) continue;
          const bbSize = entry.borderBoxSize?.[0]?.blockSize;
          let h = 0;
          if (typeof bbSize === "number" && bbSize > 0) {
            const z = this._getNoteZoom();
            const isPlain =
              !target.classList?.contains?.("block-heading") &&
              !target.classList?.contains?.("block-divider");
            let margin = 0;
            if (isPlain) {
              if (this._virtRowMarginPx === null && typeof getComputedStyle === "function" && target.nodeType === 1) {
                const cs = getComputedStyle(target);
                this._virtRowMarginPx = ((parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)) * z;
              }
              margin = this._virtRowMarginPx ?? 0;
            } else if (typeof getComputedStyle === "function" && target.nodeType === 1) {
              const cs = getComputedStyle(target);
              margin = ((parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0)) * z;
            }
            h = Math.max(1, bbSize * z + margin);
          } else {
            h = this._measureRowExtent(target);
          }
          if (h > 0) rowUpdates.push([id, idx, h]);
        }

        if (widthChanged) {
          this._rebuildVirtForReflow(newWidth > 0 ? newWidth : this._getVirtContainerWidth(), curDpr);
          return;
        }

        if (!rowUpdates.length) return;
        const cOff = this._getContainerOffsetInScroll(sEl);
        const firstVisibleIdx = this._virt.findRowAtOffset(Math.max(0, (sEl?.scrollTop || 0) - cOff));
        const affectsAboveViewport =
          firstVisibleIdx >= 0 && rowUpdates.some(([, idx]) => idx < firstVisibleIdx);
        const anchor = !this._pendingReveal && affectsAboveViewport
          ? this._findFirstVisibleMountedRow(sEl)
          : null;
        let anchorBeforeTop = null;
        if (anchor && sEl && typeof sEl.getBoundingClientRect === "function") {
          const aRow = this._mountedRows.get(anchor.id);
          if (aRow && typeof aRow.getBoundingClientRect === "function") {
            anchorBeforeTop = aRow.getBoundingClientRect().top;
          }
        }

        let spacerDirty = false;
        for (let k = 0; k < rowUpdates.length; k++) {
          const [id, idx, h] = rowUpdates[k];
          if (this._virt.setHeight(idx, h, true)) {
            this._measuredHeights.set(id, h);
            spacerDirty = true;
          }
        }
        if (spacerDirty && this._virtTopSpacer && this._virtBottomSpacer && this._lastVirtWin) {
          this._syncVirtSpacers(this._lastVirtWin.mountedIndices);
        }

        if (this._pendingReveal) {
          this._scheduleRevealSettle(this._pendingReveal.seq);
        } else if (spacerDirty && anchor && anchorBeforeTop !== null && sEl && sEl.scrollTop > 0) {
          const aRow = this._mountedRows.get(anchor.id);
          if (aRow && typeof aRow.getBoundingClientRect === "function") {
            const shift = aRow.getBoundingClientRect().top - anchorBeforeTop;
            if (Math.abs(shift) > 0.5) {
              sEl.scrollTop = Math.max(0, sEl.scrollTop + shift);
            }
          }
        }
      });
      this._virtResizeObserver.observe?.(this.containerEl);
    }
  }

  _retireVirtRow(id, row, poolEntry = null) {
    this._virtResizeObserver?.unobserve?.(row);
    row.remove?.();
    this._mountedRows.delete(id);
    if (poolEntry && row && !this._dirtyDomIds?.has(id) && !row.querySelector?.(".is-giant-block")) {
      if (!this._virtRowPool) this._virtRowPool = new Map();
      if (this._virtRowPool.has(id)) {
        this._virtRowPool.delete(id);
      }
      this._virtRowPool.set(id, { row, ...poolEntry });
      while (this._virtRowPool.size > MAX_VIRT_ROW_POOL) {
        const oldestKey = this._virtRowPool.keys().next().value;
        this._virtRowPool.delete(oldestKey);
      }
    }
  }

  _syncVirtSpacers(mountedIndices) {
    if (!this._virt || !mountedIndices.length) return;
    const z = this._getNoteZoom();
    const totalPx = this._virt.totalHeight();
    const topPx = this._virt.prefixSum(mountedIndices[0]);
    const botPx = Math.max(0, totalPx - this._virt.prefixSum(mountedIndices[mountedIndices.length - 1] + 1));
    const topH = `${topPx / z}px`;
    const botH = `${botPx / z}px`;
    if (this._virtTopSpacer && this._virtTopSpacer.style.height !== topH) {
      this._virtTopSpacer.style.height = topH;
    }
    if (this._virtBottomSpacer && this._virtBottomSpacer.style.height !== botH) {
      this._virtBottomSpacer.style.height = botH;
    }
  }

  _makeSpacer(h = 0, cls = "editor-virt-spacer") {
    const z = this._getNoteZoom();
    const d = document.createElement("div");
    d.className = cls;
    d.setAttribute("aria-hidden", "true");
    d.style.height = `${h / z}px`;
    return d;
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

  makeRemoteImageGrantKey(docGen, block) {
    return `${docGen}::${block?.id || ""}::${String(block?.src || "").trim()}`;
  }

  revokeRemoteImageUrl(key) {
    const entry = this._remoteImageGrants?.get(key);
    if (entry?.blobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(entry.blobUrl);
      } catch {
        // Ignore already-revoked URL
      }
    }
    this._remoteImageGrants?.delete(key);
  }

  revokeAllRemoteImageUrls() {
    if (!this._remoteImageGrants) return;
    for (const key of Array.from(this._remoteImageGrants.keys())) {
      this.revokeRemoteImageUrl(key);
    }
  }

  loadDocument(blocks, collapsedIndices = [], { scrollTop = 0 } = {}) {
    this.cancelPendingRender();
    this.disposeVirtualizer();
    const scrollEl = this._getVirtScrollEl();
    const targetScroll = Number.isFinite(Number(scrollTop)) && Number(scrollTop) > 0
      ? Number(scrollTop)
      : 0;
    if (scrollEl) {
      scrollEl.scrollTop = targetScroll;
    }
    this._dirtyGiantIds?.clear();
    this._measuredHeights?.clear();
    this.revokeAllRemoteImageUrls();
    this.docGen += 1;
    this._docRevision += 1;
    this.blocks = blocks?.length
      ? cloneBlocks(blocks)
      : [{ id: genBlockId(), type: "paragraph", content: "" }];
    this.rebuildIndexMap();
    this._dirtyDomIds.clear();
    this._isComposing = false;
    this._composingBlockId = null;
    this._pendingInlineMarks = null;
    this._lastEditableSelection = null;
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
    this._typingGroupSeq = 0;
    this.cleanupPointerDrag();
    this.cleanupTableResizeDrag();
    this.cleanupTableColResize(false);
    this.cleanupTableReorderDrag();
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.closeTableMenu();
    this.closeColorPopover();
    this.closeFormatPopover();
    this.closeMathPopover();
    this.closeCalloutMenu();
    this.closeInlineAi(false);
    this.linkAutocomplete.close();
    this.hideSelectionToolbar();
    this.render();
    if (scrollEl) {
      if (targetScroll === 0) {
        scrollEl.scrollTop = 0;
      } else {
        const maxScroll = Math.max(0, (scrollEl.scrollHeight || targetScroll) - (scrollEl.clientHeight || 0));
        scrollEl.scrollTop = Math.min(targetScroll, maxScroll);
      }
    }
    this.notifyBlockSelectionChange();
    this.updateBlockSelectionBar();
    this.scheduleFormatBarSync();
  }

  isInteracting() {
    return Boolean(
      this.pointerDrag?.started ||
        this.marquee?.active ||
        this.tableResizeDrag ||
        this.tableColResize ||
        this.tableReorderDrag?.started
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
      const blockIdx = this.indexOfBlockId(row.dataset.id);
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
    const incomingBlocks = blocks?.length
      ? cloneBlocks(blocks)
      : [{ id: genBlockId(), type: "paragraph", content: "" }];
    const estBytes = estimateBlocksBytes(this.blocks) + estimateBlocksBytes(incomingBlocks);
    const trackUndo = estBytes <= MAX_HISTORY_BYTES;
    const removed = trackUndo ? cloneBlocks(this.blocks) : null;
    const sel0 = trackUndo ? this.captureSelState() : null;
    this.disposeVirtualizer();
    this._dirtyGiantIds?.clear();
    this._measuredHeights?.clear();

    const prevFm = this.blocks.find((b) => b.type === "frontmatter");
    const fmWasCollapsed = Boolean(prevFm && this.collapsedFrontmatterIds.has(prevFm.id));
    const fmWasRaw = Boolean(prevFm && this.rawFrontmatterIds.has(prevFm.id));

    this.docGen += 1;
    this.blocks = incomingBlocks;
    this.rebuildIndexMap();
    if (trackUndo) {
      const ops = [{ kind: "splice", index: 0, removed, inserted: cloneBlocks(this.blocks) }];
      this.recordUndoTransaction(ops, sel0, { blockId: this.blocks[0]?.id || null, offset: null });
    } else {
      this.undoStack = [];
      this.redoStack = [];
      this._docRevision = (this._docRevision || 0) + 1;
      this.scheduleFormatBarSync();
    }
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
    this.cleanupTableReorderDrag();
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.closeTableMenu();
    this.closeColorPopover();
    this.closeFormatPopover();
    this.closeMathPopover();
    this.closeCalloutMenu();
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
    if (this._dirtyGiantIds?.size > 0) this._flushAllDirtyGiantChunks();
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
    for (let i = 0; i < this.undoStack.length; i++) total += this.undoStack[i].bytes || 0;
    for (let i = 0; i < this.redoStack.length; i++) total += this.redoStack[i].bytes || 0;
    return total;
  }

  _trimHistoryBudget(preferDropRedo = false) {
    while (this.undoStack.length > MAX_HISTORY_ENTRIES) this.undoStack.shift();
    while (this.redoStack.length > MAX_HISTORY_ENTRIES) this.redoStack.shift();
    while (this._totalHistoryBytes() > MAX_HISTORY_BYTES) {
      if (preferDropRedo && this.redoStack.length > 0) this.redoStack.shift();
      else if (this.undoStack.length > 0) this.undoStack.shift();
      else if (this.redoStack.length > 0) this.redoStack.shift();
      else break;
    }
  }

  resetTypingUndoGroup() {
    this._typingGroupSeq += 1;
  }

  diffTextRange(before, after) {
    const a = String(before ?? "");
    const b = String(after ?? "");
    if (a === b) return null;
    const aLen = a.length;
    const bLen = b.length;
    const minLen = Math.min(aLen, bLen);
    let start = 0;
    if (minLen <= 4096 || a.slice(0, 4096) !== b.slice(0, 4096)) {
      const cap = Math.min(minLen, 4096);
      while (start < cap && a.charCodeAt(start) === b.charCodeAt(start)) start += 1;
    } else {
      let lo = 4096;
      let hi = minLen;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (a.slice(lo, mid) === b.slice(lo, mid)) lo = mid;
        else hi = mid - 1;
      }
      start = lo;
    }
    let aEnd = aLen;
    let bEnd = bLen;
    const maxSuf = Math.min(aLen - start, bLen - start);
    if (maxSuf > 0) {
      if (maxSuf <= 4096 || a.slice(aLen - 4096) !== b.slice(bLen - 4096)) {
        while (aEnd > start && bEnd > start && a.charCodeAt(aEnd - 1) === b.charCodeAt(bEnd - 1)) {
          aEnd -= 1;
          bEnd -= 1;
        }
      } else {
        let lo = 4096;
        let hi = maxSuf;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (a.slice(aLen - mid, aLen - lo) === b.slice(bLen - mid, bLen - lo)) lo = mid;
          else hi = mid - 1;
        }
        aEnd -= lo;
        bEnd -= lo;
      }
    }
    return {
      start,
      removed: a.slice(start, aEnd),
      inserted: b.slice(start, bEnd),
    };
  }

  applyTextDiff(str, op, reverse) {
    const s = String(str ?? "");
    return reverse
      ? s.slice(0, op.start) + op.removed + s.slice(op.start + op.inserted.length)
      : s.slice(0, op.start) + op.inserted + s.slice(op.start + op.removed.length);
  }

  estimateUndoOpBytes(op) {
    if (!op) return 0;
    if (op.kind === "text" || op.kind === "table_cell") {
      return 96 + ((op.removed?.length || 0) + (op.inserted?.length || 0)) * 2;
    }
    if (op.kind === "block") {
      return 64 + estimateBlockBytes(op.before) + estimateBlockBytes(op.after);
    }
    if (op.kind === "block_meta") {
      return 64 + estimateBlockBytes(op.beforeMeta) + estimateBlockBytes(op.afterMeta);
    }
    if (op.kind === "split") {
      return 128 + (op.removed?.length || 0) * 2 + estimateBlockBytes(op.rightMeta);
    }
    if (op.kind === "merge") {
      return 128 + estimateBlockBytes(op.rightMeta);
    }
    if (op.kind === "move") {
      return 64;
    }
    if (op.kind === "splice") {
      let bytes = 64;
      for (const b of op.removed || []) bytes += estimateBlockBytes(b);
      for (const b of op.inserted || []) bytes += estimateBlockBytes(b);
      return bytes;
    }
    if (op.kind === "collapse") {
      return 64 + ((op.added?.length || 0) + (op.removed?.length || 0)) * 32;
    }
    return 64;
  }

  estimateTxBytes(ops) {
    let total = 64;
    for (let i = 0; i < ops.length; i++) total += this.estimateUndoOpBytes(ops[i]);
    return total;
  }

  captureSelState(preferredBlockId = null) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const activeRow =
      active && this.containerEl?.contains?.(active) ? active.closest?.(".block-row") : null;
    const activeBlockId = activeRow?.dataset?.id || null;
    const useActive = Boolean(activeRow && (!preferredBlockId || activeBlockId === preferredBlockId));
    const blockId = useActive
      ? activeBlockId
      : preferredBlockId || activeBlockId || this._lastFocusedBlockId || null;
    const hadFocus = useActive;
    let offset = null;
    let anchorOffset = null;
    let focusOffset = null;
    let tableCell = null;
    if (useActive && active?.classList?.contains("block-editable")) {
      const selOff = getSelectionCharOffsets(active);
      if (selOff) {
        offset = selOff.focus;
        if (selOff.anchor !== selOff.focus) {
          anchorOffset = selOff.anchor;
          focusOffset = selOff.focus;
        }
      } else {
        offset = getCaretOffsetInText(active);
      }
    } else if (useActive && active?.classList?.contains("table-cell-editable")) {
      const row = Number(active.dataset?.row);
      const col = Number(active.dataset?.col);
      if (Number.isInteger(row) && row >= 0 && Number.isInteger(col) && col >= 0) {
        tableCell = { row, col, offset: getCaretOffsetInText(active) };
      }
    }
    return {
      blockId,
      hadFocus,
      offset,
      ...(anchorOffset !== null && focusOffset !== null ? { anchorOffset, focusOffset } : {}),
      ...(tableCell ? { tableCell } : {}),
      selectedIds: this.selectedBlockIds?.size ? Array.from(this.selectedBlockIds) : null,
    };
  }

  _canCoalesceText(top, op, coalesceKey, now) {
    if (!top || !coalesceKey || top.coalesceKey !== coalesceKey || now - top.ts > 1000) {
      return false;
    }
    if (top.ops.length !== 1) return false;
    const prev = top.ops[0];
    if (prev.kind !== op.kind || prev.id !== op.id) return false;
    if (op.kind === "text" && prev.field !== op.field) return false;
    if (op.kind === "table_cell" && (prev.row !== op.row || prev.col !== op.col)) return false;
    return op.start >= prev.start && op.start + op.removed.length <= prev.start + prev.inserted.length;
  }

  recordUndoTransaction(ops, beforeSel = null, afterSel = null, { coalesceKey = null } = {}) {
    if (!Array.isArray(ops) || !ops.length) return false;
    if (!this.undoStack) this.undoStack = [];
    if (!coalesceKey) this.resetTypingUndoGroup();
    const now = Date.now();
    this.redoStack = [];
    this._docRevision = (this._docRevision || 0) + 1;

    const top = this.undoStack[this.undoStack.length - 1];
    if (
      ops.length === 1 &&
      (ops[0].kind === "text" || ops[0].kind === "table_cell") &&
      this._canCoalesceText(top, ops[0], coalesceKey, now)
    ) {
      const prev = top.ops[0];
      const cur = ops[0];
      const rel = cur.start - prev.start;
      const mergedInserted =
        prev.inserted.slice(0, rel) + cur.inserted + prev.inserted.slice(rel + cur.removed.length);
      const nextBytes =
        96 + ((prev.removed?.length || 0) + mergedInserted.length) * 2 + 64;
      if (nextBytes <= MAX_HISTORY_BYTES) {
        prev.inserted = mergedInserted;
        top.afterSel = afterSel;
        top.ts = now;
        top.bytes = nextBytes;
        if (prev.removed === "" && prev.inserted === "") this.undoStack.pop();
        else this._trimHistoryBudget(true);
        this.scheduleFormatBarSync();
        return true;
      }
    }

    const bytes = this.estimateTxBytes(ops);
    if (bytes > MAX_HISTORY_BYTES) {
      this.undoStack = [];
      this.redoStack = [];
      this.onToast?.(
        "Undo history cleared: edit exceeds the 8 MiB in-memory undo limit and cannot be undone with Ctrl+Z.",
        false
      );
      this.scheduleFormatBarSync();
      return false;
    }

    this.undoStack.push({ ops, beforeSel, afterSel, bytes, coalesceKey, ts: now });
    this._trimHistoryBudget(true);
    this.scheduleFormatBarSync();
    return true;
  }

  recordTableCellUndo(blockId, row, col, beforeVal, afterVal, { coalesce = false, beforeSel = null } = {}) {
    const diff = this.diffTextRange(beforeVal, afterVal);
    if (!diff) return false;
    return this.recordUndoTransaction(
      [{ kind: "table_cell", id: blockId, row, col, ...diff }],
      beforeSel || this.captureSelState(blockId),
      this.captureSelState(blockId),
      { coalesceKey: coalesce ? `${blockId}:cell:${row}:${col}:${this._typingGroupSeq}` : null }
    );
  }

  cloneBlockById(blockId) {
    const idx = this.indexOfBlockId(blockId);
    return idx !== -1 ? cloneBlock(this.blocks[idx]) : null;
  }

  recordBlockSnapshotDiff(beforeSnap, blockId, beforeSel = null) {
    if (!beforeSnap) return false;
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return false;
    const op = this._diffSingleBlockOp(beforeSnap, cloneBlock(this.blocks[idx]));
    return op
      ? this.recordUndoTransaction(
          [op],
          beforeSel || this.captureSelState(blockId),
          this.captureSelState(blockId)
        )
      : false;
  }

  recordTextUndo(blockId, field, beforeVal, afterVal, { coalesce = false, coalesceKey = null, beforeSel = null } = {}) {
    const diff = this.diffTextRange(beforeVal, afterVal);
    if (!diff) return false;
    const key = coalesce ? coalesceKey || `${blockId}:${field}:${this._typingGroupSeq}` : null;
    return this.recordUndoTransaction(
      [{ kind: "text", id: blockId, field, ...diff }],
      beforeSel,
      this.captureSelState(),
      { coalesceKey: key }
    );
  }

  _diffSingleBlockOp(before, after) {
    if (!before || !after || before.id !== after.id) return { kind: "block", id: after?.id || before?.id, before, after };
    const keysA = Object.keys(before);
    const keysB = Object.keys(after);
    if (keysA.length === keysB.length) {
      let diffField = null;
      let validTextDiff = true;
      for (const k of keysA) {
        if (!Object.prototype.hasOwnProperty.call(after, k) || !valuesEqual(before[k], after[k])) {
          if (diffField === null && (k === "content" || k === "raw")) diffField = k;
          else {
            validTextDiff = false;
            break;
          }
        }
      }
      if (validTextDiff && diffField) {
        const diff = this.diffTextRange(before[diffField], after[diffField]);
        return diff ? { kind: "text", id: before.id, field: diffField, ...diff } : null;
      }
      if (validTextDiff && diffField === null) return null;
    }
    if (before.content === after.content && before.raw === after.raw) {
      return {
        kind: "block_meta",
        id: before.id,
        beforeMeta: stripBlockText(before, true),
        afterMeta: stripBlockText(after, true),
      };
    }
    return { kind: "block", id: before.id, before, after };
  }

  withBlockUndo(blockId, fn, { beforeSel = null } = {}) {
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return fn();
    const before = cloneBlock(this.blocks[idx]);
    const wasCollapsed = Boolean(this.collapsedIds?.has(blockId));
    const sel0 = beforeSel || this.captureSelState(blockId);
    const res = fn();
    const ops = [];
    const afterIdx = this.indexOfBlockId(blockId);
    if (afterIdx !== -1) {
      const op = this._diffSingleBlockOp(before, cloneBlock(this.blocks[afterIdx]));
      if (op) ops.push(op);
    }
    const nowCollapsed = Boolean(this.collapsedIds?.has(blockId));
    if (wasCollapsed !== nowCollapsed) {
      ops.push({
        kind: "collapse",
        added: nowCollapsed ? [blockId] : [],
        removed: nowCollapsed ? [] : [blockId],
      });
    }
    if (ops.length) this.recordUndoTransaction(ops, sel0, this.captureSelState(blockId));
    return res;
  }

  _buildSpliceUndoOps(start, removed, inserted) {
    const delCount = removed.length;
    const insCount = inserted.length;
    const ops = [];
    if (
      delCount === 1 &&
      insCount === 2 &&
      removed[0]?.id === inserted[0]?.id &&
      typeof removed[0]?.content === "string" &&
      typeof inserted[0]?.content === "string" &&
      typeof inserted[1]?.content === "string" &&
      sameBlockMeta(removed[0], inserted[0]) &&
      inserted[0].content.length + inserted[1].content.length <= removed[0].content.length &&
      removed[0].content.startsWith(inserted[0].content) &&
      removed[0].content.endsWith(inserted[1].content)
    ) {
      const gap = removed[0].content.slice(
        inserted[0].content.length,
        removed[0].content.length - inserted[1].content.length
      );
      ops.push({
        kind: "split",
        index: start,
        offset: inserted[0].content.length,
        leftId: inserted[0].id,
        removed: gap,
        rightMeta: stripBlockText(inserted[1], false),
      });
    } else if (
      delCount === 2 &&
      insCount === 1 &&
      removed[0]?.id === inserted[0]?.id &&
      typeof removed[0]?.content === "string" &&
      typeof removed[1]?.content === "string" &&
      typeof inserted[0]?.content === "string" &&
      sameBlockMeta(removed[0], inserted[0]) &&
      inserted[0].content === removed[0].content + removed[1].content
    ) {
      ops.push({
        kind: "merge",
        leftIndex: start,
        rightIndex: start + 1,
        offset: removed[0].content.length,
        leftId: removed[0].id,
        rightMeta: stripBlockText(removed[1], false),
      });
    } else if (delCount === 1 && insCount === 1 && removed[0]?.id === inserted[0]?.id) {
      const singleOp = this._diffSingleBlockOp(removed[0], inserted[0]);
      if (singleOp) ops.push(singleOp);
    } else {
      ops.push({ kind: "splice", index: start, removed, inserted });
    }
    return ops;
  }

  withSpliceUndo(index, deleteCount, fn, { beforeSel = null, trackCollapseIds = null } = {}) {
    const start = Math.max(0, Math.min(index, this.blocks.length));
    const delCount = Math.max(0, Math.min(deleteCount, this.blocks.length - start));
    const len0 = this.blocks.length;
    const removed = cloneBlocks(this.blocks.slice(start, start + delCount));
    const preferredBeforeId = this.blocks[start]?.id || null;
    const sel0 = beforeSel || this.captureSelState(preferredBeforeId);
    const prevCollapsed = trackCollapseIds
      ? trackCollapseIds.filter((id) => this.collapsedIds.has(id))
      : [];
    const res = fn();
    const insCount = Math.max(0, this.blocks.length - (len0 - delCount));
    const inserted = cloneBlocks(this.blocks.slice(start, start + insCount));
    this.rebuildIndexMap();
    const ops = this._buildSpliceUndoOps(start, removed, inserted);
    if (trackCollapseIds) {
      const added = [];
      const remCol = [];
      const prevSet = new Set(prevCollapsed);
      for (const id of trackCollapseIds) {
        const has = this.collapsedIds.has(id);
        if (has && !prevSet.has(id)) added.push(id);
        else if (!has && prevSet.has(id)) remCol.push(id);
      }
      if (added.length || remCol.length) ops.push({ kind: "collapse", added, removed: remCol });
    }
    const preferredAfterId =
      this.blocks[Math.min(start, Math.max(0, this.blocks.length - 1))]?.id || null;
    this.recordUndoTransaction(ops, sel0, this.captureSelState(preferredAfterId));
    return res;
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

  _collectImageSrcsFromList(list) {
    const out = new Set();
    for (const b of list || []) {
      if (b?.type === "image" && isLocalAssetImageSrc(b.src)) out.add(b.src);
    }
    return out;
  }

  withMultiBlockUndo(blockIds, fn, { trackCollapse = false, beforeSel = null } = {}) {
    const preferredId = blockIds?.[0] || null;
    const sel0 = beforeSel || this.captureSelState(preferredId);
    const seen = new Set();
    const beforePairs = [];
    const prevCollapsed = trackCollapse ? new Set() : null;
    for (const id of blockIds || []) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const idx = this.indexOfBlockId(id);
      if (idx !== -1) beforePairs.push([id, cloneBlock(this.blocks[idx])]);
      if (trackCollapse && this.collapsedIds.has(id)) prevCollapsed.add(id);
    }
    const res = fn();
    const extraOps = [];
    if (trackCollapse) {
      const added = [];
      const removed = [];
      for (const id of seen) {
        const has = this.collapsedIds.has(id);
        if (has && !prevCollapsed.has(id)) added.push(id);
        else if (!has && prevCollapsed.has(id)) removed.push(id);
      }
      if (added.length || removed.length) extraOps.push({ kind: "collapse", added, removed });
    }
    this._recordBlockPatchList(beforePairs, extraOps, sel0, preferredId);
    return res;
  }

  recordMovedReorderUndo(remOps, insertAt, movedBlocks, beforeSel = null) {
    this.rebuildIndexMap();
    const ops = [
      ...remOps,
      { kind: "splice", index: insertAt, removed: [], inserted: cloneBlocks(movedBlocks) },
    ];
    const preferredId = movedBlocks?.[0]?.id || null;
    this.recordUndoTransaction(
      ops,
      beforeSel || this.captureSelState(preferredId),
      this.captureSelState(preferredId)
    );
  }

  _recordBlockPatchList(beforePairs, extraOps = [], beforeSel = null, preferredId = null) {
    const ops = [];
    for (const [id, before] of beforePairs) {
      const idx = this.indexOfBlockId(id);
      if (idx === -1) continue;
      const op = this._diffSingleBlockOp(before, cloneBlock(this.blocks[idx]));
      if (op) ops.push(op);
    }
    if (extraOps.length) ops.push(...extraOps);
    if (ops.length) {
      const targetId = preferredId || beforePairs[0]?.[0] || null;
      this.recordUndoTransaction(
        ops,
        beforeSel || this.captureSelState(targetId),
        this.captureSelState(targetId)
      );
    }
    return ops.length > 0;
  }

  _buildDeleteIndicesOps(sortedAscIndices) {
    const ops = [];
    for (let k = sortedAscIndices.length - 1; k >= 0; k--) {
      const end = sortedAscIndices[k];
      let start = end;
      while (k > 0 && sortedAscIndices[k - 1] === start - 1) {
        k -= 1;
        start = sortedAscIndices[k];
      }
      const count = end - start + 1;
      ops.push({
        kind: "splice",
        index: start,
        removed: cloneBlocks(this.blocks.slice(start, start + count)),
        inserted: [],
      });
    }
    return ops;
  }

  _applyTransaction(tx, isUndo) {
    this.resetTypingUndoGroup();
    const ops = tx.ops;
    let singleText = ops.length === 1 && (ops[0].kind === "text" || ops[0].kind === "table_cell");
    if (singleText && ops[0].kind === "text" && ops[0].field === "content") {
      const idxCheck = this.indexOfBlockId(ops[0].id);
      const blkCheck = idxCheck !== -1 ? this.blocks[idxCheck] : null;
      if (blkCheck?.type === "quote") {
        const oldVal = blkCheck.content ?? "";
        const nextVal = this.applyTextDiff(oldVal, ops[0], isUndo);
        if (Boolean(parseCalloutContent(oldVal)) !== Boolean(parseCalloutContent(nextVal))) {
          // Callout <-> plain quote membership flipped; run full render to mount/unmount header.
          singleText = false;
        }
      }
    }
    if (singleText) {
      const op = ops[0];
      const idx = this.indexOfBlockId(op.id);
      if (idx !== -1) {
        const block = this.blocks[idx];
        const row = this._getMountedRow(op.id);
        if (op.kind === "table_cell") {
          if (block.type === "table" && Array.isArray(block.rows?.[op.row]) && op.col < block.rows[op.row].length) {
            const nextVal = this.applyTextDiff(block.rows[op.row][op.col] ?? "", op, isUndo);
            block.rows[op.row][op.col] = nextVal;
            const cellEl = row?.querySelector?.(`.table-cell-editable[data-row="${op.row}"][data-col="${op.col}"]`);
            if (cellEl) {
              cellEl.innerHTML = inlineMarkdownToHtml(nextVal, this.getPageLookup());
              hydrateMathElements(cellEl);
            }
          }
        } else {
          if (row && op.field === "content") {
            const ed = row.querySelector?.(".block-editable");
            if (ed) {
              const gc = ed._swGiantChunks;
              const removed = isUndo ? (op.inserted ?? "") : (op.removed ?? "");
              const inserted = isUndo ? (op.removed ?? "") : (op.inserted ?? "");
              if (
                gc &&
                ed.classList?.contains("is-giant-block") &&
                gc.bit &&
                ed.childNodes?.length === gc.chunks.length &&
                gc.totalLen - removed.length + inserted.length > GIANT_BLOCK_CHAR_THRESHOLD &&
                inserted.length <= GIANT_CHUNK_CHARS &&
                !/[\r\n*_`~=$[\]<>&\\]/.test(inserted)
              ) {
                const { index: cIdx, chunkStart } = gcBitFindIndex(gc.bit, gc.chunks.length, op.start);
                const chunkEl = gc.chunks[cIdx];
                const oldChunk = gc.texts[cIdx];
                const localStart = op.start - chunkStart;
                const localEnd = localStart + removed.length;
                if (
                  chunkEl &&
                  chunkEl.parentNode === ed &&
                  chunkEl.classList?.contains("sw-giant-chunk") &&
                  chunkEl.children?.length === 0 &&
                  chunkEl.childNodes?.length === 1 &&
                  chunkEl.firstChild?.nodeType === 3 &&
                  localStart >= 0 &&
                  localEnd <= oldChunk.length &&
                  oldChunk.slice(localStart, localEnd) === removed &&
                  chunkEl.firstChild.nodeValue === oldChunk
                ) {
                  const newChunk =
                    oldChunk.slice(0, localStart) + inserted + oldChunk.slice(localEnd);
                  if (newChunk.length > 0 && newChunk.length <= GIANT_CHUNK_CHARS * 2) {
                    const delta = newChunk.length - oldChunk.length;
                    chunkEl.firstChild.nodeValue = newChunk;
                    gcBitAdd(gc.bit, cIdx, delta);
                    gc.texts[cIdx] = newChunk;
                    chunkEl._swCleanLen = newChunk.length;
                    gc.totalLen += delta;
                    this._markGiantChunkDirty(ed, block, op.id);
                    const targetSel = isUndo ? tx.beforeSel : tx.afterSel;
                    if (targetSel?.blockId === op.id && typeof targetSel.offset === "number") {
                      this._lastFocusedBlockId = op.id;
                      if (
                        typeof targetSel.anchorOffset === "number" &&
                        typeof targetSel.focusOffset === "number" &&
                        targetSel.anchorOffset !== targetSel.focusOffset
                      ) {
                        setSelectionByCharOffsets(ed, targetSel.anchorOffset, targetSel.focusOffset, true);
                      } else {
                        setCaretAtCharOffset(ed, targetSel.offset, true);
                      }
                      this._revealRestoredSelectionEndpoint(ed, op.id);
                    }
                    this.onDirty("auto", {
                      blockId: op.id,
                      structural: false,
                      headingChanged: block.type === "heading",
                    });
                    this.scheduleFormatBarSync();
                    return;
                  }
                }
              }
              if (gc?.dirty) this._flushGiantChunkContent(ed, block);
              const flushedNextVal = this.applyTextDiff(block[op.field] ?? "", op, isUndo);
              block[op.field] = flushedNextVal;
              this._renderEditableHtml(ed, flushedNextVal, undefined, block);
              hydrateMathElements(ed);
              const targetSel = isUndo ? tx.beforeSel : tx.afterSel;
              if (targetSel?.blockId === op.id && typeof targetSel.offset === "number") {
                this._lastFocusedBlockId = op.id;
                if (
                  typeof targetSel.anchorOffset === "number" &&
                  typeof targetSel.focusOffset === "number" &&
                  targetSel.anchorOffset !== targetSel.focusOffset
                ) {
                  setSelectionByCharOffsets(ed, targetSel.anchorOffset, targetSel.focusOffset, true);
                } else {
                  setCaretAtCharOffset(ed, targetSel.offset, true);
                }
                this._revealRestoredSelectionEndpoint(ed, op.id);
              }
            } else {
              if (this._dirtyGiantIds?.has(op.id)) this._flushAllDirtyGiantChunks();
              const nextVal = this.applyTextDiff(block[op.field] ?? "", op, isUndo);
              block[op.field] = nextVal;
              const ta = row.querySelector?.(".code-textarea, .math-textarea");
              if (ta && ta.value !== nextVal) ta.value = nextVal;
            }
          } else {
            if (op.field === "content" && this._dirtyGiantIds?.has(op.id)) {
              this._flushAllDirtyGiantChunks();
            }
            const nextVal = this.applyTextDiff(block[op.field] ?? "", op, isUndo);
            block[op.field] = nextVal;
            if (row) {
              if (op.field === "alt") {
                const cap = row.querySelector?.(".image-caption-input");
                const img = row.querySelector?.(".block-image");
                if (cap) cap.value = nextVal;
                if (img) img.alt = nextVal;
              } else {
                const ta = row.querySelector?.(".raw-markdown-textarea, .fm-raw-textarea");
                if (ta && ta.value !== nextVal) ta.value = nextVal;
              }
            } else if (op.field === "content") {
              const targetSel = isUndo ? tx.beforeSel : tx.afterSel;
              if (targetSel?.blockId === op.id) {
                const mode = typeof targetSel.offset === "number" ? "offset" : "end";
                const off = typeof targetSel.offset === "number" ? targetSel.offset : null;
                this.focusBlock(op.id, mode, off);
                const mountedRow = this._getMountedRow?.(op.id);
                const selEd = mountedRow?.querySelector?.(".block-editable");
                if (selEd) {
                  if (
                    typeof targetSel.anchorOffset === "number" &&
                    typeof targetSel.focusOffset === "number" &&
                    targetSel.anchorOffset !== targetSel.focusOffset
                  ) {
                    setSelectionByCharOffsets(selEd, targetSel.anchorOffset, targetSel.focusOffset, true);
                  }
                  this._revealRestoredSelectionEndpoint(selEd, op.id);
                }
              }
            }
          }
        }
        this.onDirty("auto", {
          blockId: op.id,
          structural: false,
          headingChanged: block.type === "heading",
        });
        this.scheduleFormatBarSync();
        return;
      }
    }

    if (this._dirtyGiantIds?.size > 0) this._flushAllDirtyGiantChunks();
    const beforeImgs = [];
    const afterImgs = [];
    let collapseTouched = false;
    let focusId = null;

    const stepStart = isUndo ? ops.length - 1 : 0;
    const stepEnd = isUndo ? -1 : ops.length;
    const stepDir = isUndo ? -1 : 1;

    for (let i = stepStart; i !== stepEnd; i += stepDir) {
      const op = ops[i];
      if (op.kind === "text") {
        const idx = this.indexOfBlockId(op.id);
        if (idx !== -1) {
          this.blocks[idx][op.field] = this.applyTextDiff(this.blocks[idx][op.field] ?? "", op, isUndo);
          focusId = op.id;
        }
      } else if (op.kind === "block") {
        const src = isUndo ? op.before : op.after;
        const dst = isUndo ? op.after : op.before;
        if (dst?.type === "image") beforeImgs.push(dst);
        if (src?.type === "image") afterImgs.push(src);
        const idx = this.indexOfBlockId(op.id);
        if (idx !== -1 && src) {
          this.blocks[idx] = cloneBlock(src);
          focusId = src.id;
        }
      } else if (op.kind === "block_meta") {
        const idx = this.indexOfBlockId(op.id);
        const srcMeta = isUndo ? op.beforeMeta : op.afterMeta;
        if (idx !== -1 && srcMeta) {
          const cur = this.blocks[idx];
          const next = cloneBlock(srcMeta);
          if (Object.prototype.hasOwnProperty.call(cur, "content")) next.content = cur.content;
          if (Object.prototype.hasOwnProperty.call(cur, "raw")) next.raw = cur.raw;
          this.blocks[idx] = next;
          focusId = next.id;
        }
      } else if (op.kind === "split") {
        if (isUndo) {
          const left = this.blocks[op.index];
          const right = this.blocks[op.index + 1];
          if (left) {
            left.content = String(left.content ?? "") + String(op.removed ?? "") + String(right?.content ?? "");
            if (right) this.blocks.splice(op.index + 1, 1);
            this.rebuildIndexMap();
            focusId = left.id;
          }
        } else {
          const left = this.blocks[op.index];
          if (left) {
            const cur = String(left.content ?? "");
            const remLen = op.removed ? op.removed.length : 0;
            const splitPos = Math.max(0, Math.min(cur.length, op.offset));
            const rightContent = cur.slice(Math.min(cur.length, splitPos + remLen));
            left.content = cur.slice(0, splitPos);
            const right = { ...cloneBlock(op.rightMeta), content: rightContent };
            this.blocks.splice(op.index + 1, 0, right);
            this.rebuildIndexMap();
            focusId = right.id;
          }
        }
      } else if (op.kind === "merge") {
        if (isUndo) {
          const left = this.blocks[op.leftIndex];
          if (left) {
            const cur = String(left.content ?? "");
            const splitPos = Math.max(0, Math.min(cur.length, op.offset));
            const rightContent = cur.slice(splitPos);
            left.content = cur.slice(0, splitPos);
            const right = { ...cloneBlock(op.rightMeta), content: rightContent };
            this.blocks.splice(op.rightIndex, 0, right);
            this.rebuildIndexMap();
            focusId = right.id;
          }
        } else {
          const left = this.blocks[op.leftIndex];
          const right = this.blocks[op.rightIndex];
          if (left && right) {
            left.content = String(left.content ?? "") + String(right.content ?? "");
            this.blocks.splice(op.rightIndex, 1);
            this.rebuildIndexMap();
            focusId = left.id;
          }
        }
      } else if (op.kind === "move") {
        const from = isUndo ? op.toIndex : op.fromIndex;
        const to = isUndo ? op.fromIndex : op.toIndex;
        if (from >= 0 && from < this.blocks.length && to >= 0 && to < this.blocks.length) {
          const [item] = this.blocks.splice(from, 1);
          this.blocks.splice(to, 0, item);
          this.rebuildIndexMap();
          focusId = item?.id || null;
        }
      } else if (op.kind === "splice") {
        const toRemove = isUndo ? op.inserted : op.removed;
        const toInsert = isUndo ? op.removed : op.inserted;
        for (const b of toRemove) if (b?.type === "image") beforeImgs.push(b);
        for (const b of toInsert) if (b?.type === "image") afterImgs.push(b);
        this.blocks.splice(op.index, toRemove.length, ...cloneBlocks(toInsert));
        this.rebuildIndexMap();
        focusId = toInsert[0]?.id || this.blocks[Math.max(0, op.index - 1)]?.id || null;
      } else if (op.kind === "collapse") {
        collapseTouched = true;
        const addList = isUndo ? op.removed : op.added;
        const remList = isUndo ? op.added : op.removed;
        for (const id of remList || []) this.collapsedIds.delete(id);
        for (const id of addList || []) this.collapsedIds.add(id);
      }
    }

    if (beforeImgs.length || afterImgs.length) {
      const bSet = this._collectImageSrcsFromList(beforeImgs);
      const aSet = this._collectImageSrcsFromList(afterImgs);
      if (bSet.size || aSet.size) {
        const live = collectLocalImageSrcs(this.blocks);
        const rem = [];
        for (const s of bSet) if (!live.has(s)) rem.push(s);
        const res = [];
        for (const s of aSet) if (!bSet.has(s)) res.push(s);
        if (rem.length) this.onImagesRemoved?.(rem);
        if (res.length) this.onImagesRestored?.(res);
      }
    }

    const scrollEl = this._getVirtScrollEl();
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : null;
    const targetSel = isUndo ? tx.beforeSel : tx.afterSel;
    if (targetSel?.selectedIds) {
      this.selectedBlockIds = new Set(targetSel.selectedIds.filter((id) => this.indexOfBlockId(id) !== -1));
    }
    const hasValidTarget = Boolean(targetSel?.blockId && this.indexOfBlockId(targetSel.blockId) !== -1);
    const resolvedFocusId =
      hasValidTarget && (targetSel.hadFocus !== false || targetSel.blockId === focusId)
        ? targetSel.blockId
        : focusId && this.indexOfBlockId(focusId) !== -1
          ? focusId
          : hasValidTarget
            ? targetSel.blockId
            : null;
    const resolvedIdx = resolvedFocusId ? this.indexOfBlockId(resolvedFocusId) : -1;
    const resolvedBlock = resolvedIdx !== -1 ? this.blocks[resolvedIdx] : null;
    const tableCellSel =
      targetSel?.tableCell && resolvedFocusId === targetSel.blockId ? targetSel.tableCell : null;
    const skipAutoFocus = Boolean(
      !tableCellSel &&
        targetSel?.hadFocus === false &&
        resolvedBlock &&
        (resolvedBlock.type === "table" ||
          resolvedBlock.type === "frontmatter" ||
          resolvedBlock.type === "image" ||
          resolvedBlock.type === "divider")
    );
    const caretMode = tableCellSel
      ? { row: tableCellSel.row, col: tableCellSel.col, atEnd: false }
      : typeof targetSel?.offset === "number"
        ? "offset"
        : "end";
    const renderFocusId = skipAutoFocus ? null : resolvedFocusId;
    this.render(
      renderFocusId,
      caretMode,
      !tableCellSel && typeof targetSel?.offset === "number" ? targetSel.offset : null
    );
    if (skipAutoFocus) {
      this._lastFocusedBlockId = resolvedFocusId;
      if (scrollEl && prevScrollTop !== null) {
        scrollEl.scrollTop = prevScrollTop;
      }
      const row = resolvedFocusId ? this._getMountedRow?.(resolvedFocusId) : null;
      if (
        row &&
        scrollEl &&
        typeof row.getBoundingClientRect === "function" &&
        typeof scrollEl.getBoundingClientRect === "function"
      ) {
        const sr = scrollEl.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        if (sr.height > 0 && rr.height > 0 && (rr.bottom < sr.top || rr.top > sr.bottom)) {
          row.scrollIntoView?.({ block: "nearest" });
        }
      }
    } else if (tableCellSel && typeof tableCellSel.offset === "number") {
      const selRow = this._getMountedRow?.(resolvedFocusId);
      const cellEl = selRow?.querySelector?.(
        `.table-cell-editable[data-row="${tableCellSel.row}"][data-col="${tableCellSel.col}"]`
      );
      if (cellEl) {
        setCaretAtCharOffset(cellEl, tableCellSel.offset, true);
      }
    } else if (
      typeof targetSel?.anchorOffset === "number" &&
      typeof targetSel?.focusOffset === "number" &&
      targetSel.anchorOffset !== targetSel.focusOffset
    ) {
      const selRow = this._getMountedRow?.(resolvedFocusId);
      const selEd = selRow?.querySelector?.(".block-editable");
      if (selEd) {
        setSelectionByCharOffsets(selEd, targetSel.anchorOffset, targetSel.focusOffset, true);
        this._revealRestoredSelectionEndpoint(selEd, resolvedFocusId);
      }
    } else if (resolvedFocusId && typeof targetSel?.offset === "number") {
      const selRow = this._getMountedRow?.(resolvedFocusId);
      const selEd = selRow?.querySelector?.(".block-editable");
      if (selEd) {
        this._revealRestoredSelectionEndpoint(selEd, resolvedFocusId);
      }
    }
    if (targetSel?.selectedIds) this.syncSelectedClasses();
    this.onDirty();
    if (collapseTouched) this.onCollapseChange(this.getCollapsedIndices());
    this.scheduleFormatBarSync();
  }

  _guardReadOnly(message = null) {
    if (!this.readOnly) return false;
    this.onReadOnlyBlocked?.(message);
    return true;
  }

  setReadOnly(enabled) {
    const next = Boolean(enabled);
    if (this.readOnly === next) {
      this.containerEl?.classList?.toggle?.("is-read-mode", next);
      return;
    }
    if (next) {
      this.syncAllEditableFromDom();
    }
    this.readOnly = next;
    this.containerEl?.classList?.toggle?.("is-read-mode", next);
    if (next) {
      this.closeSlashMenu?.();
      this.closeBlockMenu?.();
      this.closeTableMenu?.();
      this.closeColorPopover?.();
      this.closeFormatPopover?.();
      this.closeMathPopover?.();
      this.closeCalloutMenu?.();
      this.closeInlineAi?.(false);
      this.linkAutocomplete?.close?.();
      this.hideSelectionToolbar?.();
      this.cleanupPointerDrag?.();
      this.cleanupTableResizeDrag?.();
      this.cleanupTableColResize?.(false);
      this.cleanupTableReorderDrag?.();
      this.cleanupMarquee?.();
      this.clearBlockSelection?.();
      this._pendingInlineMarks = null;
      this.editingMathIds?.clear?.();
      this.editingMermaidIds?.clear?.();
      this.rawFrontmatterIds?.clear?.();
    }
    const scrollEl = this.containerEl?.closest?.(".editor-scroll") || null;
    const prevScrollTop = scrollEl ? scrollEl.scrollTop : null;
    this._virtRowPool?.clear?.();
    this.render(null);
    if (scrollEl && typeof prevScrollTop === "number") {
      scrollEl.scrollTop = prevScrollTop;
    }
    this.scheduleFormatBarSync?.();
  }

  undo() {
    if (this._guardReadOnly()) return false;
    if (!this.undoStack.length) return false;
    this._pendingInlineMarks = null;
    this.closeTableMenu?.();
    this.closeCalloutMenu?.();
    this._cancelPendingCaretReveal();
    this.syncAllEditableFromDom({ allowDirtyGiant: true });
    const tx = this.undoStack.pop();
    this._docRevision += 1;
    this.redoStack.push(tx);
    this._trimHistoryBudget(false);
    this._applyTransaction(tx, true);
    return true;
  }

  redo() {
    if (this._guardReadOnly()) return false;
    if (!this.redoStack.length) return false;
    this._pendingInlineMarks = null;
    this.closeTableMenu?.();
    this.closeCalloutMenu?.();
    this._cancelPendingCaretReveal();
    this.syncAllEditableFromDom({ allowDirtyGiant: true });
    const tx = this.redoStack.pop();
    this._docRevision += 1;
    this.undoStack.push(tx);
    this._trimHistoryBudget(true);
    this._applyTransaction(tx, false);
    return true;
  }

  rebuildIndexMap() {
    if (!this._indexById) this._indexById = new Map();
    this._indexById.clear();
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (b?.id) this._indexById.set(b.id, i);
    }
  }

  indexOfBlockId(blockId) {
    if (!blockId) return -1;
    const idx = this._indexById?.get(blockId);
    if (idx !== undefined && this.blocks[idx]?.id === blockId) return idx;
    this.rebuildIndexMap();
    return this._indexById.get(blockId) ?? -1;
  }

  markDomDirty(blockId) {
    if (blockId) this._dirtyDomIds.add(blockId);
  }

  _readBlockContentFromEditable(editable, block) {
    const bodyMd = domToInlineMarkdown(editable);
    if (block?.type === "quote") {
      const callout = parseCalloutContent(block.content);
      if (callout) return joinCalloutContent(callout, bodyMd);
    }
    return bodyMd;
  }

  _ensureCalloutMenuEl() {
    if (this.calloutMenuEl) return this.calloutMenuEl;
    if (typeof document === "undefined" || typeof document.createElement !== "function") {
      return null;
    }
    const el = document.createElement("div");
    el.className = "popover callout-type-menu";
    el.setAttribute("role", "menu");
    el.setAttribute("aria-label", "Callout type");
    el.hidden = true;
    document.body.appendChild(el);
    this.calloutMenuEl = el;
    return el;
  }

  closeCalloutMenu({ restoreFocus = false } = {}) {
    const prev = this._calloutMenuState;
    this._calloutMenuState = null;
    if (prev?.triggerBtn) {
      prev.triggerBtn.setAttribute("aria-expanded", "false");
    }
    if (this.calloutMenuEl) {
      this.calloutMenuEl.hidden = true;
      this.calloutMenuEl.innerHTML = "";
    }
    if (restoreFocus && prev?.triggerBtn?.isConnected) {
      prev.triggerBtn.focus?.();
    }
  }

  openCalloutMenu(blockId, triggerBtn, { focusMenu = false } = {}) {
    if (this._guardReadOnly()) return false;
    if (this._calloutMenuState?.blockId === blockId && this.calloutMenuEl && !this.calloutMenuEl.hidden) {
      this.closeCalloutMenu({ restoreFocus: focusMenu });
      return;
    }
    const idx = this.indexOfBlockId(blockId);
    const block = idx !== -1 ? this.blocks[idx] : null;
    const callout = block?.type === "quote" ? parseCalloutContent(block.content) : null;
    if (!callout) return;

    const menuEl = this._ensureCalloutMenuEl();
    if (!menuEl) return;
    this.closeBlockMenu();
    this.closeTableMenu();
    this.closeFormatPopover();
    this.closeCalloutMenu();

    this._calloutMenuState = { blockId, triggerBtn };
    triggerBtn?.setAttribute("aria-expanded", "true");

    menuEl.innerHTML = CALLOUT_TYPES.map((t, i) => {
      const isActive = t.id === callout.type;
      const tick = isActive ? `<span class="turn-into-check" aria-hidden="true">✓</span>` : "";
      return `<button type="button" class="popover-item${isActive ? " selected" : ""}" data-callout-opt="${t.id}" data-callout-idx="${i}" role="menuitem"><span class="popover-item-main"><span class="callout-menu-icon" data-callout="${t.id}" aria-hidden="true">${CALLOUT_ICONS[t.id]}</span><span class="popover-item-title">${t.label}</span></span>${tick}</button>`;
    }).join("");

    menuEl.hidden = false;
    const btnRect = triggerBtn?.getBoundingClientRect?.() || { left: 8, top: 8, bottom: 32 };
    const menuRect = menuEl.getBoundingClientRect?.() || { width: 170, height: 180 };
    const left = Math.max(8, Math.min(btnRect.left, (window.innerWidth || 1024) - menuRect.width - 8));
    let top = btnRect.bottom + 4;
    if (top + menuRect.height > (window.innerHeight || 768) - 8) {
      top = Math.max(8, btnRect.top - menuRect.height - 4);
    }
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;

    const items = Array.from(menuEl.querySelectorAll(".popover-item"));
    items.forEach((btn, pos) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const optType = btn.dataset.calloutOpt;
        this.setCalloutType(blockId, optType, { restoreBtnFocus: e.detail === 0 });
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          e.stopPropagation();
          items[(pos + 1) % items.length]?.focus?.();
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          items[(pos - 1 + items.length) % items.length]?.focus?.();
        } else if (e.key === "Home") {
          e.preventDefault();
          e.stopPropagation();
          items[0]?.focus?.();
        } else if (e.key === "End") {
          e.preventDefault();
          e.stopPropagation();
          items[items.length - 1]?.focus?.();
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          this.setCalloutType(blockId, btn.dataset.calloutOpt, { restoreBtnFocus: true });
        } else if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          this.closeCalloutMenu({ restoreFocus: true });
        }
      });
    });

    if (focusMenu && items.length > 0) {
      const activeItem = menuEl.querySelector(".popover-item.selected") || items[0];
      activeItem?.focus?.();
    }
  }

  setCalloutType(blockId, nextType, { restoreBtnFocus = false } = {}) {
    if (this._guardReadOnly()) return false;
    this.closeCalloutMenu();
    this.syncAllEditableFromDom();
    const idx = this.indexOfBlockId(blockId);
    const block = idx !== -1 ? this.blocks[idx] : null;
    const callout = block?.type === "quote" ? parseCalloutContent(block.content) : null;
    if (!callout || callout.type === String(nextType || "").toLowerCase()) {
      if (restoreBtnFocus) {
        const row = this._getMountedRow?.(blockId);
        row?.querySelector?.(".callout-type-btn")?.focus?.();
      }
      return false;
    }
    this.withBlockUndo(blockId, () => {
      block.content = replaceCalloutType(block.content, nextType);
    });
    this.render(null);
    this._lastFocusedBlockId = blockId;
    if (restoreBtnFocus) {
      const row = this._getMountedRow?.(blockId);
      row?.querySelector?.(".callout-type-btn")?.focus?.();
    }
    this.onDirty();
    this.scheduleFormatBarSync();
    return true;
  }

  _buildCalloutHeader(blockId, calloutType) {
    const meta = CALLOUT_META_BY_ID[calloutType] || CALLOUT_META_BY_ID.note;
    const header = document.createElement("div");
    header.className = "callout-header";
    header.contentEditable = "false";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "callout-type-btn";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", `Callout type: ${meta.label}`);
    btn.innerHTML = `<span class="callout-type-icon" aria-hidden="true">${CALLOUT_ICONS[meta.id]}</span><span class="callout-type-label">${meta.label}</span><span class="callout-type-chevron" aria-hidden="true">${CALLOUT_CHEVRON_SVG}</span>`;
    btn.addEventListener("mousedown", (e) => {
      e.stopPropagation();
    });
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openCalloutMenu(blockId, btn, { focusMenu: e.detail === 0 });
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        this.openCalloutMenu(blockId, btn, { focusMenu: true });
      }
    });

    header.appendChild(btn);
    return header;
  }

  _syncCalloutRowDom(row, calloutType) {
    if (!row) return;
    const meta = CALLOUT_META_BY_ID[calloutType] || CALLOUT_META_BY_ID.note;
    row.classList?.add?.("block-callout");
    if (row.dataset) row.dataset.callout = meta.id;
    const btn = row.querySelector?.(".callout-type-btn");
    if (btn) {
      btn.setAttribute("aria-label", `Callout type: ${meta.label}`);
      const iconEl = btn.querySelector?.(".callout-type-icon");
      if (iconEl) iconEl.innerHTML = CALLOUT_ICONS[meta.id];
      const labelEl = btn.querySelector?.(".callout-type-label");
      if (labelEl) labelEl.textContent = meta.label;
    }
  }

  syncMountedRowFromDom(row, { allowDirtyGiant = false } = {}) {
    const id = row?.dataset?.id;
    const idx = this.indexOfBlockId(id);
    if (idx === -1) return;
    const b = this.blocks[idx];
    const ed = row.querySelector(".block-editable");
    if (ed) {
      const gc = ed._swGiantChunks;
      if (
        gc &&
        ed.classList?.contains("is-giant-block") &&
        ed.childNodes?.length === gc.chunks.length &&
        !this._dirtyDomIds.has(id)
      ) {
        if (gc.dirty) {
          if (allowDirtyGiant) return;
          this._flushGiantChunkContent(ed, b);
          return;
        }
        if (gc.content === b.content) return;
      }
      b.content = this._readBlockContentFromEditable(ed, b);
      return;
    }
    if (b.type === "raw_markdown") {
      const ta = row.querySelector(".raw-markdown-textarea");
      if (ta) b.raw = ta.value;
      return;
    }
    if (b.type === "frontmatter") {
      const ta = row.querySelector(".fm-raw-textarea");
      if (ta) b.raw = ta.value;
      return;
    }
    if (b.type === "math") {
      const ta = row.querySelector(".math-textarea");
      if (ta) b.content = ta.value;
      return;
    }
    if (b.type === "table") {
      row.querySelectorAll(".table-cell-editable").forEach((cell) => {
        const r = Number(cell.dataset.row);
        const c = Number(cell.dataset.col);
        if (Array.isArray(b.rows?.[r]) && c >= 0 && c < b.rows[r].length) {
          b.rows[r][c] = domToInlineMarkdown(cell);
        }
      });
    }
  }

  syncEditableElToBlock(editableEl, idx) {
    const b = this.blocks[idx];
    if (!b || !editableEl) return;
    if (editableEl.classList.contains("table-cell-editable")) {
      const r = Number(editableEl.dataset.row);
      const c = Number(editableEl.dataset.col);
      if (b.type === "table" && Array.isArray(b.rows?.[r]) && c >= 0) {
        const nextVal = domToInlineMarkdown(editableEl);
        if (c < b.rows[r].length) {
          b.rows[r][c] = nextVal;
        } else if (nextVal !== "") {
          while (b.rows[r].length < c) b.rows[r].push("");
          b.rows[r].push(nextVal);
        }
      }
      return;
    }
    b.content = this._readBlockContentFromEditable(editableEl, b);
  }

  syncAllEditableFromDom(opts = null) {
    if (this.containerEl.dataset.docGen !== String(this.docGen)) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && this.containerEl.contains?.(active)) {
      const activeRow = active.closest?.(".block-row");
      if (activeRow) this.syncMountedRowFromDom(activeRow, opts || undefined);
    }
    if (this._dirtyDomIds.size > 0) {
      for (const id of this._dirtyDomIds) {
        const row = this._getMountedRow(id);
        if (row) this.syncMountedRowFromDom(row, opts || undefined);
      }
      this._dirtyDomIds.clear();
    }
    if (!opts?.allowDirtyGiant && this._dirtyGiantIds?.size > 0) {
      this._flushAllDirtyGiantChunks();
    }
  }

  findBlockIndexByEl(el) {
    const row = el?.closest(".block-row");
    if (!row) return -1;
    return this.indexOfBlockId(row.dataset.id);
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

  _computeFullVisibilityCache() {
    const { visible, hiddenCounts, depths } = this.computeVisibility();
    const numberedSeq = new Int32Array(this.blocks.length);
    const numberedStack = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const block = this.blocks[i];
      const blkIndent = Math.max(0, Number(block.indent) || 0);
      let seq = 0;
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
          seq = explicitStart ?? top.count + 1;
          top.count = seq;
        } else {
          seq = explicitStart ?? 1;
          numberedStack.push({ indent: blkIndent, count: seq });
        }
      } else if (
        (block.type === "bullet_list" || block.type === "todo" || blkIndent > 0) &&
        block.type !== "heading" &&
        block.type !== "frontmatter" &&
        block.type !== "raw_markdown" &&
        block.type !== "divider" &&
        block.type !== "table"
      ) {
        if (blkIndent === 0) numberedStack.length = 0;
        else {
          while (numberedStack.length && numberedStack[numberedStack.length - 1].indent >= blkIndent) {
            numberedStack.pop();
          }
        }
      } else {
        numberedStack.length = 0;
      }
      numberedSeq[i] = seq;
    }
    return { visible, hiddenCounts, depths, numberedSeq };
  }

  _applyVirtWindow(forceFull = false, extraPinned = []) {
    if (!this._virt || !this._visCache) return;
    if (!this._virtRowPool) this._virtRowPool = new Map();
    if (forceFull) {
      this._virtRowPool.clear();
      this._lastVirtWin = null;
      this._lastVirtPinnedSig = null;
      this._virtContainerOffsetPx = null;
    }
    const genSnapshot = this.docGen;
    const scrollEl = this._getVirtScrollEl();
    const scrollTop = scrollEl?.scrollTop || 0;
    const containerOffset = this._getContainerOffsetInScroll(scrollEl, { fresh: forceFull });
    const virtScrollTop = Math.max(0, scrollTop - containerOffset);
    const vh = scrollEl?.clientHeight || 720;
    const pinned = [];
    if (this._lastFocusedBlockId) {
      const pi = this.indexOfBlockId(this._lastFocusedBlockId);
      if (pi !== -1) pinned.push(pi);
    }
    if (this._composingBlockId) {
      const ci = this.indexOfBlockId(this._composingBlockId);
      if (ci !== -1) pinned.push(ci);
    }
    if (extraPinned?.length) {
      for (const ep of extraPinned) {
        if (typeof ep === "number" && ep >= 0 && ep < this.blocks.length) pinned.push(ep);
      }
    }
    const pinnedSig = pinned.join(",");

    if (
      !forceFull &&
      (!extraPinned || extraPinned.length === 0) &&
      this._lastVirtWin &&
      this._lastVirtPinnedSig === pinnedSig &&
      this._lastVirtWin.mountedIndices?.length > 0 &&
      this._lastVirtWin.startIdx >= 0 &&
      this._lastVirtWin.endIdx >= this._lastVirtWin.startIdx
    ) {
      const bandTopPx = this._virt.prefixSum(this._lastVirtWin.startIdx);
      const bandBottomPx = this._virt.prefixSum(this._lastVirtWin.endIdx + 1);
      const totalPx = this._virt.totalHeight();
      const needTop = bandTopPx > 0.5 && (virtScrollTop - bandTopPx) < HYSTERESIS_MARGIN_PX;
      const needBottom = bandBottomPx < totalPx - 0.5 && (bandBottomPx - (virtScrollTop + vh)) < HYSTERESIS_MARGIN_PX;
      if (!needTop && !needBottom) {
        return;
      }
    }

    const win = this._virt.computeWindow(virtScrollTop, vh, OVERSCAN_PX, pinned);
    if (!forceFull && this._lastVirtWin && this._lastVirtPinnedSig === pinnedSig) {
      const prevM = this._lastVirtWin.mountedIndices;
      const nextM = win.mountedIndices;
      if (prevM && prevM.length === nextM.length) {
        let same = true;
        for (let k = 0; k < nextM.length; k++) {
          if (prevM[k] !== nextM[k]) {
            same = false;
            break;
          }
        }
        if (same) {
          this._lastVirtWin = win;
          return;
        }
      }
    }

    this._lastVirtWin = win;
    this._lastVirtPinnedSig = pinnedSig;
    this._virtFirstWindowIdx = win.startIdx;

    const lookup = this.getPageLookup();
    const { hiddenCounts, depths, numberedSeq } = this._visCache;

    const wantedIds = new Set();
    const reusableFromPool = new Map();
    for (const idx of win.mountedIndices) {
      const id = this.blocks[idx]?.id;
      if (!id) continue;
      wantedIds.add(id);
      if (!forceFull && !this._mountedRows.has(id) && this._virtRowPool.has(id)) {
        reusableFromPool.set(id, this._virtRowPool.get(id));
        this._virtRowPool.delete(id);
      }
    }

    for (const [id, row] of Array.from(this._mountedRows.entries())) {
      if (forceFull || !wantedIds.has(id)) {
        if (!forceFull) {
          const oldIdx = this.indexOfBlockId(id);
          const oldBlock = oldIdx !== -1 ? this.blocks[oldIdx] : null;
          if (oldBlock) {
            this._retireVirtRow(id, row, {
              idx: oldIdx,
              docRevision: this._docRevision,
              blockRef: oldBlock,
              content: oldBlock.content,
              type: oldBlock.type,
              checked: oldBlock.checked,
              color: oldBlock.color,
              bg: oldBlock.bg,
              hiddenCount: hiddenCounts[oldIdx],
              depth: depths[oldIdx],
              numberedSeq: numberedSeq[oldIdx],
              pageLookupRef: lookup,
              editingMath: Boolean(this.editingMathIds?.has(id)),
              editingMermaid: Boolean(this.editingMermaidIds?.has(id)),
              fmCollapsed: Boolean(this.collapsedFrontmatterIds?.has(id)),
              fmRaw: Boolean(this.rawFrontmatterIds?.has(id)),
              readOnly: Boolean(this.readOnly),
            });
          } else {
            this._retireVirtRow(id, row, null);
          }
        } else {
          this._retireVirtRow(id, row, null);
        }
      }
    }
    for (const sp of this._virtGapSpacers) sp.remove?.();
    this._virtGapSpacers = [];

    const spacerZoom = this._getNoteZoom();
    const topH = `${win.topSpacerPx / spacerZoom}px`;
    const botH = `${win.bottomSpacerPx / spacerZoom}px`;
    if (!this._virtTopSpacer) this._virtTopSpacer = this._makeSpacer(win.topSpacerPx, "editor-virt-spacer-top");
    else if (this._virtTopSpacer.style.height !== topH) this._virtTopSpacer.style.height = topH;
    if (!this._virtBottomSpacer) this._virtBottomSpacer = this._makeSpacer(win.bottomSpacerPx, "editor-virt-spacer-bottom");
    else if (this._virtBottomSpacer.style.height !== botH) this._virtBottomSpacer.style.height = botH;

    const gapMap = new Map();
    for (const g of win.gaps) gapMap.set(g.beforeMountedPos, g.heightPx);

    const desiredChildren = [this._virtTopSpacer];
    const newlyMounted = [];
    const needsMeasure = [];
    this.isRendering = true;
    try {
      for (let k = 0; k < win.mountedIndices.length; k++) {
        const gapH = gapMap.get(k);
        if (gapH) {
          const sp = this._makeSpacer(gapH, "editor-virt-spacer-gap");
          this._virtGapSpacers.push(sp);
          desiredChildren.push(sp);
        }
        const i = win.mountedIndices[k];
        const block = this.blocks[i];
        let row = this._mountedRows.get(block.id);
        if (!row) {
          const pooled = !forceFull
            ? (reusableFromPool.get(block.id) || this._virtRowPool.get(block.id))
            : null;
          if (
            pooled &&
            pooled.idx === i &&
            pooled.docRevision === this._docRevision &&
            pooled.blockRef === block &&
            pooled.content === block.content &&
            pooled.type === block.type &&
            pooled.checked === block.checked &&
            pooled.color === block.color &&
            pooled.bg === block.bg &&
            pooled.hiddenCount === hiddenCounts[i] &&
            pooled.depth === depths[i] &&
            pooled.numberedSeq === numberedSeq[i] &&
            pooled.pageLookupRef === lookup &&
            pooled.editingMath === Boolean(this.editingMathIds?.has(block.id)) &&
            pooled.editingMermaid === Boolean(this.editingMermaidIds?.has(block.id)) &&
            pooled.fmCollapsed === Boolean(this.collapsedFrontmatterIds?.has(block.id)) &&
            pooled.fmRaw === Boolean(this.rawFrontmatterIds?.has(block.id)) &&
            pooled.readOnly === Boolean(this.readOnly) &&
            !this._dirtyDomIds?.has(block.id)
          ) {
            reusableFromPool.delete(block.id);
            this._virtRowPool.delete(block.id);
            row = pooled.row;
            row.dataset.idx = String(i);
            this._mountedRows.set(block.id, row);
            this._virtResizeObserver?.observe?.(row);
            if (!this._measuredHeights?.has(block.id)) {
              needsMeasure.push(row);
            }
          } else {
            reusableFromPool.delete(block.id);
            this._virtRowPool.delete(block.id);
            row = this.createBlockRow(block, i, hiddenCounts[i], depths[i], lookup, numberedSeq[i]);
            this._mountedRows.set(block.id, row);
            this._virtResizeObserver?.observe?.(row);
            newlyMounted.push(row);
            needsMeasure.push(row);
          }
        } else {
          row.dataset.idx = String(i);
        }
        desiredChildren.push(row);
      }
      desiredChildren.push(this._virtBottomSpacer);

      if (forceFull) {
        this.containerEl.innerHTML = "";
        this.containerEl.dataset.docGen = String(genSnapshot);
        const frag = document.createDocumentFragment();
        for (const ch of desiredChildren) frag.appendChild(ch);
        this.containerEl.appendChild(frag);
      } else {
        const cur = this.containerEl.children || [];
        let needsOrderSync = cur.length !== desiredChildren.length;
        if (!needsOrderSync) {
          for (let j = 0; j < desiredChildren.length; j++) {
            if (cur[j] !== desiredChildren[j]) {
              needsOrderSync = true;
              break;
            }
          }
        }
        if (needsOrderSync) {
          for (let j = 0; j < desiredChildren.length; j++) {
            const wantEl = desiredChildren[j];
            const atPos = this.containerEl.children?.[j] || null;
            if (atPos !== wantEl) {
              this.containerEl.insertBefore(wantEl, atPos);
            }
          }
        }
      }

      if (newlyMounted.length) {
        for (const row of newlyMounted) {
          if (row.querySelector?.("[data-latex]:not([data-math-rendered='1'])")) {
            hydrateMathElements(row, { scrollRoot: scrollEl, owner: this.containerEl });
          }
          if (row.querySelector?.("[data-mermaid]")) {
            hydrateMermaidElements(row);
          }
        }
      }
      if (needsMeasure.length && (forceFull || extraPinned?.length || !this._virtResizeObserver)) {
        this._measureMountedRowsBatch(needsMeasure);
      }
      if (forceFull || extraPinned?.length || !this._virtResizeObserver) {
        this._updateVirtAnchor(scrollEl);
      }
    } finally {
      this.isRendering = false;
    }

    if (this.selectedBlockIds.size > 0 || this.menuTargetBlockId) {
      this.syncSelectedClasses();
    }
  }

  render(focusBlockId = null, caretMode = "end", charOffset = null) {
    this._pendingInlineMarks = null;
    this.cancelPendingRender();
    this._cancelPendingCaretReveal();
    this.rebuildIndexMap();
    this.closeTableMenu();
    this.closeCalloutMenu();
    const lookup = this.getPageLookup();
    const visCache = this._computeFullVisibilityCache();
    this._visCache = visCache;
    const { visible, hiddenCounts, depths, numberedSeq } = visCache;
    const genSnapshot = this.docGen;

    if (this.blocks.length <= VIRTUALIZE_THRESHOLD) {
      if (this._virt) this.disposeVirtualizer();
      else {
        this._mountedRows.clear();
        this._virtRowPool?.clear?.();
        this._virtContainerOffsetPx = null;
        this._lastVirtWin = null;
        this._lastVirtPinnedSig = null;
        this.containerEl?.classList?.remove?.("is-virtualized");
      }

      const scrollEl = this._getVirtScrollEl();
      const prevScrollTop = scrollEl ? scrollEl.scrollTop : null;
      this.isRendering = true;
      try {
        this.containerEl.innerHTML = "";
        this.containerEl.dataset.docGen = String(genSnapshot);
        const frag = document.createDocumentFragment();
        for (let i = 0; i < this.blocks.length; i++) {
          if (!visible[i]) continue;
          const block = this.blocks[i];
          const row = this.createBlockRow(block, i, hiddenCounts[i], depths[i], lookup, numberedSeq[i]);
          this._mountedRows.set(block.id, row);
          frag.appendChild(row);
        }
        this.containerEl.appendChild(frag);
        hydrateMathElements(this.containerEl, {
          scrollRoot: scrollEl,
          owner: this.containerEl,
        });
        hydrateMermaidElements(this.containerEl);
      } finally {
        this.isRendering = false;
      }

      if (scrollEl && prevScrollTop !== null) {
        scrollEl.scrollTop = prevScrollTop;
      }
      if (this.selectedBlockIds.size > 0 || this.menuTargetBlockId) {
        this.syncSelectedClasses();
      }
      if (focusBlockId) this.focusBlock(focusBlockId, caretMode, charOffset);
      this.scheduleFormatBarSync();
      return;
    }

    const containerWidth = this._getVirtContainerWidth();
    const heightsPx = new Array(this.blocks.length);
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      heightsPx[i] = this._measuredHeights?.get(b.id) ?? estimateBlockHeight(b, containerWidth);
    }
    this.containerEl?.classList?.add?.("is-virtualized");
    this._virt = new HeightFenwick(this.blocks.length);
    this._virt.build(heightsPx, visible);
    this._ensureVirtInfra(genSnapshot);
    if (focusBlockId) {
      this._lastFocusedBlockId = focusBlockId;
      const fi = this.indexOfBlockId(focusBlockId);
      const scrollEl = this._getVirtScrollEl();
      if (fi !== -1 && scrollEl) {
        const cOff = this._getContainerOffsetInScroll(scrollEl);
        const rowTop = cOff + this._virt.prefixSum(fi);
        const rowBot = rowTop + this._virt.getHeight(fi);
        const vh = scrollEl.clientHeight || 720;
        if (rowTop < scrollEl.scrollTop || rowBot > scrollEl.scrollTop + vh) {
          scrollEl.scrollTop = Math.max(0, rowTop - Math.floor(vh * 0.25));
        }
      }
    }
    this._applyVirtWindow(true);
    const mathWarmItems = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (b.type === "math" && (b.content || "").trim()) {
        mathWarmItems.push({ latex: b.content, displayMode: true });
      }
    }
    if (mathWarmItems.length > 0) {
      const warmGen = this.docGen;
      scheduleMathCacheWarmup(mathWarmItems, {
        shouldContinue: () => this.docGen === warmGen && Boolean(this._virt),
      });
    }
    if (focusBlockId) this.focusBlock(focusBlockId, caretMode, charOffset);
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
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1 || this.blocks[idx]?.type !== "math") {
      return false;
    }
    const row = this._getMountedRow(blockId);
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
    let row = this._getMountedRow(blockId);
    if (!row && this._virt) {
      const idx = this.indexOfBlockId(blockId);
      const scrollEl = this._getVirtScrollEl();
      if (idx !== -1 && scrollEl) {
        scrollEl.scrollTop = Math.max(0, this._virt.prefixSum(idx) - Math.floor((scrollEl.clientHeight || 720) * 0.25));
      }
      this._applyVirtWindow();
      row = this._getMountedRow(blockId);
    }
    if (!row) return;
    const cellEl = row.querySelector(
      `.table-cell-editable[data-row="${rowIdx}"][data-col="${colIdx}"]`
    );
    if (cellEl) {
      setCaretAtEdge(cellEl, atEnd);
    }
  }

  focusBlock(blockId, caretMode = "end", charOffset = null) {
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;
    const block = this.blocks[idx];
    this._lastFocusedBlockId = blockId;
    let row = this._getMountedRow(blockId);
    if (!row && this._virt) {
      const scrollEl = this._getVirtScrollEl();
      if (scrollEl) {
        scrollEl.scrollTop = Math.max(0, this._virt.prefixSum(idx) - Math.floor((scrollEl.clientHeight || 720) * 0.25));
      }
      this._applyVirtWindow();
      row = this._getMountedRow(blockId);
    }
    if (!row) return;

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
          setCaretAtCharOffset(ed, charOffset, true);
          const caretRange = createRangeAtCharOffsets(ed, charOffset, charOffset);
          if (caretRange) {
            scrollRangeIntoContainer(this._getVirtScrollEl(), caretRange, "center");
          }
        } else {
          setCaretAtEdge(ed, caretMode !== "start");
        }
      }
    }
  }

  focusBottomOrCreate() {
    if (this._guardReadOnly()) return;
    if (!this.blocks.length) {
      this.blocks.push({ id: genBlockId(), type: "paragraph", content: "" });
      this.render(this.blocks[0].id, "end");
      return;
    }
    const last = this.blocks[this.blocks.length - 1];
    if (last.type !== "paragraph" || (last.content || "").trim() !== "") {
      const nb = { id: genBlockId(), type: "paragraph", content: "" };
      this.withSpliceUndo(this.blocks.length, 0, () => {
        this.blocks.push(nb);
      });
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
      const callout = parseCalloutContent(block.content);
      if (callout) {
        row.classList.add("block-callout");
        row.dataset.callout = callout.type;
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
      if (this._guardReadOnly()) return;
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
      if (this._guardReadOnly()) return;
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
          if (this._guardReadOnly()) return;
          this.deleteBlock(curIdx);
        } else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          if (this._guardReadOnly()) return;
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
          const curIdx = this.indexOfBlockId(block.id);
          if (curIdx === -1) return;
          this.withBlockUndo(block.id, () => {
            this.blocks[curIdx].checked = checkbox.checked;
          });
          row.classList.toggle("block-todo-checked", checkbox.checked);
          this.onDirty();
        });
        main.appendChild(checkbox);
      }

      const calloutInfo =
        block.type === "quote" ? parseCalloutContent(block.content) : null;
      if (calloutInfo) {
        main.appendChild(this._buildCalloutHeader(block.id, calloutInfo.type));
      }

      const editable = document.createElement("div");
      editable.className = "block-editable";
      editable.contentEditable = this.readOnly ? "false" : "true";
      editable.spellcheck = false;
      editable.setAttribute("spellcheck", "false");
      editable.dataset.placeholder =
        block.type === "heading"
          ? `Heading ${block.level}`
          : block.type === "bullet_list" || block.type === "numbered_list"
            ? "List item"
            : block.type === "todo"
              ? "To-do"
              : calloutInfo
                ? "Write a callout..."
                : block.type === "quote"
                  ? "Quote"
                  : "Type text, # for header, - for list, / for blocks, @@ to link...";
      this._renderEditableHtml(editable, block.content, pageLookup, block);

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
    if (this._guardReadOnly()) return;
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
    const anchorIdx = anchorBlockId ? this.indexOfBlockId(anchorBlockId) : this.blocks.length - 1;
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

    const replaceSelf = Boolean(
      anchor &&
        ((anchor.type === "paragraph" && anchor.content.trim() === "") ||
          (isEmptyListAnchor && prevListIndent > 0))
    );
    const spliceStart = anchorIdx !== -1 && anchor ? (replaceSelf ? anchorIdx : anchorIdx + 1) : this.blocks.length;
    const spliceDel = replaceSelf ? 1 : 0;

    let nextFocusId;
    this.withSpliceUndo(
      spliceStart,
      spliceDel,
      () => {
        let imageIdx;
        if (anchorIdx !== -1 && anchor) {
          if (anchor.type === "heading" && this.collapsedIds.has(anchor.id)) {
            this.collapsedIds.delete(anchor.id);
            this.onCollapseChange(this.getCollapsedIndices());
          }
          if (replaceSelf) {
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
      },
      { trackCollapseIds: anchor?.type === "heading" ? [anchor.id] : null }
    );

    this.render(nextFocusId, "start");
    this.onDirty();
  }

  adjustBlockIndent(idx, delta) {
    if (this._guardReadOnly()) return;
    const block = this.blocks[idx];
    if (!block || block.type === "heading") return;
    const current = Math.max(0, Number(block.indent) || 0);
    const maxAllowed = delta > 0 ? computeMaxListIndentAt(this.blocks, idx) : 12;
    const next = Math.max(0, Math.min(maxAllowed, current + delta));
    if (next === current) return;
    this.withBlockUndo(block.id, () => {
      if (next > 0) {
        block.indent = next;
      } else {
        delete block.indent;
      }
    });
    this.render(block.id, "end");
    this.onDirty();
  }

  attachEditableHandlers(editable, blockId) {
    let forceNonCoalesceNextInput = false;
    let composeBeforeContent = null;
    let composeBeforeSel = null;

    editable.addEventListener("click", (e) => {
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
    });

    let pendingGiantEdit = null;
    let pendingBeforeSel = null;
    editable.addEventListener("cut", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly();
        return;
      }
    });

    editable.addEventListener("paste", async (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly();
        return;
      }
      pendingGiantEdit = null;
      pendingBeforeSel = null;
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

      const computeMarkdownPasteInsertion = (cur, mapped, before, after) => {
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
            const plan = computeMarkdownPasteInsertion(curBlock, mapped, before, after);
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

      forceNonCoalesceNextInput = true;
      insertPastedInlineMarkdown(editable, plain, this.getPageLookup());
      editable.dispatchEvent(new Event("input", { bubbles: true }));
    });

    let localComposing = false;
    let composeSession = null;
    let composePendingMarks = null;
    let suppressNextCompositionInput = false;
    editable.addEventListener("compositionstart", () => {
      if (this.readOnly) {
        this._guardReadOnly();
        return;
      }
      if (this._caretRevealRaf !== null || this._caretRevealCleanup) this._cancelPendingCaretReveal();
      pendingGiantEdit = null;
      pendingBeforeSel = null;
      if (editable._swGiantChunks?.dirty) this._flushGiantChunkContent(editable);
      if (this._pendingInlineMarks?.editable === editable) {
        composePendingMarks = {
          marks: { ...this._pendingInlineMarks.marks },
          startOffset: getCaretOffsetInText(editable),
        };
        this._pendingInlineMarks = null;
      } else {
        composePendingMarks = null;
      }
      localComposing = true;
      this._isComposing = true;
      this._composingBlockId = blockId;
      this.resetTypingUndoGroup();
      const idx = this.indexOfBlockId(blockId);
      const blk = idx !== -1 ? this.blocks[idx] : null;
      composeSession = blk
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
    });
    editable.addEventListener("compositionend", (e) => {
      localComposing = false;
      this._isComposing = false;
      this._composingBlockId = null;
      suppressNextCompositionInput = true;
      Promise.resolve().then(() => {
        suppressNextCompositionInput = false;
      });
      const session = composeSession;
      composeSession = null;
      const pendingMarksForCompose = composePendingMarks;
      composePendingMarks = null;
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
    });

    editable.addEventListener("input", (e) => {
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
        localComposing ||
        (suppressNextCompositionInput && e?.inputType === "insertCompositionText")
      ) {
        return;
      }
      const nonCoalesce = forceNonCoalesceNextInput;
      forceNonCoalesceNextInput = false;
      const preEdit = pendingGiantEdit;
      pendingGiantEdit = null;
      const preBeforeSel = pendingBeforeSel;
      pendingBeforeSel = null;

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
    });

    editable.addEventListener("focus", () => {
      const enableSpell = !editable.classList.contains("is-giant-block");
      editable.spellcheck = enableSpell;
      editable.setAttribute("spellcheck", String(enableSpell));
    });

    editable.addEventListener("blur", (e) => {
      pendingGiantEdit = null;
      pendingBeforeSel = null;
      this.resetTypingUndoGroup();
      const isWindowBlur =
        !e?.relatedTarget &&
        (document.activeElement === editable ||
          (typeof document.hasFocus === "function" && !document.hasFocus()));
      if (!isWindowBlur && this._pendingInlineMarks?.editable === editable) {
        this._clearPendingInlineMarks({ syncBar: true });
      }
      const wasComposing = localComposing;
      const prevSession = composeSession;
      localComposing = false;
      composeSession = null;
      composePendingMarks = null;
      composeBeforeContent = null;
      composeBeforeSel = null;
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
    });

    editable.addEventListener("beforeinput", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly();
        return;
      }
      if (this._caretRevealRaf !== null || this._caretRevealCleanup) this._cancelPendingCaretReveal();
      pendingGiantEdit = null;
      pendingBeforeSel = null;
      if (e.isComposing || localComposing) return;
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
              pendingGiantEdit = {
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
      if (!pendingGiantEdit) {
        if (gc?.dirty) this._flushGiantChunkContent(editable, block);
        pendingBeforeSel = this.captureSelState();
      }
    });

    editable.addEventListener("cut", (e) => {
      pendingGiantEdit = null;
      pendingBeforeSel = null;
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
    });

    editable.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229 || localComposing) return;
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
    if (!this.readOnly) {
      this.syncAllEditableFromDom();
    }
    this.render();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  openInlineAi(opts = {}) {
    if (this._guardReadOnly("Read Mode is on. Turn it off to use inline AI editing.")) return;
    if (!this.inlineAi) return;
    this.closeSlashMenu();
    this.closeBlockMenu();
    this.linkAutocomplete.close();
    this.hideSelectionToolbar();

    let anchorIdx = -1;
    if (opts.blockId) {
      anchorIdx = this.indexOfBlockId(opts.blockId);
    } else if (Array.isArray(opts.blockIds) && opts.blockIds.length) {
      anchorIdx = this.indexOfBlockId(opts.blockIds[0]);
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
            ...opts.blockIds.map((id) => this.indexOfBlockId(id) + 1)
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
    if (this._guardReadOnly("Read Mode is on. Frobbly cannot edit this note until you turn Read Mode off.")) {
      return { ok: false, blocked: true };
    }
    const rawMd = String(markdown || "").trim();
    if (!rawMd) return { ok: false };

    const startDocGen = this.docGen;
    const startRev = this._docRevision;
    const startCtx = this.getDocContext?.() || null;
    this.syncAllEditableFromDom();
    const touchedBefore = new Map();
    const recordTargetSnap = (id) => {
      if (!id || touchedBefore.has(id)) return;
      const i = this.indexOfBlockId(id);
      if (i !== -1) touchedBefore.set(id, cloneBlock(this.blocks[i]));
    };
    recordTargetSnap(blockId);
    for (const id of blockIds || []) recordTargetSnap(id);
    const startBlockCount = this.blocks.length;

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
      if (this.blocks.length !== startBlockCount) return true;
      for (const [id, snap] of touchedBefore) {
        const i = this.indexOfBlockId(id);
        if (i === -1 || !blocksStructurallyEqual([this.blocks[i]], [snap])) return true;
      }
      return false;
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
    const sel0 = this.captureSelState();
    const touchedIds = [];
    let focusId = null;

    if (mode === "selection" && action === "replace" && blockId) {
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) {
        this.withSpliceUndo(this.blocks.length, 0, () => {
          this.blocks.push(...normalized);
        }, { beforeSel: sel0 });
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
          this.withBlockUndo(target.id, () => {
            target.content = `${beforeMd || ""}${normalized[0].content || ""}${afterMd || ""}`;
          }, { beforeSel: sel0 });
          touchedIds.push(target.id);
          focusId = target.id;
        } else {
          const replacements = [];
          if ((beforeMd || "").trim()) {
            replacements.push({ ...cloneBlock(target), id: genBlockId(), content: beforeMd });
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
          this.withSpliceUndo(idx, 1, () => {
            this.blocks.splice(idx, 1, ...replacements);
          }, { beforeSel: sel0 });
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
      const ops = this._buildDeleteIndicesOps(indices);
      if (indices.length) {
        this.blocks = this.blocks.filter((b) => !idSet.has(b.id));
      }
      const insIdx = Math.min(firstIdx, this.blocks.length);
      this.blocks.splice(insIdx, 0, ...normalized);
      ops.push({ kind: "splice", index: insIdx, removed: [], inserted: cloneBlocks(normalized) });
      this.selectedBlockIds.clear();
      this.lastSelectedBlockId = null;
      normalized.forEach((b) => touchedIds.push(b.id));
      focusId = normalized[normalized.length - 1]?.id || null;
      if (!this.blocks.length) {
        const nb = { id: genBlockId(), type: "paragraph", content: "" };
        this.blocks.push(nb);
        ops.push({ kind: "splice", index: 0, removed: [], inserted: [cloneBlock(nb)] });
      }
      this.rebuildIndexMap();
      this.recordUndoTransaction(ops, sel0, { blockId: focusId, offset: null });
    } else if (mode === "create" && action === "accept" && blockId) {
      const idx = this.indexOfBlockId(blockId);
      if (idx !== -1) {
        const prev = this.blocks[idx];
        if (prev.indent > 0 && normalized[0] && normalized[0].type !== "heading" && !normalized[0].indent) {
          normalized[0].indent = prev.indent;
        }
        if (prev.outdent > 0 && normalized[0] && normalized[0].type !== "heading" && !normalized[0].outdent) {
          normalized[0].outdent = prev.outdent;
        }
        this.withSpliceUndo(idx, 1, () => {
          this.blocks.splice(idx, 1, ...normalized);
        }, { beforeSel: sel0 });
      } else {
        this.withSpliceUndo(this.blocks.length, 0, () => {
          this.blocks.push(...normalized);
        }, { beforeSel: sel0 });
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
        anchorIdx = this.indexOfBlockId(blockId);
      }
      const insertAt = anchorIdx !== -1 ? anchorIdx + 1 : this.blocks.length;
      this.withSpliceUndo(insertAt, 0, () => {
        this.blocks.splice(insertAt, 0, ...normalized);
      }, { beforeSel: sel0 });
      this.selectedBlockIds.clear();
      this.lastSelectedBlockId = null;
      normalized.forEach((b) => touchedIds.push(b.id));
      focusId = normalized[normalized.length - 1]?.id || null;
    }

    if (!this.blocks.length) {
      const nb = { id: genBlockId(), type: "paragraph", content: "" };
      this.withSpliceUndo(0, 0, () => {
        this.blocks.push(nb);
      });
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
    if (this._guardReadOnly()) return;
    this.syncAllEditableFromDom();
    const target = this.blocks[idx];
    const nb = { id: genBlockId(), type: "paragraph", content: "" };
    if (target && target.type !== "heading" && (target.outdent || 0) > 0) {
      nb.outdent = target.outdent;
    }
    this.withSpliceUndo(idx, 0, () => {
      this.blocks.splice(idx, 0, nb);
    });
    this.render(nb.id, "start");
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
  }

  insertParagraphAfter(idx) {
    if (this._guardReadOnly()) return;
    this.syncAllEditableFromDom();
    const block = this.blocks[idx];
    const np = { id: genBlockId(), type: "paragraph", content: "" };
    this.withSpliceUndo(
      idx + 1,
      0,
      () => {
        if (block?.type === "heading" && this.collapsedIds.has(block.id)) {
          this.collapsedIds.delete(block.id);
          this.onCollapseChange(this.getCollapsedIndices());
        }
        this.blocks.splice(idx + 1, 0, np);
      },
      { trackCollapseIds: block?.type === "heading" ? [block.id] : null }
    );
    this.render(np.id, "start");
    this.onDirty();
  }

  ensureBlockId(idx) {
    const block = this.blocks[idx];
    if (!block) return null;
    if (block.block_id) return block.block_id;
    if (this._guardReadOnly()) return null;
    const bid = genAnchorBlockId(this.blocks);
    block.block_id = bid;
    this.onDirty();
    return bid;
  }

  duplicateBlock(idx) {
    if (this._guardReadOnly()) return;
    this.syncAllEditableFromDom();
    const src = this.blocks[idx];
    if (!src) return;
    const copy = { ...cloneBlock(src), id: genBlockId() };
    delete copy.block_id;
    this.withSpliceUndo(idx + 1, 0, () => {
      this.blocks.splice(idx + 1, 0, copy);
    });
    this.render(copy.id, "end");
    this.onDirty();
  }

  getFocusedBlock() {
    const active = document.activeElement;
    const row = active?.closest?.(".block-row");
    if (!row || !this.containerEl.contains(row)) return null;
    this.syncAllEditableFromDom();
    const idx = this.indexOfBlockId(row.dataset.id);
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

  _applyRevealCorrection(seq) {
    const pr = this._pendingReveal;
    if (!pr || pr.seq !== seq || !this._virt) return false;
    const scrollEl = this._getVirtScrollEl();
    if (!scrollEl) return false;
    this._measureMountedRowsBatch();
    const row = this._getMountedRow(pr.targetId);
    if (!row) {
      const cOff = this._getContainerOffsetInScroll(scrollEl);
      const rowTop = this._virt.prefixSum(pr.targetIdx);
      const rowH = this._virt.getHeight(pr.targetIdx);
      const vh = scrollEl.clientHeight || 720;
      scrollEl.scrollTop =
        pr.align === "start"
          ? Math.max(0, cOff + rowTop - 12)
          : Math.max(0, cOff + rowTop - Math.max(0, Math.floor((vh - rowH) / 2)));
      this._applyVirtWindow(false, [pr.targetIdx]);
      return true;
    }
    if (
      typeof scrollEl.getBoundingClientRect !== "function" ||
      typeof row.getBoundingClientRect !== "function"
    ) {
      this._pendingReveal = null;
      return false;
    }
    const sr = scrollEl.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (sr.height <= 0 || rr.height <= 0) return false;
    const desiredTop =
      pr.align === "start"
        ? sr.top + 12
        : rr.height >= sr.height - 24
          ? sr.top + 12
          : sr.top + (sr.height - rr.height) / 2;
    const err = rr.top - desiredTop;
    const inView = rr.top >= sr.top + 4 && rr.bottom <= sr.bottom - 4;
    if (Math.abs(err) <= 2 || (inView && pr.passes >= 1)) {
      this._pendingReveal = null;
      this._updateVirtAnchor(scrollEl);
      return false;
    }
    scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + err);
    this._applyVirtWindow(false, [pr.targetIdx]);
    return true;
  }

  _scheduleRevealSettle(seq) {
    if (typeof requestAnimationFrame !== "function") return;
    if (this._virtRevealRaf) return;
    this._virtRevealRaf = requestAnimationFrame(() => {
      this._virtRevealRaf = null;
      const pr = this._pendingReveal;
      if (!pr || pr.seq !== seq || !this._virt) return;
      pr.passes += 1;
      const needsMore = this._applyRevealCorrection(seq);
      if (needsMore && pr.passes < 3 && this._pendingReveal && this._pendingReveal.seq === seq) {
        this._scheduleRevealSettle(seq);
      } else {
        this._pendingReveal = null;
      }
    });
  }

  revealBlock(targetIdx, { expandFolded = true, focus = false, highlightMatch = null, align = "center", flash = true } = {}) {
    if (typeof targetIdx !== "number" || targetIdx < 0 || targetIdx >= this.blocks.length) {
      return false;
    }
    this._cancelPendingReveal();

    if (expandFolded) {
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
    }

    const targetId = this.blocks[targetIdx].id;
    const scrollEl = this._getVirtScrollEl();
    if (this._virt && scrollEl) {
      const seq = (this._revealSeq += 1);
      this._pendingReveal = { seq, targetIdx, targetId, align, passes: 0 };
      const cOff = this._getContainerOffsetInScroll(scrollEl);
      const rowTop = this._virt.prefixSum(targetIdx);
      const rowH = this._virt.getHeight(targetIdx);
      const vh = scrollEl.clientHeight || 720;
      scrollEl.scrollTop =
        align === "start"
          ? Math.max(0, cOff + rowTop - 12)
          : Math.max(0, cOff + rowTop - Math.max(0, Math.floor((vh - rowH) / 2)));
      this._applyVirtWindow(false, [targetIdx]);
      // Run an immediate layout correction once the target row is mounted, then settle via bounded rAF.
      const needsMore = this._applyRevealCorrection(seq);
      if (needsMore && this._pendingReveal && this._pendingReveal.seq === seq) {
        this._scheduleRevealSettle(seq);
      }
    }

    const row = this._getMountedRow(targetId);
    if (!row) return false;
    let hasMatchRange = false;
    if (highlightMatch && highlightMatch.field === "content" && typeof highlightMatch.offset === "number") {
      const ed = row.querySelector(".block-editable");
      if (ed) {
        const matchRange = createRangeAtCharOffsets(
          ed,
          highlightMatch.offset,
          highlightMatch.offset + Math.max(1, highlightMatch.length || 1)
        );
        if (matchRange) {
          hasMatchRange = true;
          scrollRangeIntoContainer(scrollEl, matchRange, "center");
        }
      }
    }
    if (!this._virt && !hasMatchRange && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ behavior: "smooth", block: align === "start" ? "start" : "center" });
    }
    if (highlightMatch) {
      row.classList.add("block-find-hit");
    }
    if (flash) {
      row.classList.remove("block-highlight-flash");
      void row.offsetWidth;
      row.classList.add("block-highlight-flash");
      setTimeout(() => row.classList.remove("block-highlight-flash"), 2000);
    }
    if (focus && !this._isComposing) {
      this.focusBlock(targetId, "end");
    }
    return true;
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
    return this.revealBlock(targetIdx, { expandFolded: true, align: "center", flash: true });
  }

  scrollToBlockIndex(targetIdx) {
    return this.revealBlock(targetIdx, { expandFolded: true, align: "start", flash: true });
  }

  jumpToTextMatch(query) {
    const raw = String(query || "").trim();
    if (!raw || !Array.isArray(this.blocks)) return false;
    const phrases = [raw.toLowerCase()];
    const terms = raw
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    for (const needle of [...phrases, ...terms]) {
      for (let i = 0; i < this.blocks.length; i++) {
        const b = this.blocks[i];
        if (!b) continue;
        if (b.type === "table" && Array.isArray(b.rows)) {
          for (let r = 0; r < b.rows.length; r++) {
            const row = b.rows[r] || [];
            for (let c = 0; c < row.length; c++) {
              const txt = String(row[c] ?? "");
              const pos = txt.toLowerCase().indexOf(needle);
              if (pos !== -1) {
                return this.revealBlock(i, {
                  expandFolded: true,
                  focus: false,
                  highlightMatch: {
                    blockIdx: i,
                    blockId: b.id,
                    field: "table_cell",
                    cellRow: r,
                    cellCol: c,
                    offset: pos,
                    length: needle.length,
                  },
                });
              }
            }
          }
          continue;
        }
        const field =
          b.type === "frontmatter" || b.type === "raw_markdown"
            ? "raw"
            : b.type === "image"
              ? "alt"
              : "content";
        const rawTxt = String(b[field] ?? "");
        const calloutMatch =
          field === "content" && b.type === "quote" ? parseCalloutContent(rawTxt) : null;
        const txt = calloutMatch ? calloutMatch.body : rawTxt;
        const pos = txt.toLowerCase().indexOf(needle);
        if (pos !== -1) {
          return this.revealBlock(i, {
            expandFolded: true,
            focus: false,
            highlightMatch: {
              blockIdx: i,
              blockId: b.id,
              field,
              offset: pos,
              length: needle.length,
            },
          });
        }
      }
    }
    return false;
  }

  estimateDeleteIndicesBytes(indices) {
    if (!Array.isArray(indices) || !indices.length) return 0;
    const valid = Array.from(new Set(indices))
      .filter((i) => typeof i === "number" && i >= 0 && i < this.blocks.length)
      .sort((a, b) => a - b);
    if (!valid.length) return 0;
    if (valid.length >= this.blocks.length) {
      return this.estimateTxBytes([
        {
          kind: "splice",
          index: 0,
          removed: this.blocks.slice(),
          inserted: [{ id: "", type: "paragraph", content: "" }],
        },
      ]);
    }
    const ops = [];
    for (let k = valid.length - 1; k >= 0; k--) {
      const end = valid[k];
      let start = end;
      while (k > 0 && valid[k - 1] === start - 1) {
        k -= 1;
        start = valid[k];
      }
      ops.push({
        kind: "splice",
        index: start,
        removed: this.blocks.slice(start, end + 1),
        inserted: [],
      });
    }
    return this.estimateTxBytes(ops);
  }

  estimateTextReplacementUndoBytes(beforeMd, afterMd) {
    const diff = this.diffTextRange(String(beforeMd ?? ""), String(afterMd ?? ""));
    if (!diff) return 0;
    return this.estimateTxBytes([{ kind: "text", id: "", field: "content", ...diff }]);
  }

  _isDocContextStillValid(docCtx) {
    if (!docCtx || typeof this.getDocContext !== "function") return true;
    const cur = this.getDocContext() || null;
    if (!cur) return false;
    if (cur.activatingVault || cur.hasConflict) return false;
    return (
      cur.vaultRoot === docCtx.vaultRoot &&
      cur.currentFile === docCtx.currentFile &&
      cur.rawMode === docCtx.rawMode
    );
  }

  wouldDeleteExceedUndoBudget(indices) {
    return this.estimateDeleteIndicesBytes(indices) > MAX_HISTORY_BYTES;
  }

  _syncGiantBlockClass(editable, text) {
    if (!editable?.classList?.toggle) return;
    editable.classList.toggle(
      "is-giant-block",
      typeof text === "string" && text.length > GIANT_BLOCK_CHAR_THRESHOLD
    );
  }

  _markGiantChunkDirty(editable, block, blockId = null) {
    const gc = editable?._swGiantChunks;
    if (!gc) return;
    const id = block?.id || blockId || editable.closest?.(".block-row")?.dataset?.id || null;
    if (id) this._dirtyGiantIds?.add(id);
    if (gc.dirty) return;
    gc.dirty = true;
    const targetBlock = block || (id ? this.blocks[this.indexOfBlockId(id)] : null);
    if (!targetBlock) return;
    const self = this;
    Object.defineProperty(targetBlock, "content", {
      configurable: true,
      enumerable: true,
      get() {
        const joined = gc.dirty ? gc.texts.join("") : gc.content;
        gc.content = joined;
        gc.dirty = false;
        if (id) self._dirtyGiantIds?.delete(id);
        Object.defineProperty(targetBlock, "content", {
          value: joined,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        return joined;
      },
      set(val) {
        gc.dirty = false;
        if (id) self._dirtyGiantIds?.delete(id);
        Object.defineProperty(targetBlock, "content", {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      },
    });
  }

  _flushGiantChunkContent(editable, block = null) {
    const gc = editable?._swGiantChunks;
    if (!gc?.dirty) return false;
    const row = editable.closest?.(".block-row");
    const id = block?.id || row?.dataset?.id || null;
    const targetBlock =
      block || (id ? this.blocks[this.indexOfBlockId(id)] : null);
    const joined = gc.texts.join("");
    gc.content = joined;
    gc.dirty = false;
    if (id) this._dirtyGiantIds?.delete(id);
    if (targetBlock) {
      Object.defineProperty(targetBlock, "content", {
        value: joined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return true;
  }

  _flushAllDirtyGiantChunks() {
    if (!this._dirtyGiantIds || this._dirtyGiantIds.size === 0) return;
    for (const id of Array.from(this._dirtyGiantIds)) {
      const row = this._getMountedRow?.(id);
      const ed = row?.querySelector?.(".block-editable");
      if (ed?._swGiantChunks?.dirty) {
        this._flushGiantChunkContent(ed);
      } else {
        this._dirtyGiantIds.delete(id);
      }
    }
  }

  _invalidateGiantChunkState(editable) {
    if (!editable) return;
    const gc = editable._swGiantChunks;
    if (gc?.dirty) {
      this._flushGiantChunkContent(editable);
    }
    if (gc?.chunks) {
      for (let i = 0; i < gc.chunks.length; i++) {
        delete gc.chunks[i]._swCleanLen;
        delete gc.chunks[i]._swChunkIdx;
      }
    }
    editable._swGiantChunks = null;
  }

  _initGiantChunkState(editable, content, chunkGiantRuns) {
    if (!editable) return;
    this._invalidateGiantChunkState(editable);
    if (!chunkGiantRuns || typeof content !== "string" || !editable.childNodes) return;
    const nodes = editable.childNodes;
    if (!nodes.length) return;
    const chunks = [];
    const texts = [];
    let totalLen = 0;
    for (let i = 0; i < nodes.length; i++) {
      const ch = nodes[i];
      if (
        !ch ||
        ch.nodeType !== 1 ||
        !ch.classList?.contains("sw-giant-chunk") ||
        (ch.children && ch.children.length > 0)
      ) {
        for (let j = 0; j < chunks.length; j++) {
          delete chunks[j]._swCleanLen;
          delete chunks[j]._swChunkIdx;
        }
        return;
      }
      const raw = ch.textContent || "";
      const clean = raw.includes("\u200B") ? raw.replace(/\u200B/g, "") : raw;
      ch._swChunkIdx = i;
      ch._swCleanLen = clean.length;
      chunks.push(ch);
      texts.push(clean);
      totalLen += clean.length;
    }
    if (totalLen !== content.length) {
      for (let j = 0; j < chunks.length; j++) {
        delete chunks[j]._swCleanLen;
        delete chunks[j]._swChunkIdx;
      }
      return;
    }
    const bit = new Int32Array(chunks.length + 1);
    for (let i = 0; i < texts.length; i++) {
      gcBitAdd(bit, i, texts[i].length);
    }
    editable._swGiantChunks = { chunks, texts, bit, totalLen, content, dirty: false };
  }

  _resolveLastEditableSelectionOffsets(editable) {
    const last = this._lastEditableSelection;
    if (!last || last.editable !== editable) return null;
    if (!last.anchorNode || !last.focusNode) return null;
    if (!editable.contains(last.anchorNode) || !editable.contains(last.focusNode)) return null;
    const anchor = resolvePointOffsetInText(editable, last.anchorNode, last.anchorOffset, null);
    const focus =
      last.anchorNode === last.focusNode && last.anchorOffset === last.focusOffset
        ? anchor
        : resolvePointOffsetInText(editable, last.focusNode, last.focusOffset, null);
    if (anchor === null || focus === null) return null;
    return { anchor, focus };
  }

  _renderEditableHtml(editable, content, pageLookup = this.getPageLookup(), blockOverride = null) {
    let block = blockOverride;
    if (!block) {
      const rowEl = editable?.closest?.(".block-row");
      const id = rowEl?.dataset?.id;
      if (id) {
        const idx = this.indexOfBlockId(id);
        if (idx !== -1) block = this.blocks[idx];
      }
    }
    const callout = block?.type === "quote" ? parseCalloutContent(content) : null;
    if (callout) {
      const rowEl = editable?.closest?.(".block-row");
      if (rowEl) this._syncCalloutRowDom(rowEl, callout.type);
      this._syncGiantBlockClass(editable, callout.body);
      editable.innerHTML = inlineMarkdownToHtml(callout.body, pageLookup, { chunkGiantRuns: false });
      return;
    }
    this._syncGiantBlockClass(editable, content);
    const chunkGiantRuns =
      typeof content === "string" && content.length > GIANT_BLOCK_CHAR_THRESHOLD;
    editable.innerHTML = inlineMarkdownToHtml(content, pageLookup, { chunkGiantRuns });
    this._initGiantChunkState(editable, content, chunkGiantRuns);
  }

  async writeClipboardTextChecked(text) {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(String(text ?? ""));
  }

  getOversizedEditableEditInfo(
    editable,
    block,
    { insertStr = "", isInlinePaste = false, precomputedSnap = null } = {}
  ) {
    if (!block) return null;
    const gc = editable?._swGiantChunks;
    if (!gc && typeof block.content !== "string") return null;
    const insLen = String(insertStr ?? "").length;
    const approxLen = gc ? gc.totalLen : block.content.length;
    if (160 + (approxLen + insLen) * 2 <= MAX_HISTORY_BYTES) return null;
    if (gc?.dirty) this._flushGiantChunkContent(editable, block);
    const snap =
      precomputedSnap ||
      captureEditableSelectionSnapshot(editable, block, {
        insertStr,
        isInlinePaste,
        pageLookup: this.getPageLookup(),
      });
    if (!snap) return null;
    const estimatedBytes = this.estimateTextReplacementUndoBytes(
      snap.expectedBlockContent,
      snap.nextContent
    );
    if (estimatedBytes <= MAX_HISTORY_BYTES) return null;
    return {
      estimatedBytes,
      snap,
      docGen: this.docGen,
      docRevision: this._docRevision || 0,
      docCtx: this.getDocContext?.() || null,
    };
  }

  _runOversizedEditableSelectionEdit(idx, blockId, info, { isCut = false, action = null } = {}) {
    if (!info?.snap) return;
    const snap = info.snap;
    const isStillValid = () => {
      if (this.docGen !== info.docGen || (this._docRevision || 0) !== info.docRevision) {
        return false;
      }
      if (!this._isDocContextStillValid(info.docCtx)) return false;
      const liveIdx = this.indexOfBlockId(blockId);
      if (liveIdx === -1) return false;
      return String(this.blocks[liveIdx]?.content ?? "") === snap.expectedBlockContent;
    };

    this._runWithOversizedDeleteGuard(
      [idx],
      async () => {
        if (!isStillValid()) {
          this.onToast?.("Edit cancelled: note changed before applying.", true);
          return;
        }
        const liveIdx = this.indexOfBlockId(blockId);
        if (liveIdx === -1) return;
        const liveBlock = this.blocks[liveIdx];
        if (!liveBlock || typeof liveBlock.content !== "string") return;
        const prevContent = liveBlock.content;
        if (isCut) {
          if (!snap.selectedMd) {
            this.onToast?.("Cut cancelled: selection is empty.", true);
            return;
          }
          try {
            await this.writeClipboardTextChecked(snap.selectedMd);
          } catch (err) {
            this.onToast?.(`Cut cancelled: failed to copy to clipboard (${err?.message || err})`, true);
            return;
          }
          if (!isStillValid()) {
            this.onToast?.("Cut cancelled: note changed while copying to clipboard.", true);
            return;
          }
        }
        const finalIdx = this.indexOfBlockId(blockId);
        if (finalIdx === -1) return;
        const finalBlock = this.blocks[finalIdx];
        const sel0 = { blockId, offset: snap.caretStartOffset, selectedIds: null };
        finalBlock.content = snap.nextContent;
        const liveRow = this._getMountedRow(blockId);
        const liveEditable = liveRow?.querySelector?.(".block-editable");
        if (liveEditable?.isConnected) {
          this._renderEditableHtml(liveEditable, finalBlock.content);
          hydrateMathElements(liveEditable);
          setCaretAtCharOffset(liveEditable, snap.caretAfterOffset, true);
        }
        this.recordTextUndo(blockId, "content", prevContent, finalBlock.content, {
          coalesce: false,
          beforeSel: sel0,
        });
        this.onDirty("auto", {
          blockId,
          structural: false,
          headingChanged: finalBlock.type === "heading",
        });
      },
      {
        estimatedBytesOverride: info.estimatedBytes,
        action: action || (isCut ? "cut_text" : "delete_text"),
        targetIds: [blockId],
      }
    );
  }

  _runWithOversizedDeleteGuard(indices, executeFn, { estimatedBytesOverride = null, action = "delete", targetIds = null } = {}) {
    const estimatedBytes =
      typeof estimatedBytesOverride === "number"
        ? estimatedBytesOverride
        : this.estimateDeleteIndicesBytes(indices);
    if (estimatedBytes <= MAX_HISTORY_BYTES || typeof this.onConfirmOversizedDelete !== "function") {
      executeFn();
      return;
    }
    const resolvedTargetIds =
      Array.isArray(targetIds) ? targetIds : indices.map((i) => this.blocks[i]?.id).filter(Boolean);
    const decision = this.onConfirmOversizedDelete({
      estimatedBytes,
      limitBytes: MAX_HISTORY_BYTES,
      blockCount: indices.length,
      hasUndoHistory: this.undoStack.length > 0,
      action,
      targetIds: resolvedTargetIds,
    });
    if (decision && typeof decision.then === "function") {
      const gen = this.docGen;
      const rev = this._docRevision || 0;
      decision.then((ok) => {
        if (ok === true && this.docGen === gen && (this._docRevision || 0) === rev) {
          executeFn();
        }
      });
      return;
    }
    if (decision === true) executeFn();
  }

  moveBlock(idx, delta) {
    if (this._guardReadOnly()) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= this.blocks.length) return;
    const sel0 = this.captureSelState();
    const [item] = this.blocks.splice(idx, 1);
    this.blocks.splice(nextIdx, 0, item);
    this.rebuildIndexMap();
    this.recordUndoTransaction(
      [{ kind: "move", fromIndex: idx, toIndex: nextIdx }],
      sel0,
      { blockId: item.id, offset: null }
    );
    this.render(item.id, "end");
    this.onDirty();
  }

  deleteBlock(idx) {
    if (this._guardReadOnly()) return;
    const removed = this.blocks[idx];
    if (!removed) return;
    const execute = () => {
      const liveIdx = this.indexOfBlockId(removed.id);
      if (liveIdx === -1) return;
      const trackImage = Boolean(removed.type === "image" && isLocalAssetImageSrc(removed.src));
      const beforeSrcs = trackImage ? collectLocalImageSrcs(this.blocks) : null;
      let nextFocusId;
      this.withSpliceUndo(
        liveIdx,
        1,
        () => {
          this.collapsedIds.delete(removed.id);
          this.collapsedFrontmatterIds.delete(removed.id);
          this.rawFrontmatterIds.delete(removed.id);
          if (this.blocks.length === 1) {
            this.blocks[0] = { id: genBlockId(), type: "paragraph", content: "" };
            nextFocusId = this.blocks[0].id;
          } else {
            this.blocks.splice(liveIdx, 1);
            nextFocusId = this.blocks[Math.max(0, liveIdx - 1)].id;
          }
        },
        { trackCollapseIds: removed.type === "heading" ? [removed.id] : null }
      );
      if (trackImage) {
        this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
      }
      this.render(nextFocusId, this.blocks.length === 1 ? "start" : "end");
      this.onDirty();
    };
    this._runWithOversizedDeleteGuard([idx], execute, {
      action: "delete_block",
      targetIds: [removed.id],
    });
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
