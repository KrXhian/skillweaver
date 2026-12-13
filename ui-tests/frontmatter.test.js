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
  addFrontmatterProperty,
  extractFrontmatterBody,
  hasFrontmatterSyntax,
  parseFrontmatterEntries,
  patchFrontmatterProperty,
  removeFrontmatterProperty,
} from "../ui/frontmatter.js";

const PAPER_FM = [
  "---",
  "",
  "workspace: Skillweaver Documentation",
  "version: v1.2.0",
  "maintainer: Frobbly Foundation",
  "license: Apache-2.0",
  "storage: Plain Markdown (.md)",
  "---",
].join("\n");

test("extractFrontmatterBody and parseFrontmatterEntries handle Paper.md and typed scalars", () => {
  assert.equal(hasFrontmatterSyntax(PAPER_FM), true);
  assert.equal(hasFrontmatterSyntax("not frontmatter"), false);

  const paperEntries = parseFrontmatterEntries(PAPER_FM);
  assert.equal(paperEntries.length, 5);
  assert.deepEqual(
    paperEntries.map((e) => [e.key, e.type, e.value]),
    [
      ["workspace", "text", "Skillweaver Documentation"],
      ["version", "text", "v1.2.0"],
      ["maintainer", "text", "Frobbly Foundation"],
      ["license", "text", "Apache-2.0"],
      ["storage", "text", "Plain Markdown (.md)"],
    ]
  );

  const rich = [
    "---",
    "# top comment",
    'title: "Quoted: Title" # keep inline',
    "draft: true",
    "retries: 42",
    "published: 2026-12-08",
    "tags: [rust, tauri, markdown]",
    "authors:",
    "  - Alice",
    "  - Bob",
    "meta:",
    "  nested: value",
    "...",
  ].join("\n");

  const entries = parseFrontmatterEntries(rich);
  assert.equal(entries.length, 7);
  assert.equal(entries[0].type, "text");
  assert.equal(entries[0].value, "Quoted: Title");
  assert.equal(entries[0].quoteStyle, '"');
  assert.equal(entries[0].inlineComment, " # keep inline");
  assert.equal(entries[1].type, "boolean");
  assert.equal(entries[1].value, true);
  assert.equal(entries[2].type, "number");
  assert.equal(entries[2].value, 42);
  assert.equal(entries[3].type, "date");
  assert.equal(entries[3].value, "2026-12-08");
  assert.equal(entries[4].type, "list");
  assert.deepEqual(entries[4].items, ["rust", "tauri", "markdown"]);
  assert.equal(entries[4].listStyle, "inline");
  assert.equal(entries[5].type, "list");
  assert.deepEqual(entries[5].items, ["Alice", "Bob"]);
  assert.equal(entries[5].listStyle, "block");
  assert.equal(entries[6].complex, true);
  assert.equal(entries[6].type, "complex");

  const extracted = extractFrontmatterBody(rich);
  assert.equal(extracted.closeDelim, "...");
});

test("patchFrontmatterProperty preserves comments, blank lines, quotes, and delimiters byte-for-byte", () => {
  const original = [
    "---",
    "",
    "# Keep this comment verbatim",
    'title: "Hello World" # inline comment',
    "version: v1.2.0",
    "published: false",
    "tags: [alpha, beta]",
    "authors:",
    "  - Alice",
    "  - Bob",
    "...",
  ].join("\r\n");

  const p1 = patchFrontmatterProperty(original, 1, "version", "v1.5.4", "text");
  assert.equal(
    p1,
    [
      "---",
      "",
      "# Keep this comment verbatim",
      'title: "Hello World" # inline comment',
      "version: v1.5.4",
      "published: false",
      "tags: [alpha, beta]",
      "authors:",
      "  - Alice",
      "  - Bob",
      "...",
    ].join("\r\n")
  );

  const p2 = patchFrontmatterProperty(p1, 0, "heading", "New: Title", "text");
  assert.ok(p2.includes('heading: "New: Title" # inline comment'));

  const p3 = patchFrontmatterProperty(p2, 2, "published", true, "boolean");
  assert.ok(p3.includes("published: true"));

  const p4 = patchFrontmatterProperty(p3, 3, "tags", ["alpha", "gamma"], "list");
  assert.ok(p4.includes("tags: [alpha, gamma]"));

  const p5 = patchFrontmatterProperty(p4, 4, "authors", ["Alice", "Charlie"], "list");
  assert.ok(p5.includes("authors:\r\n  - Alice\r\n  - Charlie\r\n..."));
});

test("addFrontmatterProperty and removeFrontmatterProperty mutate only targeted lines", () => {
  const withAdded = addFrontmatterProperty(PAPER_FM, "status", "published");
  assert.equal(
    withAdded,
    [
      "---",
      "",
      "workspace: Skillweaver Documentation",
      "version: v1.2.0",
      "maintainer: Frobbly Foundation",
      "license: Apache-2.0",
      "storage: Plain Markdown (.md)",
      "status: published",
      "---",
    ].join("\n")
  );

  const removed = removeFrontmatterProperty(withAdded, 1);
  assert.equal(
    removed,
    [
      "---",
      "",
      "workspace: Skillweaver Documentation",
      "maintainer: Frobbly Foundation",
      "license: Apache-2.0",
      "storage: Plain Markdown (.md)",
      "status: published",
      "---",
    ].join("\n")
  );

  assert.equal(addFrontmatterProperty("", "title", "New Note"), "---\ntitle: New Note\n---");
});

test("QA-02: parseFrontmatterEntries and patchFrontmatterProperty preserve escaped Windows paths and intentional escapes", () => {
  const winYaml = [
    "---",
    "# keep comment",
    'path: "C:\\\\new"',
    'deep: "C:\\\\temp\\\\readme\\\\new"',
    "keep_other: untouched",
    "---",
  ].join("\n");

  const entries = parseFrontmatterEntries(winYaml);
  assert.equal(entries[0].key, "path");
  assert.equal(entries[0].value, "C:\\new");
  assert.equal(entries[1].key, "deep");
  assert.equal(entries[1].value, "C:\\temp\\readme\\new");

  const patchedSame = patchFrontmatterProperty(winYaml, 0, "path", entries[0].value, "text");
  assert.equal(patchedSame, winYaml);

  const patchedDeep = patchFrontmatterProperty(patchedSame, 1, "deep", entries[1].value, "text");
  assert.equal(patchedDeep, winYaml);

  const newlineYaml = '---\nnote: "line1\\nline2"\nkeep: 42\n---';
  const nlEntries = parseFrontmatterEntries(newlineYaml);
  assert.equal(nlEntries[0].value, "line1\nline2");
  const patchedNl = patchFrontmatterProperty(newlineYaml, 0, "note", nlEntries[0].value, "text");
  assert.equal(patchedNl, newlineYaml);
});
