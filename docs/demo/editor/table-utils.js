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
  containsUnescapedPipe,
  findClosingBackticks,
  replaceBrOutsideCode,
} from "./helpers.js";

export const TABLE_COL_DRAG_STEP_PX = 80;
export const TABLE_ROW_DRAG_STEP_PX = 34;
export const TABLE_MIN_COL_WIDTH = 64;
export const TABLE_MAX_COL_WIDTH = 900;
export const TABLE_DEFAULT_COL_WIDTH = 160;

export function redistributeColumnWidth(startWidths, colIdx, dx, minW, maxW) {
  const widths = startWidths.slice();
  if (colIdx < 0 || colIdx >= widths.length) return widths;
  const next = Math.max(minW, Math.min(maxW, Math.round(startWidths[colIdx] + dx)));
  const neighbor = colIdx + 1;
  if (neighbor >= widths.length) {
    widths[colIdx] = next;
    return widths;
  }
  const delta = next - startWidths[colIdx];
  const other = Math.max(minW, Math.min(maxW, startWidths[neighbor] - delta));
  widths[colIdx] = next;
  widths[neighbor] = other;
  return widths;
}

export function createEmptyTableBlock(id, cols = 3, rows = 2) {
  const c = Math.min(12, Math.max(1, Number(cols) || 3));
  const r = Math.min(30, Math.max(1, Number(rows) || 2));
  return {
    id,
    type: "table",
    alignments: Array(c).fill(""),
    col_widths: [],
    rows: Array.from({ length: r }, () => Array(c).fill("")),
  };
}

export function normalizeTableData(rawRows, rawAlignments = [], rawColWidths = []) {
  const safeRows = Array.isArray(rawRows) && rawRows.length ? rawRows : [["", "", ""], ["", "", ""]];
  let colCount = Math.max(1, Array.isArray(rawAlignments) ? rawAlignments.length : 0);
  for (let i = 0; i < safeRows.length; i++) {
    const r = safeRows[i];
    if (Array.isArray(r) && r.length > colCount) {
      colCount = r.length;
    }
  }
  const alignments = Array.from({ length: colCount }, (_, c) => {
    const a = rawAlignments?.[c];
    return a === "left" || a === "center" || a === "right" ? a : "";
  });
  const col_widths =
    Array.isArray(rawColWidths) && rawColWidths.length > 0
      ? Array.from({ length: colCount }, (_, c) => {
          const n = Number(rawColWidths[c]);
          if (!Number.isFinite(n) || n <= 0) return TABLE_DEFAULT_COL_WIDTH;
          return Math.min(TABLE_MAX_COL_WIDTH, Math.max(TABLE_MIN_COL_WIDTH, Math.round(n)));
        })
      : [];
  const rows = safeRows.map((r) =>
    Array.from({ length: colCount }, (_, c) => String(r?.[c] ?? ""))
  );
  return { alignments, col_widths, rows };
}

export function unescapeTableCell(raw) {
  const unescaped = String(raw || "").trim().replace(/\\\|/g, "|");
  return replaceBrOutsideCode(unescaped);
}

export function splitPipeRow(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !containsUnescapedPipe(trimmed)) return null;

  let inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  if (inner.endsWith("|")) {
    let backslashes = 0;
    for (let k = inner.length - 2; k >= 0 && inner[k] === "\\"; k--) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) {
      inner = inner.slice(0, -1);
    }
  }

  const cells = [];
  let start = 0;
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      i += 2;
      continue;
    }
    if (inner[i] === "`") {
      const tStart = i;
      while (i < inner.length && inner[i] === "`") i += 1;
      const closeEnd = findClosingBackticks(inner, i, i - tStart);
      if (closeEnd !== -1) i = closeEnd;
      continue;
    }
    if (inner[i] === "[" && inner[i + 1] === "[") {
      const closeRel = inner.indexOf("]]", i + 2);
      if (closeRel !== -1) {
        i = closeRel + 2;
        continue;
      }
    }
    if (inner[i] === "|") {
      cells.push(unescapeTableCell(inner.slice(start, i)));
      start = i + 1;
    }
    i += 1;
  }
  cells.push(unescapeTableCell(inner.slice(start)));
  return cells.length ? cells : null;
}

