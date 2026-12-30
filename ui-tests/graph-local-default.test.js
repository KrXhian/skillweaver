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
import { GraphView } from "../ui/graph.js";
import { formatPageRankBadge } from "../ui/graph/utils.js";

function makeMinimalEl() {
  const listeners = new Map();
  const classes = new Set();
  return {
    hidden: false,
    innerHTML: "",
    textContent: "",
    value: "",
    style: {},
    dataset: { mode: "fullscreen" },
    width: 600,
    height: 400,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, f) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    setAttribute() {},
    addEventListener(t, fn) { listeners.set(t, fn); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect: () => ({ width: 600, height: 400, left: 0, top: 0 }),
    getContext: () => ({
      save() {}, restore() {}, setTransform() {}, clearRect() {},
      fillRect() {}, fillText() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
      moveTo() {}, lineTo() {}, translate() {}, scale() {},
    }),
  };
}

function setupGlobals() {
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    addEventListener() {},
  };
  globalThis.document = {
    hidden: false,
    activeElement: null,
    addEventListener() {},
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
}

test("F26: opening graph defaults to This note and never calls get_vault_graph_binary until Whole vault", async () => {
  setupGlobals();
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "get_note_local_graph") {
      return {
        generation: 1,
        center_id: "hub.md",
        nodes: [
          { id: "hub.md", label: "hub", rel_path: "hub.md", exists: true, kind: "note", folder: "", degree: 1, pagerank: 0.05 },
          { id: "leaf.md", label: "leaf", rel_path: "leaf.md", exists: true, kind: "note", folder: "", degree: 1, pagerank: 0.01 },
        ],
        edge_triples: [0, 1, 1],
        communities: [],
        total_vault_nodes: 200,
        total_neighbor_count: 1,
        shown_neighbor_count: 1,
        truncated: false,
      };
    }
    if (cmd === "get_vault_graph_binary") {
      return null;
    }
    if (cmd === "get_vault_graph") {
      return {
        generation: 1,
        unchanged: false,
        nodes: [
          { id: "hub.md", label: "hub", rel_path: "hub.md", exists: true, kind: "note", folder: "", degree: 1, pagerank: 0.05 },
          ...Array.from({ length: 199 }, (_, i) => ({
            id: `n${i}.md`, label: `n${i}`, rel_path: `n${i}.md`, exists: true, kind: "note", folder: "", degree: 0, pagerank: 0.004,
          })),
        ],
        edge_triples: [],
        communities: [],
      };
    }
    return null;
  };

  const sideStatsEl = makeMinimalEl();
  const sideLocalToggleBtn = makeMinimalEl();
  const view = new GraphView(
    {
      viewEl: makeMinimalEl(),
      canvasWrapEl: makeMinimalEl(),
      canvasEl: makeMinimalEl(),
      filterInputEl: makeMinimalEl(),
      scopeLocalBtn: makeMinimalEl(),
      scopeWholeBtn: makeMinimalEl(),
      emptyOverlayEl: makeMinimalEl(),
      statsEl: makeMinimalEl(),
      sideStatsEl,
      sideLocalToggleBtn,
      legendEl: makeMinimalEl(),
      inspectorEl: makeMinimalEl(),
      sideFooterEl: makeMinimalEl(),
    },
    { invoke, getCurrentFile: () => "hub.md" }
  );

  // A3: 2D canvas context is created lazily, not eagerly in constructor
  assert.equal(view.ctx, null);
  assert.equal(view.localMode, true);
  view.setVisible(true);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(calls.filter((c) => c.cmd === "get_note_local_graph").length, 1);
  assert.equal(calls.filter((c) => c.cmd === "get_vault_graph_binary").length, 0);
  assert.equal(sideLocalToggleBtn.classList.contains("active"), false);
  assert.equal(sideLocalToggleBtn.title, "Show whole vault (L)");
  assert.match(sideLocalToggleBtn.innerHTML, /<ellipse/);
  assert.equal(sideStatsEl.textContent, "2 notes");
  assert.equal(sideStatsEl.title, "2 notes · 1 link");

  // PageRank badge must be identical in This note (with total_vault_nodes=200) and Whole vault (200 nodes)
  const localBadge = formatPageRankBadge(view.rawNodes[0].pagerank, view.vaultNodeCount);

  view._hasFramedView = true;
  view.setGraphScope("whole");
  assert.equal(view._hasFramedView, false);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(calls.filter((c) => c.cmd === "get_vault_graph_binary").length, 1);
  assert.equal(sideLocalToggleBtn.classList.contains("active"), false);
  assert.equal(sideLocalToggleBtn.title, "Show this note only (L)");
  assert.match(sideLocalToggleBtn.innerHTML, /r="1\.6"/);
  assert.equal(sideStatsEl.textContent, "200 notes");
  assert.equal(sideStatsEl.title, "200 notes · 0 links");
  const wholeBadge = formatPageRankBadge(view.rawNodes[0].pagerank, view.vaultNodeCount);
  assert.equal(localBadge, wholeBadge);
});

test("F26: fast note switching discards slow stale local-graph response", async () => {
  setupGlobals();
  const resolvers = new Map();
  const invoke = (cmd, args) =>
    new Promise((resolve) => {
      resolvers.set(args.relPath, resolve);
    });

  const view = new GraphView(
    {
      viewEl: makeMinimalEl(),
      canvasWrapEl: makeMinimalEl(),
      canvasEl: makeMinimalEl(),
      filterInputEl: makeMinimalEl(),
      statsEl: makeMinimalEl(),
      sideStatsEl: makeMinimalEl(),
      legendEl: makeMinimalEl(),
      inspectorEl: makeMinimalEl(),
      sideFooterEl: makeMinimalEl(),
    },
    { invoke, getCurrentFile: () => "first.md" }
  );

  view.isOpen = true;
  const p1 = view.loadAndRender(true);
  view.handleActiveFileChanged("second.md");
  await new Promise((r) => setTimeout(r, 0));

  // Resolve SECOND first, then resolve FIRST (stale) afterwards
  resolvers.get("second.md")({
    generation: 2,
    center_id: "second.md",
    nodes: [{ id: "second.md", label: "second", rel_path: "second.md", exists: true, kind: "note", folder: "", degree: 0, pagerank: 0.5 }],
    edge_triples: [],
    communities: [],
    total_vault_nodes: 2,
  });
  await new Promise((r) => setTimeout(r, 10));

  resolvers.get("first.md")({
    generation: 1,
    center_id: "first.md",
    nodes: [{ id: "first.md", label: "first", rel_path: "first.md", exists: true, kind: "note", folder: "", degree: 0, pagerank: 0.5 }],
    edge_triples: [],
    communities: [],
    total_vault_nodes: 2,
  });
  await p1;

  assert.equal(view.rawNodes[0].id, "second.md");
});
