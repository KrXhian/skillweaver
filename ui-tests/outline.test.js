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
import { extractOutlineEntries, getTickWidthPx, stripMarkdownForOutline } from "../ui/outline.js";

test("stripMarkdownForOutline strips inline formatting, wikilinks, and block IDs cleanly", () => {
  assert.equal(stripMarkdownForOutline("**Intro** to [[Folder/Target|Rust]] ^blk-1"), "Intro to Rust");
  assert.equal(stripMarkdownForOutline("[[Notes/Architecture#Overview]] `api`"), "Architecture api");
  assert.equal(stripMarkdownForOutline("[Docs](https://example.com) ==note=="), "Docs note");
});

test("extractOutlineEntries tracks nested depths, collapsed parents, and tick widths", () => {
  const blocks = [
    { id: "h1", type: "heading", level: 1, content: "Section One" },
    { id: "p1", type: "paragraph", content: "Body under section one" },
    { id: "h2", type: "heading", level: 2, content: "Child A" },
    { id: "h3", type: "heading", level: 3, content: "Grandchild" },
    { id: "h4", type: "heading", level: 2, content: "Child B" },
    { id: "h5", type: "heading", level: 1, content: "" },
  ];

  const collapsed = new Set(["h2"]);
  const entries = extractOutlineEntries(blocks, collapsed);
  assert.equal(entries.length, 5);

  assert.equal(entries[0].text, "Section One");
  assert.equal(entries[0].depth, 0);
  assert.equal(entries[0].hasChildren, true);
  assert.equal(entries[0].hiddenByParent, false);

  assert.equal(entries[1].id, "h2");
  assert.equal(entries[1].depth, 1);
  assert.equal(entries[1].collapsed, true);
  assert.equal(entries[1].hiddenByParent, false);

  assert.equal(entries[2].id, "h3");
  assert.equal(entries[2].depth, 2);
  assert.equal(entries[2].hiddenByParent, true);

  assert.equal(entries[3].id, "h4");
  assert.equal(entries[3].depth, 1);
  assert.equal(entries[3].hiddenByParent, false);

  assert.equal(entries[4].text, "Untitled section");
  assert.equal(entries[4].depth, 0);

  // H1..H5 depth levels (0..4) map to 5 strictly decreasing tick widths
  assert.equal(getTickWidthPx(0), 22);
  assert.equal(getTickWidthPx(1), 18);
  assert.equal(getTickWidthPx(2), 14);
  assert.equal(getTickWidthPx(3), 10);
  assert.equal(getTickWidthPx(4), 7);
  assert.equal(getTickWidthPx(5), 7);
});
