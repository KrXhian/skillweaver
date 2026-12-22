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


import { escapeHtml } from "../inline.js";
import {
  cloneBlock,
  collectLocalImageSrcs,
  computeMaxListIndentAt,
  freshClipboardBlocks,
  genBlockId,
  getSubtreeIndices,
  supportsBlockIndent,
  tauriInvoke,
} from "./helpers.js";

/**
 * Multi-block marquee selection, clipboard block operations, and block context menu methods.
 */
export const editorSelectionMethods = {
  consumeSuppressedBottomClick() {
    if (!this.suppressNextBottomClick) return false;
    this.suppressNextBottomClick = false;
    return true;
  },

  hasBlockSelection() {
    return this.selectedBlockIds.size > 0;
  },

  getSelectedBlocks() {
    this.syncAllEditableFromDom();
    const out = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (this.selectedBlockIds.has(b.id)) {
        out.push({ idx: i, block: cloneBlock(b) });
      }
    }
    return out;
  },

  getSelectedBlocksForAi() {
    this.syncAllEditableFromDom();
    if (this.selectedBlockIds.size === 0) return [];
    const { hiddenCounts } = this.computeVisibility();
    const seen = new Set();
    const out = [];
    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (!this.selectedBlockIds.has(b.id)) continue;
      if (!seen.has(b.id)) {
        seen.add(b.id);
        out.push(cloneBlock(b));
      }
      if (b.type === "heading" && this.collapsedIds.has(b.id)) {
        const hc = hiddenCounts[i] || 0;
        for (let k = 1; k <= hc && i + k < this.blocks.length; k++) {
          const child = this.blocks[i + k];
          if (child && !seen.has(child.id)) {
            seen.add(child.id);
            out.push(cloneBlock(child));
          }
        }
      }
    }
    return out;
  },

  notifyBlockSelectionChange() {
    const blocks = this.getSelectedBlocksForAi();
    const sig = blocks.map((b) => b.id).join(",");
    if (sig === this._lastSelectionSig) return;
    this._lastSelectionSig = sig;
    this.onBlockSelectionChange?.(blocks);
  },

  syncSelectedClasses() {
    if (
      this.selectedBlockIds.size === 0 &&
      !this.menuTargetBlockId &&
      !this.containerEl.classList?.contains?.("has-block-selection")
    ) {
      return;
    }
    this.containerEl.classList.toggle("has-block-selection", this.selectedBlockIds.size > 0);
    const rows = this._mountedRows?.size
      ? Array.from(this._mountedRows.values())
      : Array.from(this.containerEl.querySelectorAll(".block-row"));
    const selectedFlags = rows.map((row) => {
      const id = row.dataset.id;
      return Boolean(id && (this.selectedBlockIds.has(id) || this.menuTargetBlockId === id));
    });

    const getRowPadPx = (row) => {
      const depth = Math.max(0, Number(row.dataset.depth) || 0);
      const indentSpaces = Math.max(0, Number(row.dataset.indent) || 0);
      const indentLevel = Math.min(6, Math.ceil(indentSpaces / 2));
      return depth * 26 + indentLevel * 28;
    };

    let idx = 0;
    while (idx < rows.length) {
      if (!selectedFlags[idx]) {
        const row = rows[idx];
        row.classList.remove(
          "block-selected",
          "block-selected-first",
          "block-selected-mid",
          "block-selected-last"
        );
        row.style.removeProperty("--sel-min-pad");
        idx += 1;
        continue;
      }
      const runStart = idx;
      while (idx < rows.length && selectedFlags[idx]) {
        idx += 1;
      }
      const runEnd = idx - 1;
      let minPad = Infinity;
      for (let k = runStart; k <= runEnd; k++) {
        minPad = Math.min(minPad, getRowPadPx(rows[k]));
      }
      if (!Number.isFinite(minPad)) minPad = 0;
      for (let k = runStart; k <= runEnd; k++) {
        const row = rows[k];
        const isFirst = k === runStart;
        const isLast = k === runEnd;
        const isMid = !isFirst && !isLast;
        row.classList.add("block-selected");
        row.classList.toggle("block-selected-first", isFirst);
        row.classList.toggle("block-selected-mid", isMid);
        row.classList.toggle("block-selected-last", isLast);
        row.style.setProperty("--sel-min-pad", `${minPad}px`);
      }
    }

    this.notifyBlockSelectionChange();
    this.updateBlockSelectionBar();
    this.scheduleFormatBarSync();
  },

  updateBlockSelectionBar() {
    const bar = this.blockSelectionBarEl;
    if (!bar) return;

    if (
      this.selectedBlockIds.size === 0 ||
      this.pointerDrag?.started ||
      this.marquee?.active
    ) {
      bar.hidden = true;
      return;
    }

    const selectedRows = Array.from(this.containerEl.querySelectorAll(".block-row")).filter((row) =>
      this.selectedBlockIds.has(row.dataset.id)
    );
    if (!selectedRows.length) {
      bar.hidden = true;
      return;
    }
    const scrollElForRows = this.containerEl.closest(".editor-scroll");
    const scrollRectForRows = scrollElForRows
      ? scrollElForRows.getBoundingClientRect()
      : { top: 44, bottom: window.innerHeight, left: 0 };
    const visibleRow = selectedRows.find((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > scrollRectForRows.top + 4 && rect.top < scrollRectForRows.bottom - 4;
    });
    const anchorRow = visibleRow || selectedRows[0];
    const anchorMain = anchorRow.querySelector(".block-main") || anchorRow;
    let targetRect = anchorMain.getBoundingClientRect();
    if (!visibleRow) {
      const above = targetRect.bottom <= scrollRectForRows.top + 4;
      const pinTop = above ? scrollRectForRows.top + 12 : scrollRectForRows.bottom - 36;
      targetRect = {
        top: pinTop,
        bottom: pinTop + 24,
        left: scrollRectForRows.left + 48,
      };
    }

    const count = this.selectedBlockIds.size;
    if (this.blockSelectionCountEl) {
      this.blockSelectionCountEl.textContent = `${count} ${count === 1 ? "block" : "blocks"}`;
    }

    if (this.blocksOutdentBtn) {
      const { depths } = this.computeVisibility();
      const canOutdent = this.blocks.some(
        (b, i) => this.selectedBlockIds.has(b.id) && b.type !== "heading" && (depths[i] || 0) > 0
      );
      this.blocksOutdentBtn.disabled = !canOutdent;
    }

    const scrollRect = scrollRectForRows;

    bar.hidden = false;
    const barRect = bar.getBoundingClientRect();
    let top;
    if (!visibleRow) {
      top = Math.max(8, Math.min(window.innerHeight - barRect.height - 8, targetRect.top));
    } else {
      const idealTop = targetRect.top - barRect.height - 8;
      const minTop = Math.max(8, scrollRect.top + 8);
      const maxTop = Math.min(
        window.innerHeight - barRect.height - 8,
        scrollRect.bottom - barRect.height - 8
      );
      top = Math.max(minTop, Math.min(maxTop, idealTop < minTop ? targetRect.bottom + 6 : idealTop));
    }
    const left = Math.max(
      12,
      Math.min(window.innerWidth - barRect.width - 12, targetRect.left)
    );

    bar.style.left = `${left}px`;
    bar.style.top = `${top}px`;
  },

  handleMarqueeMove(e) {
    const m = this.marquee;
    if (!m) return;
    m.lastClientX = e.clientX;
    m.lastClientY = e.clientY;

    if (!m.active) {
      if (Math.hypot(e.clientX - m.startClientX, e.clientY - m.startClientY) < 6) return;
      m.active = true;
      if (document.activeElement && this.containerEl.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      window.getSelection()?.removeAllRanges();
      this.closeBlockMenu();
      this.closeSlashMenu();
      this.hideSelectionToolbar();
      this.ensureMarqueeAutoScroll();
    }

    this.updateMarqueeSelection(e.clientX, e.clientY);
  },

  updateMarqueeSelection(clientX, clientY) {
    const m = this.marquee;
    if (!m?.active) return;
    const scrollEl = this.containerEl.closest(".editor-scroll");
    if (!scrollEl) return;
    const scrollRect = scrollEl.getBoundingClientRect();
    const anchorViewportX = m.startContentX - scrollEl.scrollLeft + scrollRect.left;
    const anchorViewportY = m.startContentY - scrollEl.scrollTop + scrollRect.top;
    const vx1 = Math.min(anchorViewportX, clientX);
    const vy1 = Math.min(anchorViewportY, clientY);
    const vx2 = Math.max(anchorViewportX, clientX);
    const vy2 = Math.max(anchorViewportY, clientY);

    const nextIds = m.additive ? new Set(m.baseSelection) : new Set();
    if (this._virt && this._visCache) {
      const containerRect = this.containerEl.getBoundingClientRect();
      const horizOverlaps = vx2 >= containerRect.left && vx1 <= containerRect.right;
      if (horizOverlaps) {
        const totalH = this._virt.totalHeight();
        const localY1 = vy1 - containerRect.top;
        const localY2 = vy2 - containerRect.top;
        if (localY2 >= 0 && localY1 <= totalH) {
          const clampY1 = Math.max(0, localY1);
          const clampY2 = Math.max(clampY1, Math.min(totalH, localY2));
          let sIdx = this._virt.findRowAtOffset(clampY1);
          let eIdx = this._virt.findRowAtOffset(clampY2);
          if (sIdx === -1) sIdx = 0;
          if (eIdx === -1) eIdx = this.blocks.length - 1;
          const lo = Math.min(sIdx, eIdx);
          const hi = Math.max(sIdx, eIdx);
          for (let i = lo; i <= hi; i++) {
            if (!this._visCache.visible[i]) continue;
            const id = this.blocks[i]?.id;
            if (!id) continue;
            const mountedRow = this._mountedRows?.get(id);
            if (mountedRow && mountedRow.isConnected !== false) {
              const rect = mountedRow.getBoundingClientRect();
              const overlaps = rect.right >= vx1 && rect.left <= vx2 && rect.bottom >= vy1 && rect.top <= vy2;
              if (overlaps) nextIds.add(id);
            } else {
              nextIds.add(id);
            }
          }
          // Check any mounted rows right outside [lo, hi] in case a row's box differs from its Fenwick slot.
          if (this._mountedRows) {
            for (const [id, row] of this._mountedRows.entries()) {
              if (nextIds.has(id) || row.isConnected === false) continue;
              const rect = row.getBoundingClientRect();
              if (rect.right >= vx1 && rect.left <= vx2 && rect.bottom >= vy1 && rect.top <= vy2) {
                nextIds.add(id);
              }
            }
          }
        }
      }
    } else {
      this.containerEl.querySelectorAll(".block-row").forEach((row) => {
        const rect = row.getBoundingClientRect();
        const overlaps = rect.right >= vx1 && rect.left <= vx2 && rect.bottom >= vy1 && rect.top <= vy2;
        if (overlaps && row.dataset.id) nextIds.add(row.dataset.id);
      });
    }

    this.selectedBlockIds = nextIds;
    if (nextIds.size > 0 && !this.lastSelectedBlockId) {
      this.lastSelectedBlockId = Array.from(nextIds)[0];
      this.selectionAnchorId = this.lastSelectedBlockId;
    }
    this.syncSelectedClasses();

    if (!this.blockMarqueeEl) return;
    const left = Math.max(vx1, scrollRect.left);
    const top = Math.max(vy1, scrollRect.top);
    const right = Math.min(vx2, scrollRect.right);
    const bottom = Math.min(vy2, scrollRect.bottom);
    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1) {
      this.blockMarqueeEl.hidden = true;
      return;
    }
    this.blockMarqueeEl.hidden = false;
    this.blockMarqueeEl.style.left = `${left}px`;
    this.blockMarqueeEl.style.top = `${top}px`;
    this.blockMarqueeEl.style.width = `${width}px`;
    this.blockMarqueeEl.style.height = `${height}px`;
  },

  ensureMarqueeAutoScroll() {
    const m = this.marquee;
    if (!m?.active || m.scrollRaf) return;
    const tick = () => {
      const current = this.marquee;
      if (!current?.active) return;
      const scrollEl = this.containerEl.closest(".editor-scroll");
      if (!scrollEl) return;
      const rect = scrollEl.getBoundingClientRect();
      const edge = 36;
      let delta = 0;
      if (current.lastClientY < rect.top + edge) delta = -16;
      else if (current.lastClientY > rect.bottom - edge) delta = 16;
      if (delta) {
        const max = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
        const next = Math.max(0, Math.min(max, scrollEl.scrollTop + delta));
        if (next !== scrollEl.scrollTop) scrollEl.scrollTop = next;
      }
      current.scrollRaf = requestAnimationFrame(tick);
    };
    m.scrollRaf = requestAnimationFrame(tick);
  },

  handleMarqueeUp() {
    const m = this.marquee;
    if (!m) return;
    const wasActive = m.active;
    this.cleanupMarquee();
    if (wasActive) {
      this.suppressNextBottomClick = true;
      setTimeout(() => {
        this.suppressNextBottomClick = false;
      }, 120);
      this.updateBlockSelectionBar();
    }
  },

  cleanupMarquee() {
    if (!this.marquee) return;
    if (this.marquee.scrollRaf) cancelAnimationFrame(this.marquee.scrollRaf);
    this.marquee = null;
    if (this.blockMarqueeEl) {
      this.blockMarqueeEl.hidden = true;
    }
  },

  clearBlockSelection() {
    if (this.selectedBlockIds.size === 0 && !this.lastSelectedBlockId && !this.selectionAnchorId) return;
    this.selectedBlockIds.clear();
    this.lastSelectedBlockId = null;
    this.selectionAnchorId = null;
    this.selectionFocusId = null;
    this.syncSelectedClasses();
  },

  toggleBlockSelection(blockId, extendRange = false) {
    if (!blockId) return;
    const visible = this._visCache?.visible || this.computeVisibility().visible;
    const anchorId = this.selectionAnchorId || this.lastSelectedBlockId;

    if (extendRange && anchorId) {
      const anchorIdx = this.indexOfBlockId(anchorId);
      const targetIdx = this.indexOfBlockId(blockId);
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        this.selectedBlockIds.clear();
        for (let i = start; i <= end; i++) {
          if (visible[i]) {
            this.selectedBlockIds.add(this.blocks[i].id);
          }
        }
        this.selectionAnchorId = anchorId;
        this.selectionFocusId = blockId;
        this.lastSelectedBlockId = blockId;
        this.syncSelectedClasses();
        return;
      }
    }

    if (this.selectedBlockIds.has(blockId)) {
      this.selectedBlockIds.delete(blockId);
      if (this.lastSelectedBlockId === blockId) {
        this.lastSelectedBlockId = this.selectedBlockIds.size
          ? Array.from(this.selectedBlockIds)[this.selectedBlockIds.size - 1]
          : null;
      }
      if (this.selectionAnchorId === blockId) {
        this.selectionAnchorId = this.lastSelectedBlockId;
      }
    } else {
      this.selectedBlockIds.add(blockId);
      this.selectionAnchorId = blockId;
      this.selectionFocusId = blockId;
      this.lastSelectedBlockId = blockId;
    }
    this.syncSelectedClasses();
  },

  deleteSelectedBlocks() {
    if (this.selectedBlockIds.size === 0) return;
    this.syncAllEditableFromDom();
    const { hiddenCounts } = this.computeVisibility();
    const removeIdxSet = new Set();

    for (let i = 0; i < this.blocks.length; i++) {
      const b = this.blocks[i];
      if (!this.selectedBlockIds.has(b.id)) continue;
      removeIdxSet.add(i);
      if (b.type === "heading" && this.collapsedIds.has(b.id)) {
        const hc = hiddenCounts[i] || 0;
        for (let k = 1; k <= hc && i + k < this.blocks.length; k++) {
          removeIdxSet.add(i + k);
        }
      }
    }

    if (removeIdxSet.size === 0) return;
    const sortedRemove = Array.from(removeIdxSet).sort((a, b) => a - b);
    const removeIds = sortedRemove.map((i) => this.blocks[i]?.id).filter(Boolean);
    this._runWithOversizedDeleteGuard(
      sortedRemove,
      () => this._executeDeleteIds(removeIds),
      {
        action: "delete_blocks",
        targetIds: removeIds,
      }
    );
  },

  _executeDeleteIds(removeIdList, sel0 = this.captureSelState()) {
    const removeIds = new Set(removeIdList || []);
    const liveRemove = [];
    for (let i = 0; i < this.blocks.length; i++) {
      if (removeIds.has(this.blocks[i]?.id)) liveRemove.push(i);
    }
    if (!liveRemove.length) return;
    const liveRemoveSet = new Set(liveRemove);
    const firstRemoved = liveRemove[0];

    let anyImage = false;
    const collapsedRem = [];
    for (const idx of liveRemove) {
      const rb = this.blocks[idx];
      if (rb?.type === "image") anyImage = true;
      if (this.collapsedIds.has(rb.id)) {
        this.collapsedIds.delete(rb.id);
        collapsedRem.push(rb.id);
      }
      this.collapsedFrontmatterIds.delete(rb.id);
      this.rawFrontmatterIds.delete(rb.id);
    }

    const beforeSrcs = anyImage ? collectLocalImageSrcs(this.blocks) : null;
    const ops = this._buildDeleteIndicesOps(liveRemove);
    if (collapsedRem.length) ops.push({ kind: "collapse", added: [], removed: collapsedRem });
    this.blocks = this.blocks.filter((_, idx) => !liveRemoveSet.has(idx));
    if (anyImage) {
      this.notifyImageSrcDiff(beforeSrcs, collectLocalImageSrcs(this.blocks));
    }
    this.selectedBlockIds.clear();
    this.lastSelectedBlockId = null;

    let focusId;
    if (this.blocks.length === 0) {
      const nb = { id: genBlockId(), type: "paragraph", content: "" };
      this.blocks.push(nb);
      ops.push({ kind: "splice", index: 0, removed: [], inserted: [cloneBlock(nb)] });
      focusId = nb.id;
    } else {
      const focusIdx = Math.min(this.blocks.length - 1, Math.max(0, firstRemoved - 1));
      focusId = this.blocks[focusIdx].id;
    }
    this.rebuildIndexMap();
    this.recordUndoTransaction(ops, sel0, { blockId: focusId, offset: null });
    this.render(focusId, this.blocks.length === 1 && firstRemoved === 0 ? "start" : "end");
    this.notifyBlockSelectionChange();
    this.updateBlockSelectionBar();
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
  },

  duplicateSelectedBlocks() {
    const selected = this.getSelectedBlocks();
    if (!selected.length) return;

    const copies = selected.map(({ block }) => {
      const copy = { ...cloneBlock(block), id: genBlockId() };
      delete copy.block_id;
      return copy;
    });

    const insertAt = selected[selected.length - 1].idx + 1;
    this.withSpliceUndo(insertAt, 0, () => {
      this.blocks.splice(insertAt, 0, ...copies);
    });

    this.selectedBlockIds = new Set(copies.map((c) => c.id));
    this.lastSelectedBlockId = copies[copies.length - 1].id;
    this.render();
    this.syncSelectedClasses();
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
  },

  outdentSelectedBlocks(delta) {
    const selected = this.getSelectedBlocks();
    if (!selected.length) return;
    const { depths } = this.computeVisibility();

    const targets = selected.filter(({ block }) => block.type !== "heading");
    if (!targets.length) return;

    this.withMultiBlockUndo(
      targets.map(({ block }) => block.id),
      () => {
        for (const { idx } of targets) {
          const blk = this.blocks[idx];
          if (!blk) continue;
          if (delta > 0) {
            if ((depths[idx] || 0) > 0) blk.outdent = (blk.outdent || 0) + 1;
          } else if (delta < 0) {
            if ((blk.outdent || 0) > 1) blk.outdent -= 1;
            else if (blk.outdent === 1) delete blk.outdent;
          }
        }
      }
    );

    this.render();
    this.syncSelectedClasses();
    this.onDirty();
    this.onCollapseChange(this.getCollapsedIndices());
  },

  selectAllBlocks() {
    window.getSelection()?.removeAllRanges();
    if (typeof document !== "undefined" && document.activeElement && this.containerEl?.contains?.(document.activeElement)) {
      document.activeElement.blur?.();
    }
    this.selectedBlockIds = new Set(this.blocks.map((block) => block.id));
    this.lastSelectedBlockId = this.blocks[0]?.id || null;
    this.syncSelectedClasses();
  },

  blocksForClipboard(blockId) {
    this.syncAllEditableFromDom();
    if (this.selectedBlockIds.size > 1 && this.selectedBlockIds.has(blockId)) {
      return this.blocks.filter((block) => this.selectedBlockIds.has(block.id)).map(cloneBlock);
    }
    const block = this.blocks.find((item) => item.id === blockId);
    return block ? [cloneBlock(block)] : [];
  },

  async copyBlocksToClipboard(blockId, { requireSystemClipboard = false, blocksOverride = null } = {}) {
    const blocks = blocksOverride || this.blocksForClipboard(blockId);
    if (!blocks.length) return { ok: false, error: new Error("No blocks selected") };
    this.blockClipboard = freshClipboardBlocks(blocks);
    try {
      const md = await tauriInvoke("serialize_blocks_to_md", { blocks });
      await this.writeClipboardTextChecked(md);
      return { ok: true };
    } catch (err) {
      if (requireSystemClipboard) {
        return { ok: false, error: err };
      }
      /* The in-editor clipboard still holds the blocks. */
      return { ok: false, error: err };
    }
  },

  async cutSelectedBlocks() {
    if (this.selectedBlockIds.size === 0) return false;
    const firstId = Array.from(this.selectedBlockIds)[0];
    return this.cutBlocksToClipboard(firstId);
  },

  async cutBlocksToClipboard(blockId) {
    this.syncAllEditableFromDom();
    const isMulti = this.selectedBlockIds.size > 0 && this.selectedBlockIds.has(blockId);
    const indices = [];
    if (isMulti) {
      const { hiddenCounts } = this.computeVisibility();
      const idxSet = new Set();
      for (let i = 0; i < this.blocks.length; i++) {
        const b = this.blocks[i];
        if (!this.selectedBlockIds.has(b.id)) continue;
        idxSet.add(i);
        if (b.type === "heading" && this.collapsedIds.has(b.id)) {
          const hc = hiddenCounts[i] || 0;
          for (let k = 1; k <= hc && i + k < this.blocks.length; k++) idxSet.add(i + k);
        }
      }
      indices.push(...Array.from(idxSet).sort((a, b) => a - b));
    } else {
      const idx = this.indexOfBlockId(blockId);
      if (idx !== -1) indices.push(idx);
    }
    if (!indices.length) return false;

    const targetIds = indices.map((i) => this.blocks[i]?.id).filter(Boolean);
    const sel0 = this.captureSelState();

    return new Promise((resolve) => {
      this._runWithOversizedDeleteGuard(
        indices,
        async () => {
          const gen = this.docGen;
          const rev = this._docRevision || 0;
          const liveBlocks = targetIds
            .map((id) => {
              const i = this.indexOfBlockId(id);
              return i !== -1 ? cloneBlock(this.blocks[i]) : null;
            })
            .filter(Boolean);
          if (liveBlocks.length !== targetIds.length) {
            this.onToast?.("Cut cancelled: selected blocks changed.", true);
            resolve(false);
            return;
          }
          const copyRes = await this.copyBlocksToClipboard(targetIds[0], {
            requireSystemClipboard: true,
            blocksOverride: liveBlocks,
          });
          if (!copyRes?.ok) {
            this.onToast?.(
              `Cut cancelled: failed to copy to clipboard (${copyRes?.error?.message || copyRes?.error || "unavailable"})`,
              true
            );
            resolve(false);
            return;
          }
          if (
            this.docGen !== gen ||
            (this._docRevision || 0) !== rev ||
            targetIds.some((id) => this.indexOfBlockId(id) === -1)
          ) {
            this.onToast?.("Cut cancelled: note changed while copying to clipboard.", true);
            resolve(false);
            return;
          }
          this._executeDeleteIds(targetIds, sel0);
          resolve(true);
        },
        {
          action: "cut_blocks",
          targetIds,
        }
      );
    });
  },

  async pasteBlocksAfter(blockId) {
    let incoming = this.blockClipboard;
    if (!incoming?.length) {
      let text = "";
      try {
        text = await navigator.clipboard.readText();
      } catch {
        text = "";
      }
      if (!text.trim()) return;
      const parsed = await tauriInvoke("parse_raw_markdown", { rawMd: text });
      incoming = Array.isArray(parsed) ? parsed : [];
    }
    if (!incoming.length) return;
    this.syncAllEditableFromDom();
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;
    const inserted = freshClipboardBlocks(incoming);
    this.withSpliceUndo(idx + 1, 0, () => {
      this.blocks.splice(idx + 1, 0, ...inserted);
    });
    this.selectedBlockIds = new Set(inserted.map((block) => block.id));
    this.lastSelectedBlockId = inserted[0]?.id || null;
    this.render(inserted[0]?.id || null, "start");
    this.syncSelectedClasses();
    this.onDirty();
  },

  openBlockMenu(blockId, x, y) {
    this.syncAllEditableFromDom();
    const idx = this.indexOfBlockId(blockId);
    if (idx === -1) return;

    if (!(this.selectedBlockIds.size > 1 && this.selectedBlockIds.has(blockId))) {
      const { depths } = this.computeVisibility();
      const subtree = getSubtreeIndices(this.blocks, depths, idx);
      if (subtree.length > 1) {
        this.selectedBlockIds = new Set(subtree.map((i) => this.blocks[i].id));
        this.lastSelectedBlockId = blockId;
      }
    }

    this.menuTargetBlockId = blockId;
    this.syncSelectedClasses();

    if (this.selectedBlockIds.size > 1 && this.selectedBlockIds.has(blockId)) {
      const count = this.selectedBlockIds.size;
      const multiActions = [
        {
          label: `Ask Frobbly (${count} blocks)`,
          shortcut: "Ctrl+J",
          run: () => this.onAskAiBlocks?.(this.getSelectedBlocksForAi()),
        },
        {
          label: "Color",
          submenu: "color",
        },
        {
          label: "Insert block above",
          shortcut: "Alt+Click +",
          run: () => this.insertParagraphBefore(idx),
        },
        {
          label: `Duplicate (${count} blocks)`,
          shortcut: "Ctrl+D",
          run: () => this.duplicateSelectedBlocks(),
        },
        { label: "Cut", run: () => this.cutBlocksToClipboard(blockId) },
        { label: "Copy", run: () => this.copyBlocksToClipboard(blockId) },
        { label: "Paste", run: () => this.pasteBlocksAfter(blockId) },
        { divider: true },
        {
          label: "Clear selection",
          shortcut: "Esc",
          run: () => this.clearBlockSelection(),
        },
        {
          label: `Delete (${count} blocks)`,
          shortcut: "Del",
          danger: true,
          run: () => this.deleteSelectedBlocks(),
        },
      ];

      this.blockMenuEl.innerHTML = multiActions
        .map((a, i) => {
          if (a.divider) return `<div class="popover-divider"></div>`;
          if (a.submenu === "color") {
            return `<button class="popover-item" data-idx="${i}" data-submenu="color" type="button" role="menuitem"><span>${escapeHtml(a.label)}</span><span class="popover-item-chevron">›</span></button>`;
          }
          const cls = a.danger ? "popover-item danger" : "popover-item";
          const sc = a.shortcut ? `<span class="popover-shortcut">${escapeHtml(a.shortcut)}</span>` : "";
          return `<button class="${cls}" data-idx="${i}" role="menuitem"><span>${escapeHtml(a.label)}</span>${sc}</button>`;
        })
        .join("");

      this.blockMenuEl.hidden = false;
      const rect = this.blockMenuEl.getBoundingClientRect();
      this.blockMenuEl.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
      this.blockMenuEl.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;

      const openMultiColorFlyout = (triggerBtn) => {
        const menuRect = this.blockMenuEl.getBoundingClientRect();
        const btnRect = triggerBtn.getBoundingClientRect();
        this.openColorPopover({
          mode: "blocks",
          anchorRect: {
            left: menuRect.left,
            right: menuRect.right,
            top: btnRect.top,
            bottom: btnRect.bottom,
          },
          sideFlyout: true,
          activeColor: "",
          activeBg: "",
          onPick: (kind, value) => {
            this.closeBlockMenu();
            this.applyColorToBlocks(Array.from(this.selectedBlockIds), kind, value);
          },
        });
      };

      this.blockMenuEl.querySelectorAll(".popover-item").forEach((btn) => {
        if (btn.dataset.submenu === "color") {
          btn.addEventListener("mouseenter", () => {
            clearTimeout(this._colorFlyoutTimer);
            openMultiColorFlyout(btn);
          });
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            openMultiColorFlyout(btn);
          });
          return;
        }
        btn.addEventListener("mouseenter", () => {
          if (!this.colorPopoverEl.hidden) {
            this._colorFlyoutTimer = setTimeout(() => this.closeColorPopover(), 110);
          }
        });
        btn.addEventListener("click", () => {
          const item = multiActions[Number(btn.dataset.idx)];
          this.closeBlockMenu();
          if (item?.run) item.run();
        });
      });
      return;
    }

    const block = this.blocks[idx];
    const maxListIndent = supportsBlockIndent(block) ? computeMaxListIndentAt(this.blocks, idx) : 0;
    const curListIndent = Math.max(0, Number(block.indent) || 0);
    const actions = [
      {
        label: "Ask Frobbly",
        shortcut: "Ctrl+J",
        run: () => this.onAskAiBlock?.(cloneBlock(this.blocks[idx])),
      },
      {
        label: "Color",
        submenu: "color",
      },
      ...(supportsBlockIndent(block) && curListIndent < maxListIndent
        ? [
            {
              label: "Indent into list",
              shortcut: "Tab",
              run: () => this.adjustBlockIndent(idx, 2),
            },
          ]
        : []),
      ...(supportsBlockIndent(block) && curListIndent > 0
        ? [
            {
              label: "Unindent from list",
              shortcut: "Shift+Tab",
              run: () => this.adjustBlockIndent(idx, -2),
            },
          ]
        : []),
      {
        label: "Copy link to block",
        shortcut: "Alt+Shift+L",
        run: () => {
          const bid = this.ensureBlockId(idx);
          if (bid) this.onCopyBlockLink?.(bid);
        },
      },
      {
        label: "Insert block above",
        shortcut: "Alt+Click +",
        run: () => this.insertParagraphBefore(idx),
      },
      {
        label: "Insert block below",
        run: () => this.insertParagraphAfter(idx),
      },
      {
        label: "Duplicate",
        shortcut: "Ctrl+D",
        run: () => this.duplicateBlock(idx),
      },
      { label: "Cut", run: () => this.cutBlocksToClipboard(blockId) },
      { label: "Copy", run: () => this.copyBlocksToClipboard(blockId) },
      { label: "Paste", run: () => this.pasteBlocksAfter(blockId) },
      { divider: true },
    ];
    if (block.type === "image") {
      actions.push({
        label: block.alt ? "Edit caption" : "Add caption",
        run: () => this.openImageCaption(block.id),
      });
      if (block.alt) {
        actions.push({
          label: "Remove caption",
          run: () => this.clearImageCaption(block.id),
        });
      }
      actions.push({ divider: true });
    } else {
      actions.push(
        { section: "Turn into" },
        { label: "Text", run: () => this.turnBlockInto(idx, "paragraph") },
        { label: "Heading 1", run: () => this.turnBlockInto(idx, "heading", 1) },
        { label: "Heading 2", run: () => this.turnBlockInto(idx, "heading", 2) },
        { label: "Heading 3", run: () => this.turnBlockInto(idx, "heading", 3) },
        { label: "Heading 4", run: () => this.turnBlockInto(idx, "heading", 4) },
        { label: "Heading 5", run: () => this.turnBlockInto(idx, "heading", 5) },
        { label: "Bullet List", run: () => this.turnBlockInto(idx, "bullet_list") },
        { label: "Numbered List", run: () => this.turnBlockInto(idx, "numbered_list") },
        { label: "To-do List", run: () => this.turnBlockInto(idx, "todo") },
        { label: "Quote", run: () => this.turnBlockInto(idx, "quote") },
        { label: "Divider", run: () => this.turnBlockInto(idx, "divider") },
        { label: "Code Block", run: () => this.turnBlockInto(idx, "code") },
        { label: "Math Block", run: () => this.turnBlockInto(idx, "math") },
        { label: "Table", run: () => this.turnBlockInto(idx, "table") },
        { divider: true }
      );
    }
    actions.push(
      { label: "Move Up", run: () => this.moveBlock(idx, -1), disabled: idx === 0 },
      {
        label: "Move Down",
        run: () => this.moveBlock(idx, 1),
        disabled: idx === this.blocks.length - 1,
      },
      { label: "Delete", shortcut: "Del", danger: true, run: () => this.deleteBlock(idx) }
    );

    this.blockMenuEl.innerHTML = actions
      .map((a, i) => {
        if (a.section) return `<div class="popover-section-label">${escapeHtml(a.section)}</div>`;
        if (a.divider) return `<div class="popover-divider"></div>`;
        if (a.submenu === "color") {
          return `<button class="popover-item" data-idx="${i}" data-submenu="color" type="button" role="menuitem"><span>${escapeHtml(a.label)}</span><span class="popover-item-chevron">›</span></button>`;
        }
        const cls = a.danger ? "popover-item danger" : "popover-item";
        const sc = a.shortcut ? `<span class="popover-shortcut">${escapeHtml(a.shortcut)}</span>` : "";
        return `<button class="${cls}" data-idx="${i}" ${a.disabled ? "disabled" : ""} role="menuitem"><span>${escapeHtml(a.label)}</span>${sc}</button>`;
      })
      .join("");

    this.blockMenuEl.hidden = false;
    const rect = this.blockMenuEl.getBoundingClientRect();
    this.blockMenuEl.style.left = `${Math.min(x, window.innerWidth - rect.width - 8)}px`;
    this.blockMenuEl.style.top = `${Math.min(y, window.innerHeight - rect.height - 8)}px`;

    const openSingleColorFlyout = (triggerBtn) => {
      const menuRect = this.blockMenuEl.getBoundingClientRect();
      const btnRect = triggerBtn.getBoundingClientRect();
      const curBlock = this.blocks.find((b) => b.id === blockId);
      this.openColorPopover({
        mode: "block",
        anchorRect: {
          left: menuRect.left,
          right: menuRect.right,
          top: btnRect.top,
          bottom: btnRect.bottom,
        },
        sideFlyout: true,
        activeColor: curBlock?.color || "",
        activeBg: curBlock?.bg || "",
        onPick: (kind, value) => {
          this.closeBlockMenu();
          this.applyColorToBlocks([blockId], kind, value);
        },
      });
    };

    this.blockMenuEl.querySelectorAll(".popover-item").forEach((btn) => {
      if (btn.dataset.submenu === "color") {
        btn.addEventListener("mouseenter", () => {
          clearTimeout(this._colorFlyoutTimer);
          openSingleColorFlyout(btn);
        });
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          openSingleColorFlyout(btn);
        });
        return;
      }
      btn.addEventListener("mouseenter", () => {
        if (!this.colorPopoverEl.hidden) {
          this._colorFlyoutTimer = setTimeout(() => this.closeColorPopover(), 110);
        }
      });
      btn.addEventListener("click", () => {
        const item = actions[Number(btn.dataset.idx)];
        this.closeBlockMenu();
        if (item?.run && !item.disabled) item.run();
      });
    });
  },

  closeBlockMenu() {
    this.closeColorPopover();
    this.blockMenuEl.hidden = true;
    this.blockMenuEl.innerHTML = "";
    this.menuTargetBlockId = null;
    this.syncSelectedClasses();
  },
};
