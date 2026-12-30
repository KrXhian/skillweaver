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
  applySvgImageSizing,
  computeMaxListIndentAt,
  extractSvgIntrinsicBox,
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

function makeClassList() {
  const s = new Set();
  return {
    add: (n) => s.add(n),
    remove: (n) => s.delete(n),
    contains: (n) => s.has(n),
  };
}

function toSvgDataUrl(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

test("extractSvgIntrinsicBox and applySvgImageSizing handle viewBox-only, tall, percentage, fixed-size SVGs, and raster reset", () => {
  // ViewBox-only base64 SVG (matches pond-map.svg)
  const pondUrl = toSvgDataUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 360"></svg>'
  );
  const pondBox = extractSvgIntrinsicBox(pondUrl);
  assert.deepEqual(pondBox, { fluid: true, width: 960, height: 360 });

  const img = { classList: makeClassList(), style: {} };
  const frame = { classList: makeClassList(), style: {} };
  applySvgImageSizing(img, frame, pondUrl);
  assert.equal(img.classList.contains("is-svg-fluid"), true);
  assert.equal(frame.classList.contains("is-svg-fluid"), true);
  assert.equal(frame.style.maxWidth, "min(100%, 960px)");
  assert.equal(img.style.aspectRatio, "960 / 360");

  // Tall viewBox-only SVG caps width based on maxHeightPx=540
  const tallUrl = toSvgDataUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 1080"></svg>'
  );
  applySvgImageSizing(img, frame, tallUrl);
  assert.equal(frame.style.maxWidth, "min(100%, 200px)");
  assert.equal(img.style.aspectRatio, "400 / 1080");

  // Preview mode (no frame, maxHeightPx=0) sets width directly on img
  const previewImg = { classList: makeClassList(), style: {} };
  applySvgImageSizing(previewImg, null, tallUrl, { maxHeightPx: 0 });
  assert.equal(previewImg.classList.contains("is-svg-fluid"), true);
  assert.equal(previewImg.style.width, "min(100%, 400px)");
  assert.equal(previewImg.style.aspectRatio, "400 / 1080");

  // Percentage width + viewBox remains fluid
  const pctUrl = toSvgDataUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0, 0, 800, 400"></svg>'
  );
  assert.deepEqual(extractSvgIntrinsicBox(pctUrl), { fluid: true, width: 800, height: 400 });

  // Explicit pixel width & height stays non-fluid (small icons are not stretched)
  const fixedUrl = toSvgDataUrl(
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"></svg>'
  );
  assert.deepEqual(extractSvgIntrinsicBox(fixedUrl), { fluid: false, width: 48, height: 48 });
  applySvgImageSizing(img, frame, fixedUrl);
  assert.equal(img.classList.contains("is-svg-fluid"), false);
  assert.equal(frame.classList.contains("is-svg-fluid"), false);
  assert.equal(frame.style.maxWidth, "");
  assert.equal(img.style.aspectRatio, "");

  // Raster PNG returns null and clears prior fluid state
  applySvgImageSizing(previewImg, null, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(extractSvgIntrinsicBox("data:image/png;base64,iVBORw0KGgo="), null);
  assert.equal(previewImg.classList.contains("is-svg-fluid"), false);
  assert.equal(previewImg.style.width, "");
  assert.equal(previewImg.style.aspectRatio, "");
});
