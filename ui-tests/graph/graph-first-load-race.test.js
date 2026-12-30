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
import { GraphView } from "../../ui/graph.js";

function makeMinimalEl() {
  const listeners = new Map();
  const classes = new Set();
  const children = [];
  return {
    hidden: false,
    innerHTML: "",
    textContent: "",
    title: "",
    value: "",
    style: {},
    dataset: { mode: "fullscreen" },
    width: 800,
    height: 600,
    children,
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, f) { if (f === undefined ? !classes.has(c) : f) classes.add(c); else classes.delete(c); },
      contains(c) { return classes.has(c); },
    },
    setAttribute() {},
    addEventListener(t, fn) { listeners.set(t, fn); },
    appendChild(child) { children.push(child); return child; },
    querySelector(sel) {
      if (sel.includes("retry")) return children.find((c) => c.dataset?.graphAction === "retry") || null;
      return null;
    },
    querySelectorAll() { return []; },
    getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }),
    getContext: () => ({
      save() {}, restore() {}, setTransform() {}, clearRect() {},
      fillRect() {}, fillText() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
      moveTo() {}, lineTo() {}, translate() {}, scale() {},
      measureText: (s) => ({ width: String(s || "").length * 7 }),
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
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  globalThis.document = {
    hidden: false,
    activeElement: null,
    documentElement: { getAttribute: () => "morning" },
    addEventListener() {},
    createElement: () => makeMinimalEl(),
  };
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
}

function makeGraphView(invoke, getCurrentFile = () => "hero.md") {
  const statsEl = makeMinimalEl();
  const sideStatsEl = makeMinimalEl();
  const emptyOverlayEl = makeMinimalEl();
  const view = new GraphView(
    {
      viewEl: makeMinimalEl(),
      canvasWrapEl: makeMinimalEl(),
      canvasEl: makeMinimalEl(),
      filterInputEl: makeMinimalEl(),
      scopeLocalBtn: makeMinimalEl(),
      scopeWholeBtn: makeMinimalEl(),
      emptyOverlayEl,
      statsEl,
      sideStatsEl,
      legendEl: makeMinimalEl(),
      inspectorEl: makeMinimalEl(),
      sideFooterEl: makeMinimalEl(),
    },
    { invoke, getCurrentFile, onToast() {} }
  );
  return { view, statsEl, sideStatsEl, emptyOverlayEl };
}

test("P1-4: switching to Whole vault while local graph is still loading starts whole-vault load", async () => {
  setupGlobals();
  let resolveLocal;
  const calls = [];
  const invoke = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "get_note_local_graph") {
      return new Promise((resolve) => { resolveLocal = resolve; });
    }
    if (cmd === "get_vault_graph_binary") {
      return Promise.resolve(null);
    }
    if (cmd === "get_vault_graph") {
      return Promise.resolve({
        generation: 7,
        unchanged: false,
        nodes: [
          { id: "hero.md", label: "hero", rel_path: "hero.md", exists: true, kind: "note", folder: "", degree: 1, pagerank: 0.5 },
          { id: "other.md", label: "other", rel_path: "other.md", exists: true, kind: "note", folder: "", degree: 1, pagerank: 0.5 },
        ],
        edge_triples: [0, 1, 1],
        communities: [],
      });
    }
    return Promise.resolve(null);
  };

  const { view, statsEl, sideStatsEl } = makeGraphView(invoke);
  view.setVisible(true);
  assert.equal(statsEl.textContent, "Loading graph...");
  assert.equal(sideStatsEl.textContent, "Loading...");

  // User clicks Whole vault BEFORE the slow uncached local graph finishes.
  view.setGraphScope("whole");
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(calls.filter((c) => c.cmd === "get_vault_graph_binary").length, 1);
  assert.equal(view.rawNodes.length, 2);
  assert.equal(view.nodes.length, 2);
  assert.equal(view.hasBuiltGraph, true);

  // Stale local promise resolves afterwards and must not overwrite or clear the loaded whole-vault graph.
  resolveLocal({
    generation: 6,
    center_id: "hero.md",
    nodes: [{ id: "hero.md", label: "hero", rel_path: "hero.md", exists: true, kind: "note", folder: "", degree: 0, pagerank: 1 }],
    edge_triples: [],
    communities: [],
    total_vault_nodes: 2,
  });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(view.rawNodes.length, 2);
  assert.equal(view.nodes.length, 2);
  assert.equal(view.localMode, false);
  assert.equal(view._loadInFlight, null);
});

