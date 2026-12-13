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
import { highlightCode } from "../ui/highlight.js";
import { normalizeBareMermaidBlocks, shouldParseMarkdownPaste } from "../ui/paste.js";

test("shouldParseMarkdownPaste returns true for multi-line block Markdown and false for plain single-line inline text", () => {
  assert.equal(shouldParseMarkdownPaste("hello world", false), false);
  assert.equal(shouldParseMarkdownPaste("hello world", true), false);
  assert.equal(shouldParseMarkdownPaste("**bold** and [[Page]]", false), false);
  assert.equal(shouldParseMarkdownPaste("**bold** and [[Page]]", true), false);
  assert.equal(shouldParseMarkdownPaste("### Heading", false), false);
  assert.equal(shouldParseMarkdownPaste("### Heading", true), true);
  assert.equal(shouldParseMarkdownPaste("---", true), true);
  assert.equal(shouldParseMarkdownPaste("- item", true), true);
  assert.equal(shouldParseMarkdownPaste("1. item", true), true);
  assert.equal(shouldParseMarkdownPaste("- [x] done", true), true);
  assert.equal(shouldParseMarkdownPaste("> quote", true), true);
  assert.equal(shouldParseMarkdownPaste("```rust", true), true);
  assert.equal(shouldParseMarkdownPaste("$$ E = mc^2 $$", true), true);

  assert.equal(shouldParseMarkdownPaste("Line one\n\nLine two", false), true);
  assert.equal(shouldParseMarkdownPaste("---\n### Title", false), true);
  assert.equal(shouldParseMarkdownPaste("* parent\n  * child", false), true);
  assert.equal(shouldParseMarkdownPaste("1. first\n2. second", false), true);
  assert.equal(shouldParseMarkdownPaste("```js\nconsole.log(1)\n```", false), true);
  assert.equal(shouldParseMarkdownPaste("$$\na^2 + b^2 = c^2\n$$", false), true);
  assert.equal(shouldParseMarkdownPaste("Line A\nLine B", false), false);
});

test("normalizeBareMermaidBlocks wraps bare mermaid blocks in Bug 1 fixture and leaves fenced/prose text untouched", () => {
  const bug1Input = [
    "Based on the vault's structure, the engine is organized as follows:",
    "",
    "---",
    "",
    "### *2. How It All Connects*",
    "",
    "mermaid",
    "graph TD",
    "    Main[[apps/engine/src/main.md]] --> Pipeline[[apps/engine/src/load_pipeline.md]]",
    "    Pipeline --> Env[[apps/engine/src/load_rdbms_env.md]]",
    "",
    "1. *Initialization:* [[apps/engine/src/main.md|main]] triggers [[apps/engine/src/load_pipeline|load_pipeline]].",
    "2. *Loading:* Batched records go to [[apps/engine/src/insert_update|insert_update]].",
  ].join("\n");

  const normalized = normalizeBareMermaidBlocks(bug1Input);
  assert.ok(
    normalized.includes(
      [
        "```mermaid",
        "graph TD",
        "    Main[[apps/engine/src/main.md]] --> Pipeline[[apps/engine/src/load_pipeline.md]]",
        "    Pipeline --> Env[[apps/engine/src/load_rdbms_env.md]]",
        "```",
        "",
        "1. *Initialization:*",
      ].join("\n")
    )
  );

  const alreadyFenced = [
    "```mermaid",
    "sequenceDiagram",
    "    Alice->>Bob: Hello",
    "```",
    "",
    "The word mermaid in prose stays plain text.",
    "mermaid",
    "Not a diagram opener.",
  ].join("\n");

  assert.equal(normalizeBareMermaidBlocks(alreadyFenced), alreadyFenced);
});

test("normalizeBareMermaidBlocks handles blank lines inside subgraph blocks cleanly", () => {
  const input = [
    "mermaid",
    "flowchart LR",
    "    subgraph Core",
    "        A --> B",
    "",
    "        B --> C",
    "    end",
    "",
    "Trailing paragraph.",
  ].join("\n");

  const expected = [
    "```mermaid",
    "flowchart LR",
    "    subgraph Core",
    "        A --> B",
    "",
    "        B --> C",
    "    end",
    "```",
    "",
    "Trailing paragraph.",
  ].join("\n");

  assert.equal(normalizeBareMermaidBlocks(input), expected);
});

test("highlightCode highlights mermaid and mmd safely with HTML escaping", () => {
  const html = highlightCode('graph TD\n    %% comment <script>\n    A["Label"] --> B', "mmd");
  assert.ok(html.includes('<span class="token class-name">graph</span>'));
  assert.ok(html.includes('<span class="token constant">TD</span>'));
  assert.ok(html.includes('<span class="token comment">%% comment &lt;script&gt;</span>'));
  assert.ok(html.includes('<span class="token string">&quot;Label&quot;</span>'));
  assert.ok(html.includes('<span class="token operator">--&gt;</span>'));
  assert.ok(!html.includes("<script>"));
});
