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
  computeMaxListIndentAt,
  getSubtreeIndices,
  supportsBlockIndent,
} from "../../ui/editor/helpers.js";
import { INLINE_AI_PRESETS, buildInlineAiRequest } from "../../ui/editor/inline-ai.js";

test("getSubtreeIndices collects nested heading subtree and stops at sibling or higher heading", () => {
  const blocks = [
    { id: "h1", type: "heading", level: 1, content: "Parent" },
    { id: "p1", type: "paragraph", content: "Intro" },
    { id: "h2", type: "heading", level: 2, content: "Child Section" },
    { id: "l1", type: "bullet_list", content: "Item" },
    { id: "img1", type: "image", src: "a.png", alt: "", indent: 2 },
    { id: "h1b", type: "heading", level: 1, content: "Next Top Section" },
    { id: "p2", type: "paragraph", content: "After" },
  ];
  const depths = [0, 1, 1, 2, 2, 0, 1];

  assert.deepEqual(getSubtreeIndices(blocks, depths, 0), [0, 1, 2, 3, 4]);
  assert.deepEqual(getSubtreeIndices(blocks, depths, 2), [2, 3, 4]);
  assert.deepEqual(getSubtreeIndices(blocks, depths, 5), [5, 6]);
  assert.deepEqual(getSubtreeIndices(blocks, depths, 1), [1]);
});

test("getSubtreeIndices collects nested list children and images until sibling list item or heading", () => {
  const blocks = [
    { id: "h1", type: "heading", level: 1, content: "Test" },
    { id: "n1", type: "numbered_list", content: "Step 1" },
    { id: "b1", type: "bullet_list", indent: 2, content: "Sub bullet" },
    { id: "img1", type: "image", indent: 2, src: "pic.png", alt: "" },
    { id: "n2", type: "numbered_list", content: "Step 2" },
    { id: "p1", type: "paragraph", indent: 2, content: "Step 2 detail" },
    { id: "h2", type: "heading", level: 2, content: "After" },
  ];
  const depths = [0, 1, 1, 1, 1, 1, 1];

  assert.deepEqual(getSubtreeIndices(blocks, depths, 1), [1, 2, 3]);
  assert.deepEqual(getSubtreeIndices(blocks, depths, 4), [4, 5]);
  assert.deepEqual(getSubtreeIndices(blocks, depths, -1), []);
  assert.deepEqual(getSubtreeIndices(blocks, depths, 99), []);
});

test("buildInlineAiRequest builds concise Markdown-only system prompt and targeted context", () => {
  assert.ok(INLINE_AI_PRESETS.create.length >= 3);
  assert.ok(INLINE_AI_PRESETS.edit.length >= 4);

  const selReq = buildInlineAiRequest({
    prompt: "Make this more concise",
    mode: "selection",
    selectedText: "Very wordy sentence that explains things slowly.",
    contextBefore: "# Overview",
    contextAfter: "Next paragraph.",
    currentFile: "notes/plan.md",
  });

  assert.ok(!selReq.systemPrompt.includes(String.fromCharCode(0x2014)));
  assert.ok(selReq.systemPrompt.includes("Output ONLY clean Markdown"));
  assert.ok(selReq.userMessage.includes("Current note: notes/plan.md"));
  assert.ok(selReq.userMessage.includes("Selected text to edit:"));
  assert.ok(selReq.userMessage.includes("Instruction: Make this more concise"));

  const createReq = buildInlineAiRequest({
    prompt: "Outline next steps",
    mode: "create",
    contextBefore: "Background paragraph.",
    currentFile: "notes/plan.md",
  });
  assert.ok(createReq.userMessage.includes("Context before cursor:"));
  assert.ok(createReq.userMessage.includes("Instruction: Outline next steps"));
});

test("supportsBlockIndent and computeMaxListIndentAt compute valid list nesting bounds", () => {
  const blocks = [
    { id: "h1", type: "heading", level: 1, content: "Test" },
    { id: "p1", type: "paragraph", content: "Plain paragraph" },
    { id: "n1", type: "numbered_list", content: "Step 1" },
    { id: "img1", type: "image", indent: 2, src: "a.png", alt: "" },
    { id: "b1", type: "bullet_list", indent: 2, content: "Sub item" },
    { id: "p2", type: "paragraph", content: "Top paragraph" },
  ];

  assert.equal(supportsBlockIndent(blocks[0]), false);
  assert.equal(supportsBlockIndent(blocks[1]), true);
  assert.equal(supportsBlockIndent(blocks[3]), true);

  assert.equal(computeMaxListIndentAt(blocks, 0), 0);
  assert.equal(computeMaxListIndentAt(blocks, 2), 0);
  assert.equal(computeMaxListIndentAt(blocks, 3), 2);
  assert.equal(computeMaxListIndentAt(blocks, 4), 2);
  assert.equal(computeMaxListIndentAt(blocks, 5), 4);
  assert.equal(computeMaxListIndentAt(blocks, 3, new Set([3])), 2);
  assert.equal(computeMaxListIndentAt(blocks, 2, new Set([1])), 0);
});
