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
  domToInlineMarkdown,
  escapeHtml,
  inlineMarkdownToHtml,
  tryAutoFormatInline,
} from "../inline.js";
import { hydrateMathElements } from "../math.js";
import {
  TABLE_COL_GRIP_SVG,
  TABLE_MENU_ICONS,
  TABLE_ROW_GRIP_SVG,
  createRangeAtCharOffsets,
  extractClipboardImage,
  getCaretOffsetInText,
  getSelectionCharOffsets,
  getTotalTextLength,
  insertPastedInlineMarkdown,
  isEditableHtmlUnchanged,
  restoreSelectionOffsetsNoFocus,
} from "./helpers.js";
import {
  TABLE_COL_DRAG_STEP_PX,
  TABLE_DEFAULT_COL_WIDTH,
  TABLE_MAX_COL_WIDTH,
  TABLE_MIN_COL_WIDTH,
  TABLE_ROW_DRAG_STEP_PX,
  computeMultiColDropOrder,
  computeTableDropTarget,
  isPointerInsideTableDropZone,
  normalizeTableData,
  redistributeColumnWidth,
  reorderTableBodyRowData,
  reorderTableColumnData,
  reorderTableColumnsData,
  tryParseMarkdownTable,
} from "./table-utils.js";

/**
 * Table block rendering, resizing, cell editing, selection, and menu methods for BlockEditor.
 */
