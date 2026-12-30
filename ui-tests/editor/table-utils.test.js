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

import test from "node:test";
import assert from "node:assert/strict";

import {
  TABLE_DEFAULT_COL_WIDTH,
  TABLE_MAX_COL_WIDTH,
  TABLE_MIN_COL_WIDTH,
  computeTableDropTarget,
  isPointerInsideTableDropZone,
  normalizeTableData,
  parseDelimiterRow,
  redistributeColumnWidth,
  reorderTableBodyRowData,
  reorderTableColumnData,
  splitPipeRow,
  tryParseMarkdownTable,
  tryParseSinglePipeHeaderTrigger,
  unescapeTableCell,
} from "../../ui/editor/table-utils.js";

test("splitPipeRow and unescapeTableCell preserve escaped pipes, backtick pipes, and <br> outside code", () => {
  assert.equal(unescapeTableCell("a\\|b<br>c"), "a|b\nc");
  const cells = splitPipeRow("| `a|b` | x\\|y<br>z | plain |");
  assert.deepEqual(cells, ["`a|b`", "x|y\nz", "plain"]);
  assert.equal(splitPipeRow("not a pipe row"), null);
});

test("parseDelimiterRow parses alignments and rejects invalid rows", () => {
  assert.deepEqual(parseDelimiterRow("| :--- | :---: | ---: | --- |"), [
    "left",
    "center",
    "right",
    "",
  ]);
  assert.equal(parseDelimiterRow("| :--- | text |"), null);
  assert.equal(parseDelimiterRow("---"), null);
});

test("tryParseMarkdownTable and tryParseSinglePipeHeaderTrigger parse valid markdown tables", () => {
  const md = [
    "| Name | Role |",
    "| :--- | ---: |",
    "| Alice | Admin |",
    "| Bob | User |",
  ].join("\n");
  const parsed = tryParseMarkdownTable(md);
  assert.deepEqual(parsed, {
    alignments: ["left", "right"],
    rows: [
      ["Name", "Role"],
      ["Alice", "Admin"],
      ["Bob", "User"],
    ],
  });
  assert.equal(tryParseMarkdownTable("| A | B |\n| --- |"), null);

  assert.deepEqual(tryParseSinglePipeHeaderTrigger("| Col 1 | Col 2 |"), [
    "Col 1",
    "Col 2",
  ]);
  assert.equal(tryParseSinglePipeHeaderTrigger("| OnlyOne |"), null);
});

test("normalizeTableData pads ragged rows and clamps column widths", () => {
  const norm = normalizeTableData(
    [["H1", "H2"], ["C1"]],
    ["center"],
    [20, 1200]
  );
  assert.deepEqual(norm.alignments, ["center", ""]);
  assert.deepEqual(norm.col_widths, [TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH]);
  assert.deepEqual(norm.rows, [
    ["H1", "H2"],
    ["C1", ""],
  ]);

  const defaultNorm = normalizeTableData([["A", "B"]], [], [0, 180]);
  assert.deepEqual(defaultNorm.col_widths, [TABLE_DEFAULT_COL_WIDTH, 180]);
});

test("redistributeColumnWidth clamps target width and preserves total adjacent width", () => {
  const widths = [160, 160, 160];
  const grown = redistributeColumnWidth(widths, 0, 40, 64, 900);
  assert.deepEqual(grown, [200, 120, 160]);

  const clamped = redistributeColumnWidth(widths, 0, -200, 64, 900);
  assert.deepEqual(clamped, [64, 256, 160]);
});

test("QA-08: normalizeTableData handles 150,000 rows iteratively without RangeError", () => {
  const largeRows = Array.from({ length: 150000 }, () => ["x"]);
  const norm = normalizeTableData(largeRows, [], []);
  assert.equal(norm.rows.length, 150000);
  assert.equal(norm.alignments.length, 1);
  assert.equal(norm.rows[149999][0], "x");
});

test("computeTableDropTarget handles no-op adjacent slots, forward/backward moves, and minIdx", () => {
  assert.equal(computeTableDropTarget(1, 1, 4, 0), null);
  assert.equal(computeTableDropTarget(1, 2, 4, 0), null);
  assert.equal(computeTableDropTarget(0, 3, 4, 0), 2);
  assert.equal(computeTableDropTarget(3, 1, 4, 0), 1);
  assert.equal(computeTableDropTarget(2, 0, 4, 1), 1);
  assert.equal(computeTableDropTarget(0, 2, 4, 1), null);
});