export function parseDelimiterRow(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.includes("|")) return null;
  let inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  if (!inner.trim()) return null;

  const alignments = [];
  for (const part of inner.split("|")) {
    const cell = part.trim();
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : left ? "left" : right ? "right" : "");
  }
  return alignments.length ? alignments : null;
}

export function tryParseMarkdownTable(text) {
  const lines = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim() !== "");
  if (lines.length < 2) return null;

  const headers = splitPipeRow(lines[0]);
  const alignments = parseDelimiterRow(lines[1]);
  if (!headers || !alignments || headers.length !== alignments.length) return null;

  const bodyRows = [];
  let colCount = Math.max(headers.length, alignments.length);
  for (let i = 2; i < lines.length; i++) {
    const row = splitPipeRow(lines[i]);
    if (!row) return null;
    if (row.length > colCount) colCount = row.length;
    bodyRows.push(row);
  }

  const padRow = (r) => Array.from({ length: colCount }, (_, c) => r[c] ?? "");
  const paddedAlignments = Array.from({ length: colCount }, (_, c) => alignments[c] ?? "");
  return {
    alignments: paddedAlignments,
    rows: [padRow(headers), ...bodyRows.map(padRow)],
  };
}

export function tryParseSinglePipeHeaderTrigger(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed.startsWith("|")) return null;
  if (parseDelimiterRow(trimmed)) return null;
  const cells = splitPipeRow(trimmed);
  if (!cells || cells.length < 2) return null;
  return cells;
}

export function serializeTableFallbackText(block) {
  const rows = Array.isArray(block?.rows) ? block.rows : [];
  return rows.map((r) => (Array.isArray(r) ? r.join(" | ") : "")).join("\n");
}

/**
 * Computes the final target index for a drag reorder given the origin index and insertion gap slot.
 * Returns null when dropping onto the item's own surrounding slots (no-op).
 */
export function computeTableDropTarget(fromIdx, insertSlot, count, minIdx = 0) {
  if (!Number.isInteger(fromIdx) || !Number.isInteger(insertSlot)) return null;
  if (fromIdx < minIdx || fromIdx >= count) return null;
  const clampedSlot = Math.max(minIdx, Math.min(count, insertSlot));
  if (clampedSlot === fromIdx || clampedSlot === fromIdx + 1) return null;
  const target = clampedSlot > fromIdx ? clampedSlot - 1 : clampedSlot;
  return target >= minIdx && target < count && target !== fromIdx ? target : null;
}

/**
 * Atomically reorders a table column across all rows, alignments, and custom widths.
 */
export function reorderTableColumnData(data, fromCol, toCol) {
  const norm = normalizeTableData(data?.rows, data?.alignments, data?.col_widths);
  const colCount = norm.rows[0]?.length || 0;
  if (
    fromCol === toCol ||
    fromCol < 0 ||
    fromCol >= colCount ||
    toCol < 0 ||
    toCol >= colCount
  ) {
    return { changed: false, ...norm };
  }
  const alignments = norm.alignments.slice();
  const [movedAlign] = alignments.splice(fromCol, 1);
  alignments.splice(toCol, 0, movedAlign);

  const col_widths = norm.col_widths.slice();
  if (col_widths.length === colCount) {
    const [movedWidth] = col_widths.splice(fromCol, 1);
    col_widths.splice(toCol, 0, movedWidth);
  }

  const rows = norm.rows.map((r) => {
    const copy = r.slice();
    const [movedCell] = copy.splice(fromCol, 1);
    copy.splice(toCol, 0, movedCell);
    return copy;
  });

  return { changed: true, rows, alignments, col_widths };
}

