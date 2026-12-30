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

import assert from "node:assert/strict";
import test from "node:test";
import {
  TABLE_MAX_COL_WIDTH,
  TABLE_MIN_COL_WIDTH,
  redistributeColumnWidth,
} from "../../ui/editor/table-utils.js";

test("F10: dragging left shrinks column even when next column is at max width", () => {
  const out = redistributeColumnWidth([300, 900], 0, -150, TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH);
  assert.deepEqual(out, [150, 900]);
});

test("F10: dragging right widens column even when next column is at min width", () => {
  const out = redistributeColumnWidth([300, 64], 0, 150, TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH);
  assert.deepEqual(out, [450, 64]);
});

test("F10: normal redistribution and last column resize remain intact", () => {
  assert.deepEqual(
    redistributeColumnWidth([300, 300], 0, 50, TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH),
    [350, 250]
  );
  assert.deepEqual(
    redistributeColumnWidth([300, 300], 1, 100, TABLE_MIN_COL_WIDTH, TABLE_MAX_COL_WIDTH),
    [300, 400]
  );
});