test("reorderTableColumnData atomically reorders cells, alignments, and custom widths", () => {
  const input = {
    rows: [
      ["A", "B", "C"],
      ["a1", "b1", "c1"],
      ["a2", "b2", "c2"],
    ],
    alignments: ["left", "center", "right"],
    col_widths: [120, 240, 180],
  };

  const moved = reorderTableColumnData(input, 0, 2);
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.alignments, ["center", "right", "left"]);
  assert.deepEqual(moved.col_widths, [240, 180, 120]);
  assert.deepEqual(moved.rows, [
    ["B", "C", "A"],
    ["b1", "c1", "a1"],
    ["b2", "c2", "a2"],
  ]);

  const noWidths = reorderTableColumnData(
    { rows: [["X", "Y"], ["1", "2"]], alignments: ["", "right"], col_widths: [] },
    1,
    0
  );
  assert.equal(noWidths.changed, true);
  assert.deepEqual(noWidths.alignments, ["right", ""]);
  assert.deepEqual(noWidths.col_widths, []);
  assert.deepEqual(noWidths.rows, [["Y", "X"], ["2", "1"]]);

  const same = reorderTableColumnData(input, 1, 1);
  assert.equal(same.changed, false);
});

test("reorderTableBodyRowData reorders body rows and keeps header row 0 pinned", () => {
  const input = {
    rows: [
      ["Header A", "Header B"],
      ["Row 1", "v1"],
      ["Row 2", "v2"],
      ["Row 3", "v3"],
    ],
    alignments: ["left", "right"],
    col_widths: [150, 200],
  };

  const moved = reorderTableBodyRowData(input, 1, 3);
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.rows, [
    ["Header A", "Header B"],
    ["Row 2", "v2"],
    ["Row 3", "v3"],
    ["Row 1", "v1"],
  ]);
  assert.deepEqual(moved.alignments, ["left", "right"]);
  assert.deepEqual(moved.col_widths, [150, 200]);

  assert.equal(reorderTableBodyRowData(input, 0, 2).changed, false);
  assert.equal(reorderTableBodyRowData(input, 2, 0).changed, false);
  assert.equal(reorderTableBodyRowData(input, 2, 2).changed, false);
});

test("isPointerInsideTableDropZone enforces strict clipped table bounds on all edges", () => {
  const bounds = { left: 260, right: 860, top: 180, bottom: 420 };

  // Inside and exact edges are valid.
  assert.equal(isPointerInsideTableDropZone(400, 260, bounds, "col"), true);
  assert.equal(isPointerInsideTableDropZone(260, 180, bounds, "col"), true);
  assert.equal(isPointerInsideTableDropZone(860, 420, bounds, "col"), true);
  assert.equal(isPointerInsideTableDropZone(260, 180, bounds, "row"), true);
  assert.equal(isPointerInsideTableDropZone(860, 420, bounds, "row"), true);

  // QA repro: releasing in the sidebar at (120, 45) must cancel.
  assert.equal(isPointerInsideTableDropZone(120, 45, bounds, "col"), false);

  // Strict 0px default margin: 1, 20, 24, and 25 px outside every edge must cancel for col and row.
  for (const offset of [1, 20, 24, 25]) {
    for (const dragType of ["col", "row"]) {
      assert.equal(isPointerInsideTableDropZone(bounds.left - offset, 260, bounds, dragType), false);
      assert.equal(isPointerInsideTableDropZone(bounds.right + offset, 260, bounds, dragType), false);
      assert.equal(isPointerInsideTableDropZone(400, bounds.top - offset, bounds, dragType), false);
      assert.equal(isPointerInsideTableDropZone(400, bounds.bottom + offset, bounds, dragType), false);
    }
  }

  // Horizontally scrolled clipped table bounds reject drops past the visible scroll clip.
  const clipped = { left: 260, right: 620, top: 180, bottom: 420 };
  assert.equal(isPointerInsideTableDropZone(620, 260, clipped, "col", 0), true);
  assert.equal(isPointerInsideTableDropZone(621, 260, clipped, "col", 0), false);
  assert.equal(isPointerInsideTableDropZone(259, 260, clipped, "col", 0), false);

  // Invalid or collapsed bounds fail closed.
  assert.equal(isPointerInsideTableDropZone(400, 260, { left: 260, right: 260, top: 180, bottom: 420 }, "col"), false);
  assert.equal(isPointerInsideTableDropZone(Number.NaN, 260, bounds, "col"), false);
  assert.equal(isPointerInsideTableDropZone(400, 260, null, "col"), false);
});

test("P0: tryParseMarkdownTable preserves body rows wider than header without truncating extra cells", () => {
  const md = "| A | B |\n| --- | --- |\n| 1 | 2 | KEEP CELL |";
  const parsed = tryParseMarkdownTable(md);
  assert.ok(parsed);
  assert.deepEqual(parsed.alignments, ["", "", ""]);
  assert.deepEqual(parsed.rows, [
    ["A", "B", ""],
    ["1", "2", "KEEP CELL"],
  ]);
  const norm = normalizeTableData(parsed.rows, parsed.alignments);
  assert.deepEqual(norm.rows[1], ["1", "2", "KEEP CELL"]);
});
