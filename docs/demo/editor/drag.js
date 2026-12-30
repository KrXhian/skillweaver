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
  INDENT_STEP_PX,
  LIST_INDENT_STEP_PX,
  computeMaxListIndentAt,
  getSubtreeIndices,
  supportsBlockIndent,
} from "./helpers.js";

/**
 * Pointer drag-and-drop ghost, drop slot targeting, and auto-scroll methods for BlockEditor.
 */
export const editorDragMethods = {
  createDragGhost(sourceRow, block, dragCount) {
    const ghost = document.createElement("div");
    ghost.className = "drag-ghost";
    if (block.type === "heading") {
      ghost.classList.add("block-heading", `block-heading-${Math.min(5, Math.max(1, block.level))}`);
    }
    if (isValidColorName(block.color)) {
      ghost.dataset.color = block.color;
    }
    if (isValidColorName(block.bg)) {
      ghost.dataset.bg = block.bg;
    }

    const mainEl = sourceRow?.querySelector(".block-main");
    if (mainEl) {
      const mainRect = mainEl.getBoundingClientRect();
      const maxGhostWidth = Math.max(320, Math.round((window?.innerWidth || 1200) * 0.72));
      ghost.style.width = `${Math.min(maxGhostWidth, Math.max(180, Math.round(mainRect.width)))}px`;
      const clone = mainEl.cloneNode(true);
      clone.querySelectorAll("[contenteditable]").forEach((el) => {
        el.removeAttribute("contenteditable");
      });
      clone.querySelectorAll("button, select, textarea, input").forEach((el) => {
        el.disabled = true;
      });
      // Sync textarea value text if cloning a code block
      const origTa = mainEl.querySelector("textarea");
      const cloneTa = clone.querySelector("textarea");
      if (origTa && cloneTa) {
        cloneTa.value = origTa.value;
        cloneTa.style.height = origTa.style.height;
      }
      // Limit cloned image height inside ghost preview
      clone.querySelectorAll(".block-image-el").forEach((img) => {
        img.style.maxHeight = "120px";
      });
      // Hide interactive table buttons/handles and cap table preview height inside ghost
      clone
        .querySelectorAll(
          ".table-expand-btn, .table-col-handle, .table-row-handle, .table-col-resizer, .table-col-guide"
        )
        .forEach((el) => {
          el.remove();
        });
      clone.querySelectorAll(".block-table-scroll").forEach((el) => {
        el.style.maxHeight = "160px";
        el.style.overflow = "hidden";
      });
      ghost.appendChild(clone);
    } else {
      const fallback = document.createElement("span");
      fallback.textContent = block.content?.trim() || "Block";
      ghost.appendChild(fallback);
    }

    if (dragCount > 1) {
      const badge = document.createElement("span");
      badge.className = "drag-ghost-badge";
      badge.textContent = `+${dragCount - 1}`;
      ghost.appendChild(badge);
    }

    document.body.appendChild(ghost);
    return ghost;
  },

  handlePointerMove(e) {
    if (this.readOnly) {
      this.cleanupPointerDrag();
      return;
    }
    const drag = this.pointerDrag;
    if (!drag) return;

    drag.lastClientX = e.clientX;
    drag.lastClientY = e.clientY;

    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) {
        return;
      }
      this.syncAllEditableFromDom();
      this.closeBlockMenu();
      this.closeSlashMenu();
      this.linkAutocomplete.close();
      this.hideSelectionToolbar();

      const sourceIdx = this.indexOfBlockId(drag.blockId);
      if (sourceIdx === -1) {
        this.cleanupPointerDrag();
        return;
      }

      const { hiddenCounts, depths } = this.computeVisibility();
      const isMultiGroup = this.selectedBlockIds.has(drag.blockId);
      const dragIdxSet = new Set();

      if (isMultiGroup) {
        for (let i = 0; i < this.blocks.length; i++) {
          const b = this.blocks[i];
          if (!this.selectedBlockIds.has(b.id)) continue;
          dragIdxSet.add(i);
          if (b.type === "heading" && this.collapsedIds.has(b.id)) {
            const hc = hiddenCounts[i] || 0;
            for (let k = 1; k <= hc && i + k < this.blocks.length; k++) {
              dragIdxSet.add(i + k);
            }
          }
        }
      } else {
        const srcBlock = this.blocks[sourceIdx];
        if (srcBlock.type === "heading" && this.collapsedIds.has(drag.blockId)) {
          const singleCount = 1 + hiddenCounts[sourceIdx];
          for (let k = 0; k < singleCount; k++) {
            dragIdxSet.add(sourceIdx + k);
          }
        } else if (
          srcBlock.type === "bullet_list" ||
          srcBlock.type === "numbered_list" ||
          srcBlock.type === "todo"
        ) {
          const subtree = getSubtreeIndices(this.blocks, depths, sourceIdx);
          for (const si of subtree) {
            dragIdxSet.add(si);
          }
        } else {
          dragIdxSet.add(sourceIdx);
        }
      }

      drag.sourceIdx = sourceIdx;
      drag.isMultiGroup = isMultiGroup;
      drag.dragIdxSet = dragIdxSet;
      drag.dragIndices = Array.from(dragIdxSet).sort((a, b) => a - b);
      drag.startDepth = depths[sourceIdx] || 0;
      drag.desiredOutdent = null;
      drag.desiredIndent = null;
      drag.dragCount = drag.dragIndices.length;
      drag.started = true;
      this.updateBlockSelectionBar();

      const sourceRow = this.containerEl.querySelector(
        `.block-row[data-id="${CSS.escape(drag.blockId)}"]`
      );
      drag.ghostEl = this.createDragGhost(sourceRow, this.blocks[sourceIdx], drag.dragCount);

      document.body.classList.add("is-dragging-block");
      for (const draggedIdx of drag.dragIndices) {
        const bId = this.blocks[draggedIdx]?.id;
        if (!bId) continue;
        const r = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(bId)}"]`);
        if (r) r.classList.add("dragging");
      }
      this.scheduleEdgeScroll();
    }

    if (drag.ghostEl) {
      const left = Math.max(8, Math.min(window.innerWidth - 180, e.clientX - drag.grabOffsetX + 24));
      const top = Math.max(8, Math.min(window.innerHeight - 48, e.clientY - drag.grabOffsetY));
      drag.ghostEl.style.left = `${left}px`;
      drag.ghostEl.style.top = `${top}px`;
    }

    this.updateDropSlot(e.clientX, e.clientY);
  },

  isDropNoOp(insertIdx, drag) {
    if (!drag.isMultiGroup) {
      return insertIdx >= drag.sourceIdx && insertIdx <= drag.sourceIdx + drag.dragCount;
    }
    const remaining = [];
    for (let i = 0; i < this.blocks.length; i++) {
      if (!drag.dragIdxSet.has(i)) remaining.push(i);
    }
    const removedBefore = drag.dragIndices.filter((i) => i < insertIdx).length;
    const insertAt = Math.max(0, Math.min(remaining.length, insertIdx - removedBefore));
    remaining.splice(insertAt, 0, ...drag.dragIndices);
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i] !== i) return false;
    }
    return true;
  },

  updateDropSlot(clientX, clientY) {
    const drag = this.pointerDrag;
    if (!drag || !drag.started) return;

    this.containerEl
      .querySelectorAll(".block-row.drop-inside")
      .forEach((row) => row.classList.remove("drop-inside"));

    const rows = Array.from(this.containerEl.querySelectorAll(".block-row"));
    if (!rows.length) {
      this.dropIndicatorEl.hidden = true;
      drag.insertIndex = null;
      drag.desiredOutdent = null;
      return;
    }

    const { hiddenCounts } = this.computeVisibility();
    const rowInfos = rows.map((row) => ({
      row,
      idx: Number(row.dataset.idx),
      id: row.dataset.id,
      rect: row.getBoundingClientRect(),
    }));

    // Check if hovering inside the middle 50% of a different collapsed heading row
    for (const info of rowInfos) {
      const block = this.blocks[info.idx];
      if (
        block &&
        block.type === "heading" &&
        this.collapsedIds.has(block.id) &&
        !drag.dragIdxSet.has(info.idx)
      ) {
        const topZone = info.rect.top + info.rect.height * 0.25;
        const bottomZone = info.rect.bottom - info.rect.height * 0.25;
        if (clientY >= topZone && clientY <= bottomZone) {
          info.row.classList.add("drop-inside");
          this.dropIndicatorEl.hidden = true;
          drag.insertIndex = info.idx + 1;
          drag.desiredOutdent = 0;
          return;
        }
      }
    }

    const slots = [];
    slots.push({ insertIdx: rowInfos[0].idx, y: rowInfos[0].rect.top - 1 });
    for (let i = 1; i < rowInfos.length; i++) {
      slots.push({
        insertIdx: rowInfos[i].idx,
        y: (rowInfos[i - 1].rect.bottom + rowInfos[i].rect.top) / 2,
      });
    }
    const last = rowInfos[rowInfos.length - 1];
    slots.push({
      insertIdx: last.idx + 1 + (hiddenCounts[last.idx] || 0),
      y: last.rect.bottom + 2,
    });

    let best = slots[0];
    let bestDist = Math.abs(clientY - best.y);
    for (let i = 1; i < slots.length; i++) {
      const dist = Math.abs(clientY - slots[i].y);
      if (dist < bestDist) {
        best = slots[i];
        bestDist = dist;
      }
    }

    const containerRect = this.containerEl.getBoundingClientRect();
    const draggedBlock = this.blocks[drag.sourceIdx];
    const anchorNonHeadingIdx =
      draggedBlock && draggedBlock.type !== "heading"
        ? drag.sourceIdx
        : drag.dragIndices.find(
            (i) =>
              this.blocks[i]?.type !== "heading" &&
              (!drag.isMultiGroup || this.selectedBlockIds.has(this.blocks[i].id))
          );
    const hasNonHeading = anchorNonHeadingIdx !== undefined;
    const canIndent = hasNonHeading && supportsBlockIndent(this.blocks[anchorNonHeadingIdx]);
    const isSameSpot = this.isDropNoOp(best.insertIdx, drag);
    const dx = clientX - drag.startX;
    const baseHandleX = drag.startX - (drag.startDepth || 0) * INDENT_STEP_PX;

    if (isSameSpot) {
      if (!hasNonHeading || Math.abs(dx) < 14) {
        this.dropIndicatorEl.hidden = true;
        drag.insertIndex = null;
        drag.desiredOutdent = null;
        drag.desiredIndent = null;
        return;
      }

      const anchorBlock = this.blocks[anchorNonHeadingIdx];
      const naturalDepth = this.computeDropDepth(
        drag.dragIndices[0],
        anchorBlock,
        drag.dragIdxSet
      );
      const currentDepth = Math.max(0, naturalDepth - (anchorBlock.outdent || 0));
      const maxListIndent = canIndent
        ? computeMaxListIndentAt(this.blocks, drag.dragIndices[0], drag.dragIdxSet)
        : 0;
      const curIndent = Math.max(0, Number(anchorBlock.indent) || 0);
      const curIndentLevel = Math.min(6, Math.ceil(curIndent / 2));
      const maxIndentLevel = Math.min(6, Math.ceil(maxListIndent / 2));
      const currentStep = currentDepth + curIndentLevel;
      const maxStep = naturalDepth + maxIndentLevel;
      const candidateStep = Math.max(
        0,
        Math.min(maxStep, Math.round(currentStep + dx / INDENT_STEP_PX))
      );

      if (candidateStep === currentStep) {
        this.dropIndicatorEl.hidden = true;
        drag.insertIndex = null;
        drag.desiredOutdent = null;
        drag.desiredIndent = null;
        return;
      }

      const targetDepth = candidateStep <= naturalDepth ? candidateStep : naturalDepth;
      const targetIndentLevel = candidateStep > naturalDepth ? candidateStep - naturalDepth : 0;

      const destSlot = slots.find((s) => s.insertIdx === drag.dragIndices[0]) || best;
      const indicatorY = destSlot.y;
      const indentPx = targetDepth * INDENT_STEP_PX + targetIndentLevel * LIST_INDENT_STEP_PX;
      this.dropIndicatorEl.style.left = `${containerRect.left + 46 + indentPx}px`;
      this.dropIndicatorEl.style.width = `${Math.max(120, containerRect.width - 46 - indentPx)}px`;
      this.dropIndicatorEl.style.top = `${indicatorY - 1.5}px`;
      this.dropIndicatorEl.hidden = false;
      drag.insertIndex = drag.dragIndices[0];
      drag.desiredOutdent = Math.max(0, naturalDepth - targetDepth);
      drag.desiredIndent = canIndent ? Math.min(maxListIndent, targetIndentLevel * 2) : null;
      return;
    }

    const firstDraggedBlock = this.blocks[drag.dragIndices[0]] || draggedBlock;
    const naturalDepth = this.computeDropDepth(
      best.insertIdx,
      firstDraggedBlock,
      drag.dragIdxSet
    );
    const maxListIndent = canIndent
      ? computeMaxListIndentAt(this.blocks, best.insertIdx, drag.dragIdxSet)
      : 0;
    const cursorContentX = clientX - (containerRect.left + 46);
    const naturalLeftX = naturalDepth * INDENT_STEP_PX;
    let targetDepth = naturalDepth;
    let targetIndentLevel = 0;
    if (canIndent && maxListIndent > 0 && cursorContentX >= naturalLeftX + 16) {
      const maxLevel = Math.min(6, Math.ceil(maxListIndent / 2));
      targetIndentLevel = Math.max(
        1,
        Math.min(maxLevel, Math.round((cursorContentX - naturalLeftX) / LIST_INDENT_STEP_PX))
      );
    } else if (hasNonHeading && dx <= -14) {
      targetDepth = Math.max(
        0,
        Math.min(naturalDepth, Math.round((clientX - baseHandleX) / INDENT_STEP_PX))
      );
    }

    const indentPx = targetDepth * INDENT_STEP_PX + targetIndentLevel * LIST_INDENT_STEP_PX;
    this.dropIndicatorEl.style.left = `${containerRect.left + 46 + indentPx}px`;
    this.dropIndicatorEl.style.width = `${Math.max(120, containerRect.width - 46 - indentPx)}px`;
    this.dropIndicatorEl.style.top = `${best.y - 1.5}px`;
    this.dropIndicatorEl.hidden = false;
    drag.insertIndex = best.insertIdx;
    drag.desiredOutdent = hasNonHeading ? Math.max(0, naturalDepth - targetDepth) : null;
    drag.desiredIndent = canIndent ? Math.min(maxListIndent, targetIndentLevel * 2) : null;
  },

  computeDropDepth(insertIdx, draggedBlock, dragIdxSet) {
    const headingStack = [];
    for (let i = 0; i < insertIdx && i < this.blocks.length; i++) {
      if (dragIdxSet?.has(i)) continue;
      const b = this.blocks[i];
      if (b.type === "heading") {
        while (headingStack.length > 0 && headingStack[headingStack.length - 1] >= b.level) {
          headingStack.pop();
        }
        headingStack.push(b.level);
      } else if ((b.outdent || 0) > 0) {
        const popCount = Math.min(headingStack.length, b.outdent);
        for (let p = 0; p < popCount; p++) {
          headingStack.pop();
        }
      }
    }
    if (draggedBlock?.type === "heading") {
      while (headingStack.length > 0 && headingStack[headingStack.length - 1] >= draggedBlock.level) {
        headingStack.pop();
      }
    }
    return Math.min(4, headingStack.length);
  },

  scheduleEdgeScroll() {
    const step = () => {
      const drag = this.pointerDrag;
      if (!drag || !drag.started) return;

      const scrollEl = this.containerEl.closest(".editor-scroll");
      if (scrollEl) {
        const rect = scrollEl.getBoundingClientRect();
        const edge = 56;
        let delta = 0;
        if (drag.lastClientY < rect.top + edge) {
          delta = -Math.ceil(((rect.top + edge - drag.lastClientY) / edge) * 12);
        } else if (drag.lastClientY > rect.bottom - edge) {
          delta = Math.ceil(((drag.lastClientY - (rect.bottom - edge)) / edge) * 12);
        }
        if (delta !== 0) {
          scrollEl.scrollTop += delta;
          this.updateDropSlot(drag.lastClientX, drag.lastClientY);
        }
      }
      drag.scrollRaf = requestAnimationFrame(step);
    };
    this.pointerDrag.scrollRaf = requestAnimationFrame(step);
  },

  handlePointerUp() {
    const drag = this.pointerDrag;
    if (!drag) return;

    if (!drag.started) {
      const { sourceKind, blockId, btnRect } = drag;
      this.cleanupPointerDrag();
      if (sourceKind === "body") {
        this.clearBlockSelection();
        this.focusBlock(blockId, "end");
      } else {
        this.openBlockMenu(blockId, btnRect.left, btnRect.bottom + 4);
      }
      return;
    }

    const {
      sourceIdx,
      isMultiGroup,
      dragIdxSet,
      dragIndices,
      insertIndex,
      desiredOutdent,
      desiredIndent,
    } = drag;
    this.cleanupPointerDrag();

    if (insertIndex === null) {
      this.updateBlockSelectionBar();
      return;
    }
    const draggedBlock = this.blocks[sourceIdx];
    if (!draggedBlock) {
      this.updateBlockSelectionBar();
      return;
    }

    const outdentTargets = dragIndices.filter(
      (i) =>
        this.blocks[i] &&
        this.blocks[i].type !== "heading" &&
        (!isMultiGroup || this.selectedBlockIds.has(this.blocks[i].id))
    );
    const indentTargets = dragIndices.filter((i) => supportsBlockIndent(this.blocks[i]));
    const anchorIndentIdx =
      draggedBlock.type !== "heading" && supportsBlockIndent(draggedBlock)
        ? sourceIdx
        : indentTargets[0];
    const anchorCurIndent =
      anchorIndentIdx !== undefined ? Math.max(0, Number(this.blocks[anchorIndentIdx]?.indent) || 0) : 0;
    const indentDelta =
      desiredIndent !== null && desiredIndent !== undefined && anchorIndentIdx !== undefined
        ? desiredIndent - anchorCurIndent
        : 0;
    const isIndentChange = indentDelta !== 0 && indentTargets.length > 0;
    const isReorder = !this.isDropNoOp(insertIndex, {
      sourceIdx,
      dragCount: dragIndices.length,
      isMultiGroup,
      dragIdxSet,
      dragIndices,
    });
    const isOutdentChange =
      desiredOutdent !== null &&
      desiredOutdent !== undefined &&
      outdentTargets.some((i) => (this.blocks[i].outdent || 0) !== desiredOutdent);

    if (isReorder || isOutdentChange || isIndentChange) {
      const sortedDragAsc = Array.from(dragIndices).sort((a, b) => a - b);
      const touchedIds = Array.from(new Set([...outdentTargets, ...indentTargets]))
        .map((i) => this.blocks[i]?.id)
        .filter(Boolean);
      const sel0 = this.captureSelState();
      const applyPropChanges = () => {
        if (isOutdentChange) {
          for (const idx of outdentTargets) {
            if (desiredOutdent > 0) this.blocks[idx].outdent = desiredOutdent;
            else delete this.blocks[idx].outdent;
          }
        }
        if (isIndentChange) {
          for (const idx of indentTargets) {
            const cur = Math.max(0, Number(this.blocks[idx].indent) || 0);
            const next = Math.max(0, Math.min(12, cur + indentDelta));
            if (next > 0) this.blocks[idx].indent = next;
            else delete this.blocks[idx].indent;
          }
        }
      };
      if (isReorder) {
        const remOps = this._buildDeleteIndicesOps(sortedDragAsc);
        applyPropChanges();
        const remaining = [];
        const moved = [];
        for (let i = 0; i < this.blocks.length; i++) {
          if (dragIdxSet.has(i)) moved.push(this.blocks[i]);
          else remaining.push(this.blocks[i]);
        }
        const removedBefore = dragIndices.filter((i) => i < insertIndex).length;
        const insertAt = Math.max(0, Math.min(remaining.length, insertIndex - removedBefore));
        remaining.splice(insertAt, 0, ...moved);
        this.blocks = remaining;
        this.recordMovedReorderUndo(remOps, insertAt, moved, sel0);
        if (isMultiGroup) {
          this.render();
          this.syncSelectedClasses();
        } else {
          this.render(moved[0].id, "end");
        }
      } else {
        this.withMultiBlockUndo(touchedIds, applyPropChanges, { beforeSel: sel0 });
        if (isMultiGroup) {
          this.render();
          this.syncSelectedClasses();
        } else {
          this.render(draggedBlock.id, "end");
        }
      }
      this.onDirty();
      this.onCollapseChange(this.getCollapsedIndices());
    } else {
      this.updateBlockSelectionBar();
    }
  },

  cleanupPointerDrag() {
    const drag = this.pointerDrag;
    if (!drag) return;
    if (drag.captureEl && drag.pointerId !== undefined) {
      try {
        if (drag.captureEl.hasPointerCapture?.(drag.pointerId)) {
          drag.captureEl.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Ignore capture release error
      }
    }
    if (drag.scrollRaf !== null) {
      cancelAnimationFrame(drag.scrollRaf);
    }
    if (drag.ghostEl) {
      drag.ghostEl.remove();
    }
    document.body.classList.remove("is-dragging-block");
    this.dropIndicatorEl.hidden = true;
    this.containerEl
      .querySelectorAll(".block-row.dragging, .block-row.drop-inside")
      .forEach((row) => row.classList.remove("dragging", "drop-inside"));
    this.pointerDrag = null;
  },
};