/**
 * Computes the column permutation and new selected indices when moving one or more columns
 * to an insertion gap slot. Returns null when the move is invalid or a no-op.
 */
export function computeMultiColDropOrder(fromIndices, insertSlot, colCount) {
  if (!Number.isInteger(colCount) || colCount <= 1 || !Number.isInteger(insertSlot)) return null;
  const raw = Array.isArray(fromIndices) ? fromIndices : [fromIndices];
  const selected = Array.from(
    new Set(raw.map(Number).filter((c) => Number.isInteger(c) && c >= 0 && c < colCount))
  ).sort((a, b) => a - b);
  if (!selected.length || selected.length >= colCount) return null;

  const slot = Math.max(0, Math.min(colCount, insertSlot));
  const selectedSet = new Set(selected);
  const remaining = [];
  let insertAt = 0;
  for (let c = 0; c < colCount; c++) {
    if (selectedSet.has(c)) continue;
    if (c < slot) insertAt += 1;
    remaining.push(c);
  }
  const order = [...remaining.slice(0, insertAt), ...selected, ...remaining.slice(insertAt)];
  if (order.every((origIdx, i) => origIdx === i)) return null;
  const newIndices = selected.map((_, k) => insertAt + k);
  return { order, insertAt, newIndices };
}

/**
 * Atomically reorders one or more table columns across all rows, alignments, and custom widths.
 */
export function reorderTableColumnsData(data, fromIndices, insertSlot) {
  const norm = normalizeTableData(data?.rows, data?.alignments, data?.col_widths);
  const colCount = norm.rows[0]?.length || 0;
  const plan = computeMultiColDropOrder(fromIndices, insertSlot, colCount);
  if (!plan) return { changed: false, newIndices: [], ...norm };

  const alignments = plan.order.map((c) => norm.alignments[c]);
  const col_widths =
    norm.col_widths.length === colCount ? plan.order.map((c) => norm.col_widths[c]) : [];
  const rows = norm.rows.map((r) => plan.order.map((c) => r[c]));
  return { changed: true, newIndices: plan.newIndices, rows, alignments, col_widths };
}

/**
 * Atomically reorders a table body row (row index >= 1). Header row 0 stays strictly pinned.
 */
export function reorderTableBodyRowData(data, fromRow, toRow) {
  const norm = normalizeTableData(data?.rows, data?.alignments, data?.col_widths);
  const rowCount = norm.rows.length;
  if (
    fromRow === toRow ||
    fromRow < 1 ||
    fromRow >= rowCount ||
    toRow < 1 ||
    toRow >= rowCount
  ) {
    return { changed: false, ...norm };
  }
  const rows = norm.rows.slice();
  const [moved] = rows.splice(fromRow, 1);
  rows.splice(toRow, 0, moved);
  return { changed: true, rows, alignments: norm.alignments, col_widths: norm.col_widths };
}

/**
 * Returns true when a pointer position is inside the table's active drop zone.
 * Releases outside cancel the reorder instead of committing a stale nearest slot.
 */
export function isPointerInsideTableDropZone(
  clientX,
  clientY,
  bounds,
  dragType = "col",
  marginPx = 0
) {
  if (!bounds) return false;
  const { left, right, top, bottom } = bounds;
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    !Number.isFinite(left) ||
    !Number.isFinite(right) ||
    !Number.isFinite(top) ||
    !Number.isFinite(bottom) ||
    right <= left ||
    bottom <= top
  ) {
    return false;
  }
  const margin = Number.isFinite(marginPx) && marginPx >= 0 ? marginPx : 0;
  const topMargin = dragType === "row" ? 0 : margin;
  return (
    clientX >= left - margin &&
    clientX <= right + margin &&
    clientY >= top - topMargin &&
    clientY <= bottom + margin
  );
}