export const editorTableMethods = {
  createTableCard(block, idx, pageLookup) {
    const norm = normalizeTableData(block.rows, block.alignments, block.col_widths);
    // Keep block.rows / block.alignments / block.col_widths untouched during render
    // so ragged markdown tables are not silently rewritten on unrelated edits (F4).
    const rows = norm.rows;
    const alignments = norm.alignments;
    const colWidths = norm.col_widths;
    const colCount = rows[0].length;
    const hasCustomWidths = colWidths.length === colCount;

    const wrap = document.createElement("div");
    wrap.className = "block-table-wrap";
    if (hasCustomWidths) {
      wrap.classList.add("has-col-widths");
    }

    const scroll = document.createElement("div");
    scroll.className = "block-table-scroll";

    const inner = document.createElement("div");
    inner.className = "block-table-inner";

    const table = document.createElement("table");
    table.className = "block-table";
    if (rows.length <= 1) {
      table.classList.add("has-no-body");
    }
    if (hasCustomWidths) {
      table.classList.add("has-col-widths");
      const totalWidth = colWidths.reduce((sum, w) => sum + w, 0);
      table.style.width = `${totalWidth + 2}px`;
    }

    const colgroup = document.createElement("colgroup");
    const colEls = [];
    for (let c = 0; c < colCount; c++) {
      const colEl = document.createElement("col");
      if (hasCustomWidths) {
        colEl.style.width = `${colWidths[c]}px`;
      }
      colgroup.appendChild(colEl);
      colEls.push(colEl);
    }
    table.appendChild(colgroup);

    const guideEl = document.createElement("div");
    guideEl.className = "table-col-guide";
    guideEl.setAttribute("aria-hidden", "true");

    const thead = document.createElement("thead");
    const tbody = document.createElement("tbody");
    const colHandles = [];

    for (let r = 0; r < rows.length; r++) {
      const tr = document.createElement("tr");
      tr.className = r === 0 ? "table-row-header" : "table-row-body";

      for (let c = 0; c < colCount; c++) {
        const cellTag = r === 0 ? "th" : "td";
        const cell = document.createElement(cellTag);
        cell.className = r === 0 ? "table-cell table-cell-th" : "table-cell table-cell-td";
        cell.dataset.col = String(c);
        const align = alignments[c] || "";
        if (align) {
          cell.style.textAlign = align;
        }

        if (r === 0) {
          const colHandle = document.createElement("button");
          colHandle.type = "button";
          colHandle.className = "table-col-handle";
          colHandle.title = colCount > 1 ? "Click for options · Drag to reorder column" : "Column options";
          colHandle.setAttribute("aria-label", `Column ${c + 1} options`);
          colHandle.innerHTML = TABLE_COL_GRIP_SVG;
          this.attachTableReorderHandleHandlers(
            colHandle,
            "col",
            block.id,
            c,
            table,
            inner,
            wrap
          );
          colHandles[c] = colHandle;
          cell.appendChild(colHandle);
        }

        if (c === 0) {
          const rowHandle = document.createElement("button");
          rowHandle.type = "button";
          rowHandle.className = r === 0 ? "table-row-handle table-row-handle-header" : "table-row-handle";
          rowHandle.title =
            r === 0
              ? "Header row options (pinned)"
              : rows.length > 2
                ? "Click for options · Drag to reorder row"
                : "Row options";
          rowHandle.setAttribute("aria-label", `Row ${r + 1} options`);
          rowHandle.innerHTML = TABLE_ROW_GRIP_SVG;
          if (r === 0) {
            rowHandle.addEventListener("mousedown", (e) => {
              e.preventDefault();
              e.stopPropagation();
            });
            rowHandle.addEventListener("click", (e) => {
              e.preventDefault();
              e.stopPropagation();
              this.openTableRowMenu(block.id, 0, rowHandle);
            });
          } else {
            this.attachTableReorderHandleHandlers(
              rowHandle,
              "row",
              block.id,
              r,
              table,
              inner,
              wrap
            );
          }
          cell.appendChild(rowHandle);
        }

        const cellEditable = document.createElement("div");
        cellEditable.className = "table-cell-editable";
        cellEditable.contentEditable = this.readOnly ? "false" : "true";
        cellEditable.spellcheck = false;
        cellEditable.setAttribute("spellcheck", "false");
        cellEditable.dataset.row = String(r);
        cellEditable.dataset.col = String(c);
        cellEditable.dataset.placeholder = r === 0 ? `Col ${c + 1}` : "";
        cellEditable.innerHTML = inlineMarkdownToHtml(rows[r][c] || "", pageLookup);

        this.attachTableCellHandlers(cellEditable, block.id, r, c);
        cell.appendChild(cellEditable);

        const colResizer = document.createElement("div");
        colResizer.className = "table-col-resizer";
        colResizer.dataset.col = String(c);
        colResizer.title = "Drag to resize column · Double-click to auto-fit";
        this.attachTableColResizerHandlers(
          colResizer,
          block.id,
          c,
          wrap,
          inner,
          table,
          colEls,
          guideEl
        );
        cell.appendChild(colResizer);

        tr.appendChild(cell);
      }

      if (r === 0) {
        thead.appendChild(tr);
      } else {
        tbody.appendChild(tr);
      }
    }

    table.appendChild(thead);
    if (rows.length > 1) {
      table.appendChild(tbody);
    }

    // Delegated column hover: O(1) class toggle only when cursor crosses a column boundary.
    let hoveredCol = -1;
    const setHoveredCol = (nextCol) => {
      if (nextCol === hoveredCol) return;
      if (hoveredCol >= 0 && colHandles[hoveredCol]) {
        colHandles[hoveredCol].classList.remove("is-hover-visible");
      }
      hoveredCol = nextCol;
      if (hoveredCol >= 0 && colHandles[hoveredCol]) {
        colHandles[hoveredCol].classList.add("is-hover-visible");
      }
    };
    table.addEventListener("mouseover", (e) => {
      const cell = e.target.closest?.(".table-cell");
      if (!cell || !table.contains(cell)) {
        setHoveredCol(-1);
        return;
      }
      const col = Number(cell.dataset.col);
      setHoveredCol(Number.isInteger(col) && col >= 0 ? col : -1);
    });
    table.addEventListener("mouseleave", () => setHoveredCol(-1));

    inner.appendChild(table);
    inner.appendChild(guideEl);
    scroll.appendChild(inner);

    const addColBtn = document.createElement("button");
    addColBtn.type = "button";
    addColBtn.className = "table-expand-btn table-add-col-btn";
    addColBtn.title = "Click to add column · Drag to resize";
    addColBtn.setAttribute("aria-label", "Add column");
    addColBtn.textContent = "+";
    this.attachTableExpandButtonHandlers(addColBtn, block.id, "col");

    const addRowBtn = document.createElement("button");
    addRowBtn.type = "button";
    addRowBtn.className = "table-expand-btn table-add-row-btn";
    addRowBtn.title = "Click to add row · Drag to resize";
    addRowBtn.setAttribute("aria-label", "Add row");
    addRowBtn.textContent = "+";
    this.attachTableExpandButtonHandlers(addRowBtn, block.id, "row");

    const addBothBtn = document.createElement("button");
    addBothBtn.type = "button";
    addBothBtn.className = "table-expand-btn table-add-both-btn";
    addBothBtn.title = "Click to add row & column · Drag to resize";
    addBothBtn.setAttribute("aria-label", "Add row and column");
    addBothBtn.textContent = "+";
    this.attachTableExpandButtonHandlers(addBothBtn, block.id, "both");

    wrap.appendChild(scroll);
    wrap.appendChild(addColBtn);
    wrap.appendChild(addRowBtn);
    wrap.appendChild(addBothBtn);
    return wrap;
  },

  positionTableColGuide(innerEl, guideEl, colIdx) {
    const th = innerEl?.querySelector(`thead th[data-col="${colIdx}"]`);
    if (!th || !guideEl) return;
    const left = Math.round(th.getBoundingClientRect().right - innerEl.getBoundingClientRect().left) - 1;
    guideEl.style.left = `${left}px`;
  },

  attachTableColResizerHandlers(
    resizerEl,
    blockId,
    colIdx,
    wrapEl,
    innerEl,
    tableEl,
    colEls,
    guideEl
  ) {
    resizerEl.addEventListener("mouseenter", () => {
      if (!this.tableColResize?.started) {
        this.positionTableColGuide(innerEl, guideEl, colIdx);
        guideEl.classList.add("visible");
      }
    });
    resizerEl.addEventListener("mouseleave", () => {
      if (!this.tableColResize?.started) {
        guideEl.classList.remove("visible");
      }
    });
    resizerEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    resizerEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly?.()) return;
      this.closeTableMenu();
      this.closeBlockMenu();
      this.closeSlashMenu();
      this.linkAutocomplete.close();
      this.hideSelectionToolbar();
      this.cleanupTableColResize(false);

      this.syncAllEditableFromDom();
      const block = this.blocks.find((b) => b.id === blockId);
      if (!block || block.type !== "table") return;

      const ths = Array.from(tableEl.querySelectorAll("thead th"));
      const startWidths =
        ths.length === colEls.length
          ? ths.map((th) =>
              Math.max(TABLE_MIN_COL_WIDTH, Math.round(th.getBoundingClientRect().width))
            )
          : colEls.map((_, i) => block.col_widths?.[i] || TABLE_DEFAULT_COL_WIDTH);

      const origColWidths = Array.isArray(block.col_widths) ? block.col_widths.slice() : [];

      try {
        resizerEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }

      const scrollEl = wrapEl.querySelector?.(".block-table-scroll") || null;
      this.tableColResize = {
        blockId,
        colIdx,
        startX: e.clientX,
        startScrollLeft: scrollEl ? scrollEl.scrollLeft : 0,
        scrollEl,
        started: false,
        snapshotTaken: false,
        startWidths,
        currentWidths: startWidths.slice(),
        origColWidths,
        wrapEl,
        innerEl,
        tableEl,
        colEls,
        guideEl,
        captureEl: resizerEl,
        pointerId: e.pointerId,
      };
    });
    resizerEl.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly?.()) return;
      this.cleanupTableColResize(false);
      this.autoFitTableColumn(blockId, colIdx);
    });
  },

  handleTableColResizeMove(e) {
    const drag = this.tableColResize;
    if (!drag) return;

    const scrollDelta = drag.scrollEl ? drag.scrollEl.scrollLeft - drag.startScrollLeft : 0;
    const dx = e.clientX - drag.startX + scrollDelta;
    if (!drag.started) {
      if (Math.abs(dx) < 3) return;
      const block = this.blocks.find((b) => b.id === drag.blockId);
      if (!block || block.type !== "table") {
        this.cleanupTableColResize(false);
        return;
      }
      drag.beforeSnap = this.cloneBlockById(drag.blockId);
      drag.snapshotTaken = true;
      drag.started = true;
      drag.wrapEl.classList.add("has-col-widths");
      drag.tableEl.classList.add("has-col-widths");
      drag.startWidths.forEach((w, i) => {
        if (drag.colEls[i]) drag.colEls[i].style.width = `${w}px`;
      });
      const initTotal = drag.startWidths.reduce((s, w) => s + w, 0);
      drag.tableEl.style.width = `${initTotal + 2}px`;
      document.body.classList.add("is-resizing-table-col");
      drag.guideEl.classList.add("visible", "dragging");
    }

    const widths = redistributeColumnWidth(
      drag.startWidths,
      drag.colIdx,
      dx,
      TABLE_MIN_COL_WIDTH,
      TABLE_MAX_COL_WIDTH
    );
    drag.currentWidths = widths;
    for (let i = 0; i < widths.length; i++) {
      if (drag.colEls[i]) drag.colEls[i].style.width = `${widths[i]}px`;
    }
    const total = widths.reduce((s, w) => s + w, 0);
    drag.tableEl.style.width = `${total + 2}px`;

    const block = this.blocks.find((b) => b.id === drag.blockId);
    if (block && block.type === "table") {
      block.col_widths = drag.currentWidths.slice();
    }
    this.positionTableColGuide(drag.innerEl, drag.guideEl, drag.colIdx);
  },

  handleTableColResizeUp() {
    const drag = this.tableColResize;
    if (!drag) return;
    if (drag.started) {
      const ci = this.indexOfBlockId(drag.blockId);
      const block = ci !== -1 ? this.blocks[ci] : null;
      if (block && block.type === "table") {
        block.col_widths = drag.currentWidths.slice();
      }
      this.recordBlockSnapshotDiff(drag.beforeSnap, drag.blockId);
      this.cleanupTableColResize(false);
      this.onDirty();
    } else {
      this.cleanupTableColResize(false);
    }
  },

  cleanupTableColResize(revert = false) {
    const drag = this.tableColResize;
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
    if (drag.guideEl) {
      drag.guideEl.classList.remove("visible", "dragging");
    }
    document.body.classList.remove("is-resizing-table-col");

    const shouldRevert = revert && drag.started;
    const { blockId, origColWidths, snapshotTaken } = drag;
    this.tableColResize = null;

    if (shouldRevert) {
      const block = this.blocks.find((b) => b.id === blockId);
      if (block && block.type === "table") {
        block.col_widths = origColWidths.slice();
      }
      if (snapshotTaken && this.undoStack.length > 0) {
        this.undoStack.pop();
      }
      this.render();
    }
  },

  autoFitTableColumn(blockId, colIdx) {
    this.autoFitTableColumns(blockId, [colIdx]);
  },

  autoFitTableColumns(blockId, colIndices) {
    const uniqueCols = Array.from(new Set((colIndices || []).map(Number).filter((n) => Number.isInteger(n) && n >= 0))).sort((a, b) => a - b);
    if (!uniqueCols.length) return;
    this.syncAllEditableFromDom();
    const block = this.blocks.find((b) => b.id === blockId);
    if (!block || block.type !== "table") return;
    const norm = normalizeTableData(block.rows, block.alignments, block.col_widths);
    block.rows = norm.rows;
    block.alignments = norm.alignments;
    block.col_widths = norm.col_widths;

    const rowEl = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(blockId)}"]`);
    const tableEl = rowEl?.querySelector(".block-table");
    if (!tableEl) return;

    const ths = Array.from(tableEl.querySelectorAll("thead th"));
    const validCols = uniqueCols.filter((c) => c < ths.length);
    if (!validCols.length) return;

    const widths =
      block.col_widths.length === ths.length
        ? block.col_widths.slice()
        : ths.map((th) =>
            Math.max(TABLE_MIN_COL_WIDTH, Math.round(th.getBoundingClientRect().width))
          );

    const measurer = document.createElement("div");
    measurer.style.position = "fixed";
    measurer.style.left = "-9999px";
    measurer.style.top = "-9999px";
    measurer.style.visibility = "hidden";
    measurer.style.whiteSpace = "nowrap";
    measurer.style.fontSize = "13.5px";
    measurer.style.lineHeight = "1.5";
    measurer.style.fontFamily = "var(--font-sans)";
    measurer.style.padding = "6px 10px";
    measurer.style.boxSizing = "border-box";
    document.body.appendChild(measurer);

    for (const colIdx of validCols) {
      let maxWidth = 84;
      tableEl.querySelectorAll(`.table-cell-editable[data-col="${colIdx}"]`).forEach((cellEl) => {
        measurer.style.fontWeight = cellEl.closest("th") ? "600" : "400";
        const html = cellEl.innerHTML.trim();
        if (html) {
          measurer.innerHTML = html;
        } else {
          measurer.textContent = cellEl.dataset.placeholder || "";
        }
        const w = measurer.getBoundingClientRect().width;
        if (w > maxWidth) maxWidth = w;
      });
      widths[colIdx] = Math.max(84, Math.min(480, Math.ceil(maxWidth) + 6));
    }
    measurer.remove();

    this.withBlockUndo(blockId, () => {
      block.col_widths = widths;
    });
    this.clearTableSelection();
    this.render(blockId, { row: 0, col: validCols[0], atEnd: true });
    this.onDirty();
  },

  resetTableColumnWidths(blockId) {
    this.syncAllEditableFromDom();
    const ci = this.indexOfBlockId(blockId);
    const block = ci !== -1 ? this.blocks[ci] : null;
    if (!block || block.type !== "table" || !block.col_widths?.length) return;
    this.withBlockUndo(blockId, () => {
      block.col_widths = [];
    });
    this.render(blockId, { row: 0, col: 0, atEnd: false });
    this.onDirty();
  },

  attachTableExpandButtonHandlers(btn, blockId, mode) {
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly?.()) return;
      this.closeTableMenu();
      this.closeBlockMenu();
      this.closeSlashMenu();
      this.linkAutocomplete.close();
      this.hideSelectionToolbar();
      this.cleanupTableResizeDrag();

      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }

      this.tableResizeDrag = {
        blockId,
        mode,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        snapshotTaken: false,
        initialRows: 0,
        initialCols: 0,
        minRows: 1,
        minCols: 1,
        captureEl: btn,
        pointerId: e.pointerId,
      };
    });
  },

  getMinNonEmptyRowCount(block) {
    const rows = Array.isArray(block?.rows) ? block.rows : [];
    for (let r = rows.length - 1; r >= 1; r--) {
      if (Array.isArray(rows[r]) && rows[r].some((cell) => String(cell || "").trim() !== "")) {
        return r + 1;
      }
    }
    return 1;
  },

  getMinNonEmptyColCount(block) {
    const rows = Array.isArray(block?.rows) ? block.rows : [];
    const colCount = rows[0]?.length || 1;
    for (let c = colCount - 1; c >= 1; c--) {
      if (rows.some((row) => String(row?.[c] || "").trim() !== "")) {
        return c + 1;
      }
    }
    return 1;
  },

  handleTableResizeMove(e) {
    const drag = this.tableResizeDrag;
    if (!drag) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;

    if (!drag.started) {
      if (Math.hypot(dx, dy) < 6) return;
      this.syncAllEditableFromDom();
      const block = this.blocks.find((b) => b.id === drag.blockId);
      if (!block || block.type !== "table") {
        this.cleanupTableResizeDrag();
        return;
      }
      const norm = normalizeTableData(block.rows, block.alignments, block.col_widths);
      block.rows = norm.rows;
      block.alignments = norm.alignments;
      block.col_widths = norm.col_widths;

      drag.started = true;
      drag.initialRows = block.rows.length;
      drag.initialCols = block.rows[0].length;
      drag.minRows = Math.max(1, this.getMinNonEmptyRowCount(block));
      drag.minCols = Math.max(1, this.getMinNonEmptyColCount(block));
      document.body.classList.add("is-resizing-table");
    }

    const block = this.blocks.find((b) => b.id === drag.blockId);
    if (!block || block.type !== "table") {
      this.cleanupTableResizeDrag();
      return;
    }

    const curRows = block.rows.length;
    const curCols = block.rows[0]?.length || 1;
    const colDelta = Math.round(dx / TABLE_COL_DRAG_STEP_PX);
    const rowDelta = Math.round(dy / TABLE_ROW_DRAG_STEP_PX);

    const desiredCols =
      drag.mode === "row"
        ? curCols
        : Math.max(drag.minCols, Math.min(20, drag.initialCols + colDelta));
    const desiredRows =
      drag.mode === "col"
        ? curRows
        : Math.max(drag.minRows, Math.min(60, drag.initialRows + rowDelta));

    if (desiredCols === curCols && desiredRows === curRows) return;

    if (!drag.snapshotTaken) {
      drag.beforeSnap = this.cloneBlockById(drag.blockId);
      drag.snapshotTaken = true;
    }

    while (block.alignments.length < desiredCols) block.alignments.push("");
    if (block.alignments.length > desiredCols) block.alignments.length = desiredCols;

    if (Array.isArray(block.col_widths) && block.col_widths.length > 0) {
      while (block.col_widths.length < desiredCols) block.col_widths.push(TABLE_DEFAULT_COL_WIDTH);
      if (block.col_widths.length > desiredCols) block.col_widths.length = desiredCols;
    }

    for (const row of block.rows) {
      while (row.length < desiredCols) row.push("");
      if (row.length > desiredCols) row.length = desiredCols;
    }
    while (block.rows.length < desiredRows) {
      block.rows.push(Array(desiredCols).fill(""));
    }
    if (block.rows.length > desiredRows) {
      block.rows.length = desiredRows;
    }

    this.render();
    this.onDirty();
  },

  handleTableResizeUp() {
    const drag = this.tableResizeDrag;
    if (!drag) return;
    const { started, blockId, mode, beforeSnap } = drag;
    this.cleanupTableResizeDrag();

    if (started && beforeSnap) {
      this.recordBlockSnapshotDiff(beforeSnap, blockId);
    } else if (!started) {
      if (mode === "col") this.addTableColumn(blockId);
      else if (mode === "row") this.addTableRow(blockId);
      else if (mode === "both") this.addTableRowAndColumn(blockId);
    }
  },

  cleanupTableResizeDrag() {
    const drag = this.tableResizeDrag;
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
    document.body.classList.remove("is-resizing-table");
    this.tableResizeDrag = null;
  },

  _getNormTable(blockId) {
    this.syncAllEditableFromDom();
    const block = this.blocks[this.indexOfBlockId(blockId)];
    if (!block || block.type !== "table") return null;
    const norm = normalizeTableData(block.rows, block.alignments, block.col_widths);
    block.rows = norm.rows;
    block.alignments = norm.alignments;
    block.col_widths = norm.col_widths;
    return block;
  },

  addTableColumn(blockId, insertColIdx = null) {
    const block = this._getNormTable(blockId);
    if (!block) return;

    const colCount = block.rows[0].length;
    if (colCount >= 20) return;
    const at =
      insertColIdx === null
        ? colCount
        : Math.max(0, Math.min(colCount, Number(insertColIdx)));

    this.withBlockUndo(blockId, () => {
      block.alignments.splice(at, 0, "");
      if (block.col_widths.length > 0) {
        block.col_widths.splice(at, 0, TABLE_DEFAULT_COL_WIDTH);
      }
      for (const row of block.rows) {
        row.splice(at, 0, "");
      }
    });
    this.render(blockId, { row: 0, col: at, atEnd: false });
    this.onDirty();
  },

  addTableRow(blockId, insertRowIdx = null) {
    const block = this._getNormTable(blockId);
    if (!block) return;

    const colCount = block.rows[0].length;
    if (block.rows.length >= 60) return;
    const at =
      insertRowIdx === null
        ? block.rows.length
        : Math.max(1, Math.min(block.rows.length, Number(insertRowIdx)));

    this.withBlockUndo(blockId, () => {
      block.rows.splice(at, 0, Array(colCount).fill(""));
    });
    this.render(blockId, { row: at, col: 0, atEnd: false });
    this.onDirty();
  },

  addTableRowAndColumn(blockId) {
    const block = this._getNormTable(blockId);
    if (!block) return;

    if (block.rows[0].length >= 20 && block.rows.length >= 60) return;

    this.withBlockUndo(blockId, () => {
      if (block.rows[0].length < 20) {
        block.alignments.push("");
        if (block.col_widths.length > 0) {
          block.col_widths.push(TABLE_DEFAULT_COL_WIDTH);
        }
        for (const row of block.rows) {
          row.push("");
        }
      }
      if (block.rows.length < 60) {
        block.rows.push(Array(block.rows[0].length).fill(""));
      }
    });
    const newRow = block.rows.length - 1;
    const newCol = block.rows[0].length - 1;
    this.render(blockId, { row: newRow, col: newCol, atEnd: false });
    this.onDirty();
  },

  duplicateTableColumn(blockId, colIdx) {
    this.duplicateTableColumns(blockId, [colIdx]);
  },

  duplicateTableColumns(blockId, colIndices) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const colCount = block.rows[0]?.length || 0;
    const uniqueCols = Array.from(new Set((colIndices || []).map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < colCount))).sort((a, b) => b - a);
    if (!uniqueCols.length || colCount + uniqueCols.length > 20) return;

    this.withBlockUndo(blockId, () => {
      for (const c of uniqueCols) {
        block.alignments.splice(c + 1, 0, block.alignments[c] || "");
        if (block.col_widths.length > 0) {
          block.col_widths.splice(c + 1, 0, block.col_widths[c] || TABLE_DEFAULT_COL_WIDTH);
        }
        for (const row of block.rows) {
          row.splice(c + 1, 0, row[c] || "");
        }
      }
    });
    this.clearTableSelection();
    const firstOrig = uniqueCols[uniqueCols.length - 1];
    this.render(blockId, { row: 0, col: Math.min(firstOrig + 1, block.rows[0].length - 1), atEnd: false });
    this.onDirty();
  },

  deleteTableColumn(blockId, colIdx) {
    this.deleteTableColumns(blockId, [colIdx]);
  },

  deleteTableColumns(blockId, colIndices) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const colCount = block.rows[0]?.length || 0;
    const uniqueCols = Array.from(new Set((colIndices || []).map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < colCount))).sort((a, b) => b - a);
    if (!uniqueCols.length || colCount - uniqueCols.length < 1) return;

    // Delete right-to-left so earlier column indices never shift.
    this.withBlockUndo(blockId, () => {
      for (const c of uniqueCols) {
        block.alignments.splice(c, 1);
        if (block.col_widths.length > 0) {
          block.col_widths.splice(c, 1);
        }
        for (const row of block.rows) {
          row.splice(c, 1);
        }
      }
    });
    this.clearTableSelection();
    const minDeleted = uniqueCols[uniqueCols.length - 1];
    const nextCol = Math.max(0, Math.min(minDeleted, block.rows[0].length - 1));
    this.render(blockId, { row: 0, col: nextCol, atEnd: false });
    this.onDirty();
  },

  moveTableColumn(blockId, colIdx, delta) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const colCount = block.rows[0]?.length || 0;
    const nextIdx = colIdx + delta;
    if (colIdx < 0 || colIdx >= colCount || nextIdx < 0 || nextIdx >= colCount) return;

    this.withBlockUndo(blockId, () => {
      const [movedAlign] = block.alignments.splice(colIdx, 1);
      block.alignments.splice(nextIdx, 0, movedAlign);
      if (block.col_widths.length > 0) {
        const [movedWidth] = block.col_widths.splice(colIdx, 1);
        block.col_widths.splice(nextIdx, 0, movedWidth);
      }
      for (const row of block.rows) {
        const [movedCell] = row.splice(colIdx, 1);
        row.splice(nextIdx, 0, movedCell);
      }
    });
    this.render(blockId, { row: 0, col: nextIdx, atEnd: false });
    this.onDirty();
  },

  clearTableColumn(blockId, colIdx) {
    this.clearTableColumns(blockId, [colIdx]);
  },

  clearTableColumns(blockId, colIndices) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const colCount = block.rows[0]?.length || 0;
    const uniqueCols = Array.from(new Set((colIndices || []).map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < colCount))).sort((a, b) => a - b);
    if (!uniqueCols.length) return;
    const hasAny = block.rows.some((row) => uniqueCols.some((c) => String(row[c] || "") !== ""));
    if (!hasAny) return;

    this.withBlockUndo(blockId, () => {
      for (const row of block.rows) {
        for (const c of uniqueCols) {
          row[c] = "";
        }
      }
    });
    this.clearTableSelection();
    this.render(blockId, { row: 0, col: uniqueCols[0], atEnd: false });
    this.onDirty();
  },

  setTableColumnAlignment(blockId, colIdx, align) {
    this.setTableColumnsAlignment(blockId, [colIdx], align);
  },

  setTableColumnsAlignment(blockId, colIndices, align) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const uniqueCols = Array.from(new Set((colIndices || []).map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < block.alignments.length))).sort((a, b) => a - b);
    if (!uniqueCols.length) return;
    if (uniqueCols.every((c) => (block.alignments[c] || "") === (align || ""))) return;

    this.withBlockUndo(blockId, () => {
      for (const c of uniqueCols) {
        block.alignments[c] = align;
      }
    });
    this.clearTableSelection();
    this.render(blockId, { row: 0, col: uniqueCols[0], atEnd: true });
    this.onDirty();
  },

  reorderTableColumn(blockId, fromCol, toCol) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const res = reorderTableColumnData(block, fromCol, toCol);
    if (!res.changed) return;

    this.withBlockUndo(blockId, () => {
      block.rows = res.rows;
      block.alignments = res.alignments;
      block.col_widths = res.col_widths;
    });
    this.render(blockId, { row: 0, col: toCol, atEnd: false });
    this.onDirty();
  },

  reorderTableColumns(blockId, fromIndices, insertSlot) {
    const block = this._getNormTable(blockId);
    if (!block) return null;
    const res = reorderTableColumnsData(block, fromIndices, insertSlot);
    if (!res.changed) return null;

    this.withBlockUndo(blockId, () => {
      block.rows = res.rows;
      block.alignments = res.alignments;
      block.col_widths = res.col_widths;
    });
    this.render(null);
    this._lastFocusedBlockId = blockId;
    const rowEl =
      this._getMountedRow?.(blockId) ||
      this.containerEl?.querySelector?.(`.block-row[data-id="${blockId}"]`) ||
      null;
    const firstHandle =
      rowEl?.querySelector?.(`thead th[data-col="${res.newIndices[0]}"] .table-col-handle`) ||
      null;
    if (firstHandle) {
      this.applyTableSelection("col", blockId, res.newIndices, firstHandle, {
        anchorIndex: res.newIndices[0],
      });
    }
    this.onDirty();
    return res.newIndices;
  },

  reorderTableRow(blockId, fromRow, toRow) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const res = reorderTableBodyRowData(block, fromRow, toRow);
    if (!res.changed) return;

    this.withBlockUndo(blockId, () => {
      block.rows = res.rows;
      block.alignments = res.alignments;
      block.col_widths = res.col_widths;
    });
    this.render(blockId, { row: toRow, col: 0, atEnd: false });
    this.onDirty();
  },

  attachTableReorderHandleHandlers(handleEl, type, blockId, index, tableEl, innerEl, wrapEl) {
    handleEl.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    handleEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (this._guardReadOnly?.()) return;
      this.closeSlashMenu();
      this.linkAutocomplete.close();
      this.hideSelectionToolbar();
      this.cleanupTableReorderDrag();

      try {
        handleEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }

      const onLostCapture = () => {
        if (this.tableReorderDrag && this.tableReorderDrag.handleEl === handleEl) {
          this.cleanupTableReorderDrag();
        }
      };
      handleEl.addEventListener("lostpointercapture", onLostCapture);

      const curColSel =
        type === "col" &&
        this.activeTableSelection?.type === "col" &&
        this.activeTableSelection.blockId === blockId
          ? this.activeTableSelection
          : null;
      const clickedInMulti = Boolean(
        curColSel &&
          Array.isArray(curColSel.indices) &&
          curColSel.indices.length > 1 &&
          curColSel.indices.includes(index)
      );
      const fromIndices = clickedInMulti
        ? curColSel.indices.slice().sort((a, b) => a - b)
        : [index];
      const wasMenuOpen = !this.tableMenuEl.hidden;

      this.tableReorderDrag = {
        type,
        blockId,
        fromIdx: index,
        fromIndices,
        wasMultiSelected: clickedInMulti,
        wasMenuOpen,
        startX: e.clientX,
        startY: e.clientY,
        ctrlKey: Boolean(e.ctrlKey || e.metaKey),
        shiftKey: Boolean(e.shiftKey),
        started: false,
        insertSlot: null,
        handleEl,
        draggingHandleEls: [],
        onLostCapture,
        tableEl,
        innerEl,
        wrapEl,
        pointerId: e.pointerId,
        ghostEl: null,
        indicatorEl: null,
        originEls: [],
        wasMenuSame: clickedInMulti
          ? wasMenuOpen
          : wasMenuOpen &&
            this.activeTableSelection?.type === type &&
            this.activeTableSelection.blockId === blockId &&
            (this.activeTableSelection.indices?.length === 1
              ? this.activeTableSelection.indices[0] === index
              : this.activeTableSelection.index === index),
      };
    });
    // Preserve keyboard activation (Enter/Space emits click with detail === 0)
    handleEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.detail !== 0) return;
      if (this._guardReadOnly?.()) return;
      if (type === "col") this.openTableColumnMenu(blockId, index, handleEl);
      else this.openTableRowMenu(blockId, index, handleEl);
    });
  },

  _createTableReorderGhost(drag) {
    const ghost = document.createElement("div");
    ghost.className = `table-drag-ghost ${drag.type === "col" ? "is-col" : "is-row"}`;
    const tableEl = drag.tableEl;
    if (drag.type === "col") {
      if (Array.isArray(drag.fromIndices) && drag.fromIndices.length > 1) {
        ghost.style.width = "180px";
        const header = document.createElement("div");
        header.className = "table-drag-ghost-cell is-header";
        header.textContent = `${drag.fromIndices.length} columns`;
        ghost.appendChild(header);
        const shown = drag.fromIndices.slice(0, 4);
        shown.forEach((c) => {
          const ed = tableEl.querySelector(`thead th[data-col="${c}"] .table-cell-editable`);
          const item = document.createElement("div");
          item.className = "table-drag-ghost-cell";
          item.textContent = (ed?.textContent || "").trim() || `Col ${c + 1}`;
          ghost.appendChild(item);
        });
        if (drag.fromIndices.length > shown.length) {
          const more = document.createElement("div");
          more.className = "table-drag-ghost-cell";
          more.textContent = `+${drag.fromIndices.length - shown.length} more`;
          ghost.appendChild(more);
        }
      } else {
        const th = tableEl.querySelector(`thead th[data-col="${drag.fromIdx}"]`);
        const w = th ? Math.max(80, Math.min(260, Math.round(th.getBoundingClientRect().width))) : 140;
        ghost.style.width = `${w}px`;
        const cells = Array.from(
          tableEl.querySelectorAll(`th[data-col="${drag.fromIdx}"], td[data-col="${drag.fromIdx}"]`)
        ).slice(0, 6);
        cells.forEach((cell, i) => {
          const editable = cell.querySelector(".table-cell-editable");
          const item = document.createElement("div");
          item.className = i === 0 ? "table-drag-ghost-cell is-header" : "table-drag-ghost-cell";
          item.textContent = (editable?.textContent || "").trim() || (i === 0 ? `Col ${drag.fromIdx + 1}` : " ");
          ghost.appendChild(item);
        });
      }
    } else {
      const tr = tableEl.querySelectorAll("tr")[drag.fromIdx];
      const w = Math.max(160, Math.min(480, Math.round(tableEl.getBoundingClientRect().width)));
      ghost.style.width = `${w}px`;
      if (tr) {
        Array.from(tr.querySelectorAll(".table-cell-editable")).forEach((editable) => {
          const item = document.createElement("div");
          item.className = "table-drag-ghost-cell";
          item.textContent = (editable?.textContent || "").trim() || " ";
          ghost.appendChild(item);
        });
      }
    }
    document.body.appendChild(ghost);
    return ghost;
  },

  handleTableReorderMove(e) {
    const drag = this.tableReorderDrag;
    if (!drag) return;

    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.started) {
      if (Math.hypot(dx, dy) < 5) return;
      const block = this.blocks.find((b) => b.id === drag.blockId);
      if (!block || block.type !== "table") {
        this.cleanupTableReorderDrag();
        return;
      }
      const count = drag.type === "col" ? block.rows[0]?.length || 0 : block.rows.length;
      if (
        (drag.type === "col" && (count <= 1 || drag.fromIndices.length >= count)) ||
        (drag.type === "row" && count <= 2)
      ) {
        return;
      }
      this.closeTableMenu();
      this.closeBlockMenu();
      this.syncAllEditableFromDom();
      drag.started = true;
      document.body.classList.add("is-reordering-table");
      drag.handleEl?.classList.add("is-dragging-handle");
      drag.tableEl?.classList.add("is-table-reordering");

      if (drag.type === "col") {
        drag.originEls = [];
        drag.draggingHandleEls = [];
        for (const c of drag.fromIndices) {
          const cells = Array.from(
            drag.tableEl.querySelectorAll(`th[data-col="${c}"], td[data-col="${c}"]`)
          );
          cells.forEach((el) => {
            el.classList.add("table-col-drag-origin");
            drag.originEls.push(el);
          });
          const h = drag.tableEl.querySelector(`thead th[data-col="${c}"] .table-col-handle`);
          if (h) {
            h.classList.add("is-dragging-handle");
            drag.draggingHandleEls.push(h);
          }
        }
      } else {
        const tr = drag.tableEl.querySelectorAll("tr")[drag.fromIdx];
        if (tr) {
          drag.originEls = [tr];
          tr.classList.add("table-row-drag-origin");
        }
      }

      drag.ghostEl = this._createTableReorderGhost(drag);
      const indicator = document.createElement("div");
      indicator.className = `table-drop-indicator ${drag.type === "col" ? "is-col" : "is-row"}`;
      indicator.hidden = true;
      document.body.appendChild(indicator);
      drag.indicatorEl = indicator;
    }

    if (drag.ghostEl) {
      const gx = Math.max(8, Math.min(window.innerWidth - 140, e.clientX + 12));
      const gy = Math.max(8, Math.min(window.innerHeight - 44, e.clientY + 12));
      drag.ghostEl.style.left = `${gx}px`;
      drag.ghostEl.style.top = `${gy}px`;
    }

    const tableRect = drag.tableEl.getBoundingClientRect();
    const bounds = this._getTableDropBounds(drag, tableRect);
    const clipLeft = bounds.left;
    const clipRight = bounds.right;
    const clipTop = bounds.top;
    const clipBottom = bounds.bottom;
    const clampedWidth = Math.max(0, clipRight - clipLeft);
    const clampedHeight = Math.max(0, clipBottom - clipTop);

    if (!isPointerInsideTableDropZone(e.clientX, e.clientY, bounds, drag.type, 0)) {
      drag.insertSlot = null;
      if (drag.indicatorEl) drag.indicatorEl.hidden = true;
      drag.ghostEl?.classList.add("is-outside");
      return;
    }
    drag.ghostEl?.classList.remove("is-outside");

    if (drag.type === "col") {
      const ths = Array.from(drag.tableEl.querySelectorAll("thead th"));
      let bestSlot = 0;
      let lineX = tableRect.left;
      for (let i = 0; i < ths.length; i++) {
        const r = ths[i].getBoundingClientRect();
        const mid = r.left + r.width / 2;
        if (e.clientX < mid) {
          bestSlot = i;
          lineX = r.left;
          break;
        }
        bestSlot = i + 1;
        lineX = r.right;
      }
      const isValidMove =
        drag.fromIndices.length > 1
          ? computeMultiColDropOrder(drag.fromIndices, bestSlot, ths.length) !== null
          : computeTableDropTarget(drag.fromIdx, bestSlot, ths.length, 0) !== null;
      const validLine =
        isValidMove && clampedHeight > 0 && lineX >= clipLeft - 2 && lineX <= clipRight + 2;
      drag.insertSlot = validLine ? bestSlot : null;
      if (drag.indicatorEl) {
        if (!validLine) {
          drag.indicatorEl.hidden = true;
        } else {
          const clampedX = Math.max(clipLeft, Math.min(clipRight, lineX));
          drag.indicatorEl.hidden = false;
          drag.indicatorEl.style.left = `${Math.round(clampedX) - 1}px`;
          drag.indicatorEl.style.top = `${Math.round(clipTop)}px`;
          drag.indicatorEl.style.height = `${Math.round(clampedHeight)}px`;
          drag.indicatorEl.style.width = "3px";
        }
      }
    } else {
      // Body rows only: slot range is 1..allRows.length so header row 0 stays strictly pinned.
      const allRows = Array.from(drag.tableEl.querySelectorAll("tr"));
      let bestSlot = 1;
      let lineY = allRows[1] ? allRows[1].getBoundingClientRect().top : tableRect.bottom;
      for (let i = 1; i < allRows.length; i++) {
        const r = allRows[i].getBoundingClientRect();
        const mid = r.top + r.height / 2;
        if (e.clientY < mid) {
          bestSlot = i;
          lineY = r.top;
          break;
        }
        bestSlot = i + 1;
        lineY = r.bottom;
      }
      const toIdx = computeTableDropTarget(drag.fromIdx, bestSlot, allRows.length, 1);
      const validLine =
        toIdx !== null && clampedWidth > 0 && lineY >= clipTop - 2 && lineY <= clipBottom + 2;
      drag.insertSlot = validLine ? bestSlot : null;
      if (drag.indicatorEl) {
        if (!validLine) {
          drag.indicatorEl.hidden = true;
        } else {
          const clampedY = Math.max(clipTop, Math.min(clipBottom, lineY));
          drag.indicatorEl.hidden = false;
          drag.indicatorEl.style.left = `${Math.round(clipLeft)}px`;
          drag.indicatorEl.style.top = `${Math.round(clampedY) - 1}px`;
          drag.indicatorEl.style.width = `${Math.round(clampedWidth)}px`;
          drag.indicatorEl.style.height = "3px";
        }
      }
    }
  },

  _getTableDropBounds(drag, tableRectOverride = null) {
    const tableRect = tableRectOverride || drag.tableEl.getBoundingClientRect();
    let left = tableRect.left;
    let right = tableRect.right;
    let top = tableRect.top;
    let bottom = tableRect.bottom;
    const scrollEl = drag.wrapEl?.querySelector?.(".block-table-scroll") || null;
    if (scrollEl) {
      const sr = scrollEl.getBoundingClientRect();
      left = Math.max(left, sr.left);
      right = Math.min(right, sr.right);
      top = Math.max(top, sr.top);
      bottom = Math.min(bottom, sr.bottom);
    }
    const editorScrollEl = drag.wrapEl?.closest?.(".editor-scroll") || null;
    if (editorScrollEl) {
      const er = editorScrollEl.getBoundingClientRect();
      left = Math.max(left, er.left);
      right = Math.min(right, er.right);
      top = Math.max(top, er.top);
      bottom = Math.min(bottom, er.bottom);
    }
    return { left, right, top, bottom };
  },

  handleTableReorderUp(e) {
    const drag = this.tableReorderDrag;
    if (!drag) return;
    const {
      type,
      blockId,
      fromIdx,
      fromIndices,
      wasMultiSelected,
      wasMenuOpen,
      started,
      insertSlot,
      handleEl,
      tableEl,
      wasMenuSame,
      ctrlKey,
      shiftKey,
    } = drag;
    const isMultiCol = type === "col" && Array.isArray(fromIndices) && fromIndices.length > 1;
    const count =
      type === "col"
        ? tableEl.querySelectorAll("thead th").length
        : tableEl.querySelectorAll("tr").length;
    const blockStillExists = this.blocks.some((b) => b.id === blockId && b.type === "table");
    const pointerInside =
      e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
        ? isPointerInsideTableDropZone(e.clientX, e.clientY, this._getTableDropBounds(drag), type, 0)
        : true;
    const validDrop =
      started &&
      insertSlot !== null &&
      Boolean(tableEl?.isConnected) &&
      blockStillExists &&
      pointerInside;
    this.cleanupTableReorderDrag();

    if (!started) {
      if (type === "col") {
        const curSel =
          this.activeTableSelection?.type === "col" &&
          this.activeTableSelection.blockId === blockId
            ? this.activeTableSelection
            : null;
        if (ctrlKey && curSel) {
          const nextSet = new Set(curSel.indices || [curSel.index]);
          if (nextSet.has(fromIdx)) nextSet.delete(fromIdx);
          else nextSet.add(fromIdx);
          if (nextSet.size === 0) {
            this.closeTableMenu();
          } else {
            this.openTableColumnMenu(blockId, Array.from(nextSet), handleEl, { anchorIndex: fromIdx });
          }
        } else if (shiftKey && curSel) {
          const anchor = Number.isInteger(curSel.anchorIndex) ? curSel.anchorIndex : curSel.index;
          const lo = Math.min(anchor, fromIdx);
          const hi = Math.max(anchor, fromIdx);
          const range = [];
          for (let c = lo; c <= hi; c++) range.push(c);
          this.openTableColumnMenu(blockId, range, handleEl, { anchorIndex: anchor });
        } else if (wasMenuSame && !ctrlKey && !shiftKey) {
          this.closeTableMenu();
        } else if (wasMultiSelected && !wasMenuOpen && !ctrlKey && !shiftKey) {
          this.openTableColumnMenu(blockId, fromIndices, handleEl, { anchorIndex: fromIndices[0] });
        } else {
          this.openTableColumnMenu(blockId, [fromIdx], handleEl, { anchorIndex: fromIdx });
        }
      } else if (wasMenuSame) {
        this.closeTableMenu();
      } else {
        this.openTableRowMenu(blockId, fromIdx, handleEl);
      }
      return;
    }

    const restoreMultiCol = () => {
      if (!isMultiCol || !tableEl?.isConnected || !blockStillExists) return;
      const firstHandle =
        tableEl.querySelector(`thead th[data-col="${fromIndices[0]}"] .table-col-handle`) ||
        handleEl;
      if (firstHandle) {
        this.applyTableSelection("col", blockId, fromIndices, firstHandle, {
          anchorIndex: fromIndices[0],
        });
      }
    };

    if (!validDrop) {
      restoreMultiCol();
      return;
    }

    if (isMultiCol) {
      const moved = this.reorderTableColumns(blockId, fromIndices, insertSlot);
      if (!moved) restoreMultiCol();
      return;
    }

    const toIdx = computeTableDropTarget(fromIdx, insertSlot, count, type === "col" ? 0 : 1);
    if (toIdx !== null) {
      if (type === "col") this.reorderTableColumn(blockId, fromIdx, toIdx);
      else this.reorderTableRow(blockId, fromIdx, toIdx);
    }
  },

  cleanupTableReorderDrag() {
    const drag = this.tableReorderDrag;
    if (!drag) return;
    if (drag.handleEl && drag.onLostCapture) {
      drag.handleEl.removeEventListener("lostpointercapture", drag.onLostCapture);
    }
    if (drag.handleEl && drag.pointerId !== undefined) {
      try {
        if (drag.handleEl.hasPointerCapture?.(drag.pointerId)) {
          drag.handleEl.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Ignore capture release error
      }
    }
    drag.handleEl?.classList.remove("is-dragging-handle");
    drag.draggingHandleEls?.forEach((el) => el.classList.remove("is-dragging-handle"));
    drag.tableEl?.classList.remove("is-table-reordering");
    drag.originEls?.forEach((el) => {
      el.classList.remove("table-col-drag-origin", "table-row-drag-origin");
    });
    drag.ghostEl?.remove();
    drag.indicatorEl?.remove();
    document.body.classList.remove("is-reordering-table");
    this.tableReorderDrag = null;
  },

  duplicateTableRow(blockId, rowIdx) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    if (block.rows.length >= 60 || rowIdx < 0 || rowIdx >= block.rows.length) return;

    this.withBlockUndo(blockId, () => {
      const copy = block.rows[rowIdx].slice();
      block.rows.splice(rowIdx + 1, 0, copy);
    });
    this.render(blockId, { row: rowIdx + 1, col: 0, atEnd: false });
    this.onDirty();
  },

  moveTableRow(blockId, rowIdx, delta) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    const nextIdx = rowIdx + delta;
    if (rowIdx < 1 || nextIdx < 1 || nextIdx >= block.rows.length) return;

    this.withBlockUndo(blockId, () => {
      const [moved] = block.rows.splice(rowIdx, 1);
      block.rows.splice(nextIdx, 0, moved);
    });
    this.render(blockId, { row: nextIdx, col: 0, atEnd: false });
    this.onDirty();
  },

  deleteTableRow(blockId, rowIdx) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    if (rowIdx < 0 || rowIdx >= block.rows.length) return;

    let nextFocusRow = rowIdx;
    this.withBlockUndo(blockId, () => {
      if (rowIdx === 0) {
        block.rows[0] = block.rows[0].map(() => "");
        nextFocusRow = 0;
      } else {
        block.rows.splice(rowIdx, 1);
        nextFocusRow = Math.max(0, Math.min(rowIdx, block.rows.length - 1));
      }
    });
    this.render(blockId, { row: nextFocusRow, col: 0, atEnd: false });
    this.onDirty();
  },

  clearTableRow(blockId, rowIdx) {
    const block = this._getNormTable(blockId);
    if (!block) return;
    if (rowIdx < 0 || rowIdx >= block.rows.length) return;
    if (!block.rows[rowIdx].some((cell) => String(cell || "") !== "")) return;

    this.withBlockUndo(blockId, () => {
      block.rows[rowIdx] = block.rows[rowIdx].map(() => "");
    });
    this.render(blockId, { row: rowIdx, col: 0, atEnd: false });
    this.onDirty();
  },

  applyTableSelection(type, blockId, indexOrIndices, anchorEl, { anchorIndex = null } = {}) {
    this.clearTableSelection();
    const tableEl = anchorEl?.closest?.(".block-table");
    if (!tableEl) return;
    if (type === "row") {
      anchorEl.classList.add("is-active");
      const tr = anchorEl.closest("tr");
      if (tr) tr.classList.add("table-row-selected");
      this.activeTableSelection = {
        type,
        blockId,
        index: indexOrIndices,
        indices: [indexOrIndices],
        anchorIndex: indexOrIndices,
        anchorEl,
        anchorEls: [anchorEl],
        tableEl,
        selectedEls: tr ? [tr] : [],
      };
      return;
    }
    const rawList = Array.isArray(indexOrIndices) ? indexOrIndices : [indexOrIndices];
    const indices = Array.from(new Set(rawList.map(Number).filter((n) => Number.isInteger(n) && n >= 0))).sort((a, b) => a - b);
    if (!indices.length) return;
    const anchorEls = [];
    const selectedEls = [];
    for (const c of indices) {
      const h = tableEl.querySelector(`thead th[data-col="${c}"] .table-col-handle`);
      if (h) {
        h.classList.add("is-active");
        anchorEls.push(h);
      }
      const cells = Array.from(tableEl.querySelectorAll(`th[data-col="${c}"], td[data-col="${c}"]`));
      for (const cell of cells) {
        cell.classList.add("table-col-selected");
        selectedEls.push(cell);
      }
    }
    if (!anchorEls.length) {
      anchorEl.classList.add("is-active");
      anchorEls.push(anchorEl);
    }
    this.activeTableSelection = {
      type,
      blockId,
      index: indices[0],
      indices,
      anchorIndex: Number.isInteger(anchorIndex) ? anchorIndex : indices[0],
      anchorEl,
      anchorEls,
      tableEl,
      selectedEls,
    };
  },

  clearTableSelection() {
    if (!this.activeTableSelection) return;
    const { type, anchorEl, anchorEls, selectedEls } = this.activeTableSelection;
    if (Array.isArray(anchorEls)) {
      for (const el of anchorEls) el?.classList?.remove?.("is-active");
    } else {
      anchorEl?.classList?.remove?.("is-active");
    }
    const cls = type === "row" ? "table-row-selected" : "table-col-selected";
    for (const el of selectedEls || []) {
      el.classList.remove(cls);
    }
    this.activeTableSelection = null;
  },

  openTableColumnMenu(blockId, colOrCols, anchorEl, { anchorIndex = null } = {}) {
    if (this._guardReadOnly?.()) return;
    this.syncAllEditableFromDom();
    const block = this.blocks.find((b) => b.id === blockId);
    if (!block || block.type !== "table") return;
    const colCount = block.rows[0]?.length || 1;
    const rawList = Array.isArray(colOrCols) ? colOrCols : [colOrCols];
    const cols = Array.from(
      new Set(rawList.map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < colCount))
    ).sort((a, b) => a - b);
    if (!cols.length) return;
    const n = cols.length;
    const isMulti = n > 1;
    const firstAlign = block.alignments?.[cols[0]] || "";
    const curAlign = cols.every((c) => (block.alignments?.[c] || "") === firstAlign) ? firstAlign : "__mixed__";
    const hasCustomWidths = Array.isArray(block.col_widths) && block.col_widths.length > 0;
    this.applyTableSelection("col", blockId, cols, anchorEl, {
      anchorIndex: Number.isInteger(anchorIndex) ? anchorIndex : cols[0],
    });

    const actions = [
      {
        type: "align-strip",
        current: curAlign,
        options: [
          {
            value: "left",
            icon: "alignLeft",
            title: "Align left (Ctrl+L)",
            run: () => this.setTableColumnsAlignment(blockId, cols, "left"),
          },
          {
            value: "center",
            icon: "alignCenter",
            title: "Align center (Ctrl+E)",
            run: () => this.setTableColumnsAlignment(blockId, cols, "center"),
          },
          {
            value: "right",
            icon: "alignRight",
            title: "Align right (Ctrl+R)",
            run: () => this.setTableColumnsAlignment(blockId, cols, "right"),
          },
          {
            value: "",
            icon: "alignAuto",
            title: "Default alignment",
            run: () => this.setTableColumnsAlignment(blockId, cols, ""),
          },
        ],
      },
      { divider: true },
      ...(!isMulti
        ? [
            {
              label: "Insert left",
              icon: "insertLeft",
              run: () => this.addTableColumn(blockId, cols[0]),
              disabled: colCount >= 20,
            },
            {
              label: "Insert right",
              icon: "insertRight",
              run: () => this.addTableColumn(blockId, cols[0] + 1),
              disabled: colCount >= 20,
            },
          ]
        : []),
      {
        label: isMulti ? `Duplicate ${n} columns` : "Duplicate",
        icon: "duplicate",
        shortcut: "Ctrl+D",
        run: () => this.duplicateTableColumns(blockId, cols),
        disabled: colCount + n > 20,
      },
      { divider: true },
      {
        label: isMulti ? `Auto-fit ${n} columns` : "Auto-fit column",
        icon: "autoFit",
        run: () => this.autoFitTableColumns(blockId, cols),
      },
      ...(hasCustomWidths
        ? [
            {
              label: "Reset widths",
              icon: "resetWidth",
              run: () => this.resetTableColumnWidths(blockId),
            },
          ]
        : []),
      { divider: true },
      {
        label: isMulti ? `Clear ${n} columns` : "Clear contents",
        icon: "clear",
        run: () => this.clearTableColumns(blockId, cols),
      },
      {
        label: isMulti ? `Delete ${n} columns` : "Delete column",
        icon: "delete",
        danger: true,
        disabled: colCount - n < 1,
        run: () => this.deleteTableColumns(blockId, cols),
      },
    ];

    this.showTableMenu(actions, anchorEl, "col");
  },

  openTableRowMenu(blockId, rowIdx, anchorEl) {
    if (this._guardReadOnly?.()) return;
    if (
      !this.tableMenuEl.hidden &&
      this.activeTableSelection?.type === "row" &&
      this.activeTableSelection.blockId === blockId &&
      this.activeTableSelection.index === rowIdx
    ) {
      this.closeTableMenu();
      return;
    }
    this.syncAllEditableFromDom();
    const block = this.blocks.find((b) => b.id === blockId);
    if (!block || block.type !== "table") return;
    const rowCount = block.rows.length;
    this.applyTableSelection("row", blockId, rowIdx, anchorEl);

    const actions = [];
    if (rowIdx >= 1) {
      actions.push({
        label: "Insert above",
        icon: "insertAbove",
        run: () => this.addTableRow(blockId, rowIdx),
        disabled: rowCount >= 60,
      });
    }
    actions.push(
      {
        label: "Insert below",
        icon: "insertBelow",
        run: () => this.addTableRow(blockId, rowIdx + 1),
        disabled: rowCount >= 60,
      },
      {
        label: "Duplicate",
        icon: "duplicate",
        shortcut: "Ctrl+D",
        run: () => this.duplicateTableRow(blockId, rowIdx),
        disabled: rowCount >= 60,
      }
    );
    actions.push(
      { divider: true },
      {
        label: "Clear contents",
        icon: "clear",
        run: () => this.clearTableRow(blockId, rowIdx),
      }
    );
    if (rowIdx >= 1) {
      actions.push({
        label: "Delete row",
        icon: "delete",
        danger: true,
        run: () => this.deleteTableRow(blockId, rowIdx),
      });
    }

    this.showTableMenu(actions, anchorEl, "row");
  },

  showTableMenu(actions, anchorEl, placement = "col") {
    this.closeBlockMenu();
    this.closeSlashMenu();
    let alignStripAction = null;
    this.tableMenuEl.innerHTML = actions
      .map((a, i) => {
        if (a.type === "align-strip") {
          alignStripAction = a;
          const btns = a.options
            .map((opt, optIdx) => {
              const active = a.current === opt.value ? " is-active" : "";
              const svg = TABLE_MENU_ICONS[opt.icon] || "";
              const title = escapeHtml(opt.title);
              return `<button class="table-menu-align-btn${active}" data-align-idx="${optIdx}" type="button" title="${title}" aria-label="${title}" aria-pressed="${a.current === opt.value}">${svg}</button>`;
            })
            .join("");
          return `<div class="table-menu-align-row" role="group" aria-label="Column alignment">${btns}</div>`;
        }
        if (a.section) return `<div class="popover-section-label">${escapeHtml(a.section)}</div>`;
        if (a.divider) return `<div class="popover-divider"></div>`;
        const cls = a.danger ? "popover-item danger" : "popover-item";
        const iconHtml = a.icon ? `<span class="table-menu-icon">${TABLE_MENU_ICONS[a.icon] || ""}</span>` : "";
        const shortcutHtml = a.shortcut
          ? `<span class="table-menu-shortcut">${escapeHtml(a.shortcut)}</span>`
          : "";
        return `<button class="${cls}" data-idx="${i}" ${a.disabled ? "disabled" : ""} type="button" role="menuitem"><span class="table-menu-item-left">${iconHtml}<span>${escapeHtml(a.label)}</span></span>${shortcutHtml}</button>`;
      })
      .join("");

    this.tableMenuEl.hidden = false;
    const anchorRect = anchorEl.getBoundingClientRect();
    const popRect = this.tableMenuEl.getBoundingClientRect();
    let left;
    let top;
    if (placement === "row") {
      left = anchorRect.right + 6;
      if (left + popRect.width > window.innerWidth - 8) {
        left = anchorRect.left - popRect.width - 6;
      }
      left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, left));
      top = Math.max(8, Math.min(window.innerHeight - popRect.height - 8, anchorRect.top - 4));
    } else {
      left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, anchorRect.left));
      top = anchorRect.bottom + 6;
      if (top + popRect.height > window.innerHeight - 8) {
        top = anchorRect.top - popRect.height - 6;
      }
      top = Math.max(8, Math.min(window.innerHeight - popRect.height - 8, top));
    }
    this.tableMenuEl.style.left = `${left}px`;
    this.tableMenuEl.style.top = `${top}px`;

    this.tableMenuEl.querySelectorAll(".popover-item").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const item = actions[Number(btn.dataset.idx)];
        this.closeTableMenu();
        if (item?.run && !item.disabled) item.run();
      });
    });

    if (alignStripAction) {
      this.tableMenuEl.querySelectorAll(".table-menu-align-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const opt = alignStripAction.options[Number(btn.dataset.alignIdx)];
          this.closeTableMenu();
          if (opt?.run) opt.run();
        });
      });
    }
  },

  closeTableMenu() {
    this.clearTableSelection();
    if (!this.tableMenuEl) return;
    this.tableMenuEl.hidden = true;
    this.tableMenuEl.innerHTML = "";
  },

  attachTableCellHandlers(cellEl, blockId, rowIdx, colIdx) {
    let undoArmed = true;

    cellEl.addEventListener("click", (e) => {
      const mathSpan = e.target.closest(".sw-inline-math");
      if (mathSpan) {
        e.preventDefault();
        e.stopPropagation();
        if (this._guardReadOnly?.()) return;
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

    cellEl.addEventListener("cut", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
      }
    });

    cellEl.addEventListener("paste", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
        return;
      }
      const imgFile = extractClipboardImage(e.clipboardData);
      if (imgFile) {
        e.preventDefault();
        this.insertImageFromFile(imgFile, blockId);
        return;
      }
      e.preventDefault();
      const plain = e.clipboardData?.getData("text/plain") || "";
      if (!plain) return;

      const bi = this.indexOfBlockId(blockId);
      const b = bi !== -1 ? this.blocks[bi] : null;
      const isTableEmpty =
        b &&
        b.type === "table" &&
        b.rows.every((r) => r.every((c) => String(c || "").trim() === ""));
      const parsedTable = isTableEmpty ? tryParseMarkdownTable(plain.trim()) : null;
      if (parsedTable) {
        this.withBlockUndo(blockId, () => {
          const norm = normalizeTableData(parsedTable.rows, parsedTable.alignments);
          b.rows = norm.rows;
          b.alignments = norm.alignments;
        });
        this.render(blockId, { row: 0, col: 0, atEnd: false });
        this.onDirty();
        return;
      }

      insertPastedInlineMarkdown(cellEl, plain, this.getPageLookup());
      cellEl.dataset.nonCoalesce = "1";
      cellEl.dispatchEvent(new Event("input", { bubbles: true }));
    });

    let tableComposing = false;
    let tableComposeBefore = null;
    let tableComposePendingMarks = null;
    cellEl.addEventListener("beforeinput", (e) => {
      if (this.readOnly) {
        e.preventDefault();
        this._guardReadOnly?.();
        return;
      }
      if (e.isComposing || tableComposing) return;
      this._handlePendingMarksBeforeInput?.(cellEl, blockId, e);
    });
    cellEl.addEventListener("compositionstart", () => {
      if (this.readOnly) {
        this._guardReadOnly?.();
        return;
      }
      if (this._pendingInlineMarks?.editable === cellEl) {
        tableComposePendingMarks = {
          marks: { ...this._pendingInlineMarks.marks },
          startOffset: getCaretOffsetInText(cellEl),
        };
        this._pendingInlineMarks = null;
      } else {
        tableComposePendingMarks = null;
      }
      tableComposing = true;
      this._isComposing = true;
      this._composingBlockId = blockId;
      this.resetTypingUndoGroup();
      const idx = this.indexOfBlockId(blockId);
      const r = Number(cellEl.dataset.row);
      const c = Number(cellEl.dataset.col);
      tableComposeBefore = idx !== -1 ? this.blocks[idx]?.rows?.[r]?.[c] ?? "" : "";
    });
    cellEl.addEventListener("compositionend", (e) => {
      tableComposing = false;
      this._isComposing = false;
      this._composingBlockId = null;
      const pendingMarks = tableComposePendingMarks;
      tableComposePendingMarks = null;
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;
      const r = Number(cellEl.dataset.row);
      const c = Number(cellEl.dataset.col);
      const prevCell = tableComposeBefore !== null ? tableComposeBefore : this.blocks[idx]?.rows?.[r]?.[c] ?? "";
      tableComposeBefore = null;
      if (pendingMarks && typeof e?.data === "string" && e.data.length > 0) {
        const endOffset = pendingMarks.startOffset + e.data.length;
        const committedRange = createRangeAtCharOffsets(
          cellEl,
          pendingMarks.startOffset,
          endOffset
        );
        if (committedRange) {
          this._applyingPendingMarks = true;
          try {
            this._applyTargetMarksToRange(cellEl, committedRange, pendingMarks.marks);
          } finally {
            this._applyingPendingMarks = false;
          }
        }
      }
      this.syncEditableElToBlock(cellEl, idx);
      const nextCell = this.blocks[idx]?.rows?.[r]?.[c] ?? "";
      this.recordTableCellUndo(blockId, r, c, prevCell, nextCell, { coalesce: false });
      this.onDirty("auto", { blockId, structural: false, headingChanged: false });
      this.syncFormatBarState();
    });

    cellEl.addEventListener("input", (e) => {
      if (this.readOnly) {
        e.preventDefault?.();
        this._guardReadOnly?.();
        return;
      }
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;

      if (e?.isComposing || tableComposing) {
        this.syncEditableElToBlock(cellEl, idx);
        return;
      }

      const r = Number(cellEl.dataset.row);
      const c = Number(cellEl.dataset.col);
      const prevCell = this.blocks[idx]?.rows?.[r]?.[c] ?? "";
      const nonCoalesce = cellEl.dataset.nonCoalesce === "1";
      delete cellEl.dataset.nonCoalesce;
      tryAutoFormatInline(cellEl);
      this.syncEditableElToBlock(cellEl, idx);
      const nextCell = this.blocks[idx]?.rows?.[r]?.[c] ?? "";
      this.recordTableCellUndo(blockId, r, c, prevCell, nextCell, { coalesce: !nonCoalesce });
      this.linkAutocomplete.inspectCaret(cellEl);
      this.onDirty("auto", { blockId, structural: false, headingChanged: false });
    });

    cellEl.addEventListener("focus", () => {
      cellEl.spellcheck = true;
      cellEl.setAttribute("spellcheck", "true");
    });

    cellEl.addEventListener("blur", (e) => {
      this.resetTypingUndoGroup();
      const isWindowBlur =
        !e?.relatedTarget &&
        (document.activeElement === cellEl ||
          (typeof document.hasFocus === "function" && !document.hasFocus()));
      if (!isWindowBlur && this._pendingInlineMarks?.editable === cellEl) {
        this._clearPendingInlineMarks({ syncBar: true });
      }
      const wasComposing = tableComposing;
      tableComposing = false;
      tableComposeBefore = null;
      tableComposePendingMarks = null;
      if (this._composingBlockId === blockId) {
        this._isComposing = false;
        this._composingBlockId = null;
      }
      cellEl.spellcheck = false;
      cellEl.setAttribute("spellcheck", "false");
      if (this.isRendering || !cellEl.isConnected) return;
      const idx = this.indexOfBlockId(blockId);
      if (idx === -1 || this.blocks[idx]?.type !== "table") return;
      const rawMd = domToInlineMarkdown(cellEl);
      this.syncEditableElToBlock(cellEl, idx);
      if (isWindowBlur && !wasComposing) {
        // Keep the live cell DOM and caret untouched across window switches so trailing
        // spaces and pending inline formatting survive until the next real blur.
        return;
      }
      const nextHtml = inlineMarkdownToHtml(rawMd, this.getPageLookup());
      if (isEditableHtmlUnchanged(cellEl, nextHtml)) {
        return;
      }
      cellEl.innerHTML = nextHtml;
      hydrateMathElements(cellEl);
    });

    cellEl.addEventListener("keydown", (e) => {
      if (this.readOnly) {
        const mod = e.ctrlKey || e.metaKey;
        const k = String(e.key || "").toLowerCase();
        const isEditMod = mod && !e.altKey && (k === "b" || k === "i" || k === "e" || k === "v" || k === "x" || k === "z" || k === "y" || k === "d" || (e.shiftKey && k === "x"));
        const isEditBare = !mod && !e.altKey && (e.key === "Backspace" || e.key === "Delete" || e.key === "Enter" || (e.key && e.key.length === 1 && e.key !== " "));
        if (isEditMod || isEditBare) {
          e.preventDefault();
          this._guardReadOnly?.();
        }
        return;
      }
      if (e.isComposing || e.keyCode === 229 || tableComposing) return;
      if (this.linkAutocomplete.handleKeyDown(e)) return;

      const idx = this.indexOfBlockId(blockId);
      if (idx === -1) return;
      const block = this.blocks[idx];
      if (!block || block.type !== "table") return;

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        this.toggleInlineTag("STRONG");
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        this.toggleInlineTag("EM");
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "x") {
        e.preventDefault();
        this.toggleInlineTag("DEL");
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
        // When a column is selected, Ctrl+E aligns center instead of toggling inline code.
        if (!this.tableMenuEl.hidden && this.activeTableSelection?.type === "col") {
          return;
        }
        e.preventDefault();
        this.toggleInlineTag("CODE");
        return;
      }

      const rowCount = block.rows.length;
      const colCount = block.rows[0]?.length || 1;

      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        this.syncAllEditableFromDom();
        if (e.shiftKey) {
          if (colIdx > 0) {
            this.focusTableCell(blockId, rowIdx, colIdx - 1, true);
          } else if (rowIdx > 0) {
            this.focusTableCell(blockId, rowIdx - 1, colCount - 1, true);
          }
          return;
        }
        if (colIdx + 1 < colCount) {
          this.focusTableCell(blockId, rowIdx, colIdx + 1, false);
        } else if (rowIdx + 1 < rowCount) {
          this.focusTableCell(blockId, rowIdx + 1, 0, false);
        } else {
          this.addTableRow(blockId);
        }
        return;
      }

      if (e.key === "Enter") {
        if (this._pendingInlineMarks?.editable === cellEl) {
          this._clearPendingInlineMarks({ syncBar: true });
        }
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          this.insertParagraphAfter(idx);
          return;
        }
        if (e.shiftKey) {
          return;
        }
        e.preventDefault();
        this.syncAllEditableFromDom();
        if (rowIdx + 1 < rowCount) {
          this.focusTableCell(blockId, rowIdx + 1, colIdx, false);
          return;
        }
        const curRowHasText = block.rows[rowIdx]?.some((c) => String(c || "").trim() !== "");
        if (rowCount === 1 || curRowHasText) {
          this.addTableRow(blockId);
        } else {
          const next = this.findNextVisibleBlock(idx);
          if (next) {
            this.focusBlock(next.id, "start");
          } else {
            this.insertParagraphAfter(idx);
          }
        }
        return;
      }

      if (e.key === "Backspace") {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          if (
            range.startContainer.nodeType === Node.TEXT_NODE &&
            range.startOffset === 0 &&
            range.startContainer.previousSibling?.classList?.contains("page-link")
          ) {
            e.preventDefault();
            this.withBlockUndo(blockId, () => {
              range.startContainer.previousSibling.remove();
              this.syncEditableElToBlock(cellEl, idx);
            });
            this.onDirty();
            return;
          }
          if (range.startContainer === cellEl && range.startOffset > 0) {
            const prevChild = cellEl.childNodes[range.startOffset - 1];
            if (prevChild?.classList?.contains("page-link")) {
              e.preventDefault();
              this.withBlockUndo(blockId, () => {
                prevChild.remove();
                this.syncEditableElToBlock(cellEl, idx);
              });
              this.onDirty();
              return;
            }
          }
        }

        const offset = getCaretOffsetInText(cellEl);
        if (offset === 0 && sel?.isCollapsed && rowIdx === 0 && colIdx === 0) {
          this.syncAllEditableFromDom();
          const allEmpty = block.rows.every((r) =>
            r.every((c) => String(c || "").trim() === "")
          );
          if (allEmpty) {
            e.preventDefault();
            this.withBlockUndo(block.id, () => {
              this.blocks[idx] = { id: block.id, type: "paragraph", content: "" };
            });
            this.render(block.id, "start");
            this.onDirty();
            return;
          }
        }
      }

      const isMultiLine =
        (cellEl.textContent || "").includes("\n") || Boolean(cellEl.querySelector("br"));

      if (e.key === "ArrowUp" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!isMultiLine || getCaretOffsetInText(cellEl) === 0) {
          e.preventDefault();
          if (rowIdx > 0) {
            this.focusTableCell(blockId, rowIdx - 1, colIdx, false);
          } else {
            const prev = this.findPreviousVisibleBlock(idx);
            if (prev) this.focusBlock(prev.id, "end");
          }
        }
      } else if (e.key === "ArrowDown" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!isMultiLine || getCaretOffsetInText(cellEl) >= getTotalTextLength(cellEl)) {
          e.preventDefault();
          if (rowIdx + 1 < rowCount) {
            this.focusTableCell(blockId, rowIdx + 1, colIdx, false);
          } else {
            const next = this.findNextVisibleBlock(idx);
            if (next) this.focusBlock(next.id, "start");
          }
        }
      }
    });
  },
};
