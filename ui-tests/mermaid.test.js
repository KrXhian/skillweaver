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

import { renderAssistantMarkdown } from "../ui/ai/edits.js";
import {
  clearMermaidCache,
  hydrateMermaidElements,
  isMermaidLanguage,
  refreshMermaidTheme,
  renderMermaidToSvg,
  sanitizeMermaidSource,
  sanitizeMermaidSvg,
} from "../ui/mermaid.js";

test("isMermaidLanguage matches mermaid and mmd case-insensitively", () => {
  assert.equal(isMermaidLanguage("mermaid"), true);
  assert.equal(isMermaidLanguage(" MERMAID "), true);
  assert.equal(isMermaidLanguage("mmd"), true);
  assert.equal(isMermaidLanguage("javascript"), false);
  assert.equal(isMermaidLanguage(""), false);
});

test("hydrateMermaidElements skips loading Mermaid when container has no [data-mermaid] elements", async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  let injected = 0;

  globalThis.window = {};
  globalThis.document = {
    documentElement: { getAttribute: () => "dark" },
    head: {
      querySelector: () => null,
      appendChild: () => {
        injected++;
      },
    },
  };

  try {
    await hydrateMermaidElements({ querySelectorAll: () => [] });
    assert.equal(injected, 0);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test("renderMermaidToSvg serializes calls, caches by theme, cleans orphan nodes, and re-renders on theme change", async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;

  clearMermaidCache();

  let currentTheme = "dark";
  let initCalls = [];
  let renderCalls = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const orphanIds = new Set();
  const removedIds = [];

  globalThis.document = {
    documentElement: {
      getAttribute: (name) => (name === "data-theme" ? currentTheme : null),
    },
    getElementById: (id) =>
      orphanIds.has(id)
        ? {
            remove: () => {
              orphanIds.delete(id);
              removedIds.push(id);
            },
          }
        : null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  globalThis.window = {
    mermaid: {
      initialize: (cfg) => {
        initCalls.push(cfg.theme);
      },
      render: async (id, src) => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        orphanIds.add(id);
        orphanIds.add(`d${id}`);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        renderCalls.push({ id, src, theme: currentTheme });
        if (src.includes("BROKEN")) {
          throw new Error("Syntax error in text");
        }
        return { svg: `<svg data-theme="${currentTheme}">${src}</svg>` };
      },
    },
  };

  try {
    const [r1, r2, errRes] = await Promise.all([
      renderMermaidToSvg("graph TD\nA-->B"),
      renderMermaidToSvg("graph TD\nA-->B"),
      renderMermaidToSvg("graph TD\nBROKEN"),
    ]);

    assert.equal(maxConcurrent, 1);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.svg, r2.svg);
    assert.equal(errRes.ok, false);
    assert.match(errRes.error, /Syntax error/);
    // Orphan scratch nodes from both success and error must be removed
    assert.equal(orphanIds.size, 0);
    assert.ok(removedIds.length >= 4);
    // Second identical dark render should hit cache after the first resolves
    assert.equal(renderCalls.length, 2);
    assert.deepEqual(initCalls, ["dark"]);

    // Switching theme must re-initialize and produce a new themed SVG
    currentTheme = "light";
    const rLight = await renderMermaidToSvg("graph TD\nA-->B");
    assert.equal(rLight.ok, true);
    assert.match(rLight.svg, /data-theme="light"/);
    assert.deepEqual(initCalls, ["dark", "default"]);

    // refreshMermaidTheme re-hydrates connected slots in document
    let hydratedCount = 0;
    const slot = { innerHTML: "" };
    const el = {
      isConnected: true,
      dataset: { mermaid: "graph TD\nC-->D", mermaidRendered: "default" },
      querySelector: () => slot,
    };
    globalThis.document.querySelector = (sel) => (sel === "[data-mermaid]" ? el : null);
    globalThis.document.querySelectorAll = (sel) => (sel === "[data-mermaid]" ? [el] : []);
    currentTheme = "dark";
    refreshMermaidTheme();
    await new Promise((r) => setTimeout(r, 25));
    if (slot.innerHTML.includes("<svg")) hydratedCount++;
    assert.equal(hydratedCount, 1);
    assert.equal(el.dataset.mermaidRendered, "dark");
  } finally {
    clearMermaidCache();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test("renderAssistantMarkdown emits sw-ai-mermaid-block for closed mermaid fences and plain codeblock while streaming", () => {
  const closedMd = [
    "```mermaid",
    "graph TD",
    "  Main[[apps/engine/src/main.md]] --> Pipeline[[apps/engine/src/load_pipeline.md]]",
    "```",
  ].join("\n");
  const html = renderAssistantMarkdown(closedMd);
  assert.match(html, /class="sw-ai-mermaid-block"/);
  assert.match(html, /data-mermaid="graph TD/);
  assert.match(html, /data-toggle-mermaid="1"/);
  assert.match(html, /data-copy-mermaid="/);

  const streamingMd = ["```mermaid", "graph TD", "  A --> B"].join("\n");
  const streamingHtml = renderAssistantMarkdown(streamingMd);
  assert.doesNotMatch(streamingHtml, /sw-ai-mermaid-block/);
  assert.match(streamingHtml, /class="ai-md-codeblock"/);
});

test("sanitizeMermaidSvg strips external img/image/href/url()/@import references", () => {
  const dirty = [
    '<svg xmlns="http://www.w3.org/2000/svg">',
    '<style>@import url("https://evil.example/a.css"); .node { background-image: url(https://evil.example/bg.png); }</style>',
    '<foreignObject><img src="https://evil.example/pixel.png"><span>OK</span></foreignObject>',
    '<image href="https://evil.example/x.png" xlink:href="//evil.example/y.png"/>',
    "</svg>",
  ].join("");
  const clean = sanitizeMermaidSvg(dirty);
  assert.equal(clean.includes("evil.example"), false);
  assert.equal(clean.includes("<span>OK</span>"), true);
});

test("sanitizeMermaidSource strips external refs before renderMermaidToSvg invokes mermaid.render", async () => {
  const src = [
    "graph TD",
    `  A["node <img src='https://evil.example/a.png'>"] --> B["<img src=\"http://evil.example/b.png\">"]`,
    `  B --> C["<img src=//evil.example/c.png> <image xlink:href=\"https://evil.example/d.png\"/>"]`,
    `  %% @import url("https://evil.example/e.css"); background: url(https://evil.example/bg.png)`,
    "  C --> D[Done]",
  ].join("\n");

  const sanitized = sanitizeMermaidSource(src);
  assert.equal(sanitized.includes("evil.example"), false);
  assert.equal(sanitized.includes("<img"), false);
  assert.equal(sanitized.includes("<image"), false);
  assert.match(sanitized, /graph TD/);
  assert.match(sanitized, /D\[Done\]/);

  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  clearMermaidCache();
  let seenSource = null;
  globalThis.document = {
    documentElement: { getAttribute: () => "dark" },
    getElementById: () => null,
  };
  globalThis.window = {
    mermaid: {
      initialize: () => {},
      render: async (_id, input) => {
        seenSource = input;
        return { svg: "<svg><g>OK</g></svg>" };
      },
    },
  };
  try {
    const res = await renderMermaidToSvg(src);
    assert.equal(res.ok, true);
    assert.ok(seenSource !== null);
    assert.equal(seenSource.includes("evil.example"), false);
    assert.equal(seenSource.includes("<img"), false);
  } finally {
    clearMermaidCache();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});
