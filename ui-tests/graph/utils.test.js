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
  QuadTreeNode,
  blendColors,
  normalizeNodeId,
  orderedPairKey,
  parseColorRgb,
  parseSwg1Buffer,
  topLevelFolder,
} from "../../ui/graph/utils.js";

test("topLevelFolder, normalizeNodeId, and orderedPairKey normalize graph keys", () => {
  assert.equal(topLevelFolder("04 - Architecture/Sub/Doc.md"), "04 - Architecture");
  assert.equal(topLevelFolder(""), "");
  assert.equal(normalizeNodeId("Folder\\Note.md"), "folder/note.md");
  assert.equal(orderedPairKey("b", "a"), "a\0b");
  assert.equal(orderedPairKey("a", "b"), "a\0b");
});

test("parseColorRgb and blendColors parse hex and rgb strings", () => {
  assert.deepEqual(parseColorRgb("#34d399"), { r: 52, g: 211, b: 153 });
  assert.deepEqual(parseColorRgb("#fff"), { r: 255, g: 255, b: 255 });
  assert.equal(blendColors("#000000", "#ffffff", 0.5), "rgb(128, 128, 128)");
});

test("QuadTreeNode inserts multiple nodes and accumulates center of mass", () => {
  const qt = new QuadTreeNode(-50, -50, 100);
  qt.insert({ x: -10, y: -10 });
  qt.insert({ x: 30, y: 10 });
  assert.equal(qt.mass, 2);
  assert.equal(qt.comX, 10);
  assert.equal(qt.comY, 0);
});

test("parseSwg1Buffer decodes SWG1 binary buffer header, edge triples, and positions", () => {
  const header = { edge_triple_count: 3, pos_count: 4, note_count: 2 };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const pad = (4 - ((8 + headerBytes.length) & 3)) & 3;
  const totalBytes = 8 + headerBytes.length + pad + 3 * 4 + 4 * 4;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint8(0, 0x53);
  view.setUint8(1, 0x57);
  view.setUint8(2, 0x47);
  view.setUint8(3, 0x31);
  view.setUint32(4, headerBytes.length, true);
  new Uint8Array(buf, 8, headerBytes.length).set(headerBytes);
  const off = 8 + headerBytes.length + pad;
  new Int32Array(buf, off, 3).set([0, 1, 2]);
  new Float32Array(buf, off + 12, 4).set([1.5, -2.5, 3.0, 4.0]);

  const parsed = parseSwg1Buffer(buf);
  assert.equal(parsed.note_count, 2);
  assert.deepEqual(Array.from(parsed.edge_triples), [0, 1, 2]);
  assert.deepEqual(Array.from(parsed.positions), [1.5, -2.5, 3.0, 4.0]);
  assert.notEqual(parsed.edge_triples.buffer, buf);
  assert.notEqual(parsed.positions.buffer, buf);
  assert.notEqual(parsed.edge_triples.buffer, parsed.positions.buffer);
  assert.equal(parseSwg1Buffer(new ArrayBuffer(4)), null);
});
