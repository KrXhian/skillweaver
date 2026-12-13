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
  normalizeTableData,
  parseDelimiterRow,
  redistributeColumnWidth,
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
