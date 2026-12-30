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
import fs from "node:fs";
import test from "node:test";
import { graphRenderer2dMethods, wrapCanvasText } from "../../ui/graph/renderer-2d.js";

test("Item 5: wrapCanvasText wraps long messages within width limit", () => {
  const ctx = { measureText: (s) => ({ width: s.length * 7 }) };
  const msg = "This note has no links yet. Type @@ to link it to another note.";
  const lines = wrapCanvasText(ctx, msg, 228); // 260 - 32
  assert.ok(lines.length >= 2, "Expected multi-line wrap at 260px side panel width");
  for (const line of lines) {
    assert.ok(ctx.measureText(line).width <= 228, `Line overflowed 228px: ${line}`);
  }
  assert.equal(lines.join(" "), msg);
});

test("Item 5: empty-links wording differs for This note vs Whole vault and stays clear of node and zoom controls", () => {
  const calls = [];
  const ctx = {
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    fillRect() {},
    measureText: (s) => ({ width: s.length * 7 }),
    fillText(text, x, y) { calls.push({ text, x, y }); },
    beginPath() {},
    arc() {},
    fill() {},
    stroke() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    roundRect() {},
  };

  const makeMockGraph = (localMode) => ({
    ...graphRenderer2dMethods,
    width: 260,
    height: 360,
    dpr: 1,
    camera: { x: 0, y: 0, zoom: 1 },
    localMode,
    displayMode: "side",
    nodes: [{ id: "a.md", x: 0, y: 0, label: "Solo Note", folder: "" }],
    rawNodes: [{ id: "a.md" }],
    edges: [],
    edgeCount: 0,
    _loadInFlight: false,
    ensure2dContext: () => ctx,
    ensureGlRenderer: () => null,
    getCurrentFile: () => "a.md",
    findNodeById: () => null,
    getThemeColors: () => ({
      timeKey: "morning",
      isLight: true,
      accent: "#2474a6",
      incomingEdge: "#3d754a",
      strongEdge: "#2474a6",
      mediumEdge: "#2474a6",
      textMuted: "#4f6878",
      graphGrid: "transparent",
      nodeStroke: "#fff",
      ghostColor: "#8a4a6b",
      folderPalette: ["#2474a6"],
    }),
    getNodeRadius: () => 10,
    isCurrentNode: () => true,
  });

  // Check local mode wording
  calls.length = 0;
  try {
    makeMockGraph(true).draw();
  } catch {
    // Remaining graph node rendering needs full canvas/DOM APIs; we only inspect the empty-links hint drawn first
  }
  const localMsg = calls.map((c) => c.text).join(" ");
  assert.equal(localMsg, "This note has no links yet. Type @@ to link it to another note.");
  assert.ok(calls.length >= 2, "Local hint should wrap onto multiple lines at 260px");
  for (const c of calls) {
    assert.ok(ctx.measureText(c.text).width <= 260 - 32, `Overflowed: ${c.text}`);
    assert.ok(c.y + 17 <= 360 - 68, `Should stay above zoom buttons: y=${c.y}`);
  }

  // Check whole vault wording
  calls.length = 0;
  try {
    makeMockGraph(false).draw();
  } catch {
    // Same as above
  }
  const wholeMsg = calls.map((c) => c.text).join(" ");
  assert.equal(wholeMsg, "Your notes are not linked yet. Type @@ in a note to link to another one.");

  // Confirm renderer-2d source wraps empty-state messages too
  const src = fs.readFileSync(new URL("../../ui/graph/renderer-2d.js", import.meta.url), "utf8");
  assert.match(src, /const lines = wrapCanvasText\(ctx, emptyText, maxWidth\)/);
});
