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

const ROOT = path.resolve(import.meta.dirname, "../..");
const editorCss = fs.readFileSync(path.join(ROOT, "ui/styles/editor.css"), "utf8");
const tableJs = fs.readFileSync(path.join(ROOT, "ui/editor/table.js"), "utf8");

test("Hints: Read Mode hides all typing hints without collapsing line height", () => {
  // Empty block and table cell hints switch to zero-width space instead of display:none or content:"".
  assert.match(
    editorCss,
    /\.blocks-container\.is-read-mode\s+\.block-editable:empty::before,\s*\.blocks-container\.is-read-mode\s+\.table-cell-editable:empty::before\s*\{\s*content:\s*"\\200B";\s*\}/
  );

  // Input/textarea hints in Read Mode use transparent color (preserving layout).
  for (const sel of [
    ".code-textarea::placeholder",
    ".math-textarea::placeholder",
    ".block-image-caption::placeholder",
    ".fm-value-input::placeholder",
    ".fm-chip-add-input::placeholder",
    ".inline-ai-input::placeholder",
    "#raw-textarea.is-read-mode::placeholder",
  ]) {
    assert.ok(editorCss.includes(sel), `Expected Read Mode placeholder rule for ${sel}`);
  }
  assert.match(editorCss, /color:\s*transparent;\s*-webkit-text-fill-color:\s*transparent;/);

  // Card empty hints use visibility: hidden instead of display: none.
  assert.match(
    editorCss,
    /\.blocks-container\.is-read-mode\s+\.math-card-placeholder,\s*\.blocks-container\.is-read-mode\s+\.mermaid-live-empty,\s*\.blocks-container\.is-read-mode\s+\.math-live-empty\s*\{\s*visibility:\s*hidden;\s*\}/
  );
});

test("Hints: while editing, long paragraph hint appears only when focused or note is empty", () => {
  assert.match(
    editorCss,
    /\.block-row:not\(\.block-heading\):not\(\.block-bullet-list\):not\(\.block-numbered-list\):not\(\.block-todo\):not\(\.block-quote\):not\(:only-child\)\s*>\s*\.block-main\s*>\s*\.block-editable:empty:not\(:focus\)::before\s*\{\s*content:\s*"\\200B";\s*\}/
  );
  // Table header hint measurement remains intact.
  assert.match(tableJs, /cellEditable\.dataset\.placeholder\s*=\s*r\s*===\s*0\s*\?\s*`Col \$\{c \+ 1\}`\s*:\s*""/);
  assert.match(tableJs, /measurer\.textContent\s*=\s*cellEl\.dataset\.placeholder\s*\|\|\s*""/);
});
