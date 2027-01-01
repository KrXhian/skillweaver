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
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const MAX_LINES = {
  "ui/editor.js": 5824,
  "ui/app.js": 3757,
  "ui/graph/renderer-2d.js": 226,
};

function countLines(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  if (!text) return 0;
  return text.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

test("large frontend modules do not grow past post-split line ceilings", () => {
  for (const [rel, max] of Object.entries(MAX_LINES)) {
    const actual = countLines(path.join(repoRoot, rel));
    assert.ok(
      actual <= max,
      `${rel} grew to ${actual} lines (ceiling ${max}). Put new code in a focused module under ui/editor/, ui/app/, or ui/graph/.`
    );
  }
});