test("P1-4: toggling clusterMode while whole-vault load is in flight fetches matching layout positions", async () => {
  setupGlobals();
  let resolveWhole;
  const calls = [];
  const bigNodes = Array.from({ length: 1502 }, (_, i) => ({
    id: `n${i}.md`,
    label: `n${i}`,
    rel_path: `n${i}.md`,
    exists: true,
    kind: "note",
    folder: "",
    degree: 0,
    pagerank: 1 / 1502,
  }));
  const clusteredPos = new Float32Array(bigNodes.length * 2);
  clusteredPos[0] = 123.5;
  clusteredPos[1] = -45.25;

  const invoke = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "get_vault_graph_binary") {
      return new Promise((resolve) => { resolveWhole = resolve; });
    }
    if (cmd === "get_vault_graph") {
      return Promise.resolve({
        generation: 3,
        unchanged: false,
        nodes: bigNodes,
        edge_triples: [],
        communities: [],
      });
    }
    if (cmd === "get_graph_layout_binary") {
      return Promise.resolve(clusteredPos.buffer.slice(0));
    }
    return Promise.resolve(null);
  };

  const { view } = makeGraphView(invoke);
  view.isOpen = true;
  view.localMode = false;
  view.clusterMode = false;
  const loadP = view.loadAndRender(true);

  // Flip clusterMode before the initial whole-vault payload returns.
  view.toggleClusterMode();
  assert.equal(view.clusterMode, true);

  resolveWhole(null); // Falls back to get_vault_graph with bigNodes.
  await loadP;
  await new Promise((r) => setTimeout(r, 10));

  const layoutCalls = calls.filter((c) => c.cmd === "get_graph_layout_binary");
  assert.equal(layoutCalls.length, 1);
  assert.equal(layoutCalls[0].args.clusterMode, true);
  assert.equal(view._rawPositions[0], 123.5);
  assert.equal(view._rawPositions[1], -45.25);
});

test("P1-4: never sends knownGeneration when rawNodes is empty and recovers on Retry after error", async () => {
  setupGlobals();
  const seenGen = [];
  let shouldFail = true;
  const invoke = (cmd, args) => {
    if (cmd === "get_vault_graph_binary") {
      seenGen.push(args.knownGeneration);
      if (shouldFail) return Promise.reject(new Error("boom"));
      return Promise.resolve(null);
    }
    if (cmd === "get_vault_graph") {
      if (shouldFail) return Promise.reject(new Error("boom"));
      return Promise.resolve({
        generation: 9,
        unchanged: false,
        nodes: [{ id: "a.md", label: "a", rel_path: "a.md", exists: true, kind: "note", folder: "", degree: 0, pagerank: 1 }],
        edge_triples: [],
        communities: [],
      });
    }
    return Promise.resolve(null);
  };

  const { view, statsEl, emptyOverlayEl } = makeGraphView(invoke);
  view.isOpen = true;
  view.localMode = false;
  view.loadedGeneration = 5;
  view.rawNodes = [];

  await view.loadAndRender(false);
  assert.equal(seenGen[0], null);
  assert.equal(statsEl.textContent, "Failed to load graph");
  assert.equal(emptyOverlayEl.hidden, false);
  const retryBtn = emptyOverlayEl.querySelector('[data-graph-action="retry"]');
  assert.ok(retryBtn);

  shouldFail = false;
  await view.loadAndRender(true);
  assert.equal(view.nodes.length, 1);
  assert.equal(emptyOverlayEl.hidden, true);
  assert.equal(view._loadError, null);
});
