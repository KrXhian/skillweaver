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

import { GraphView } from "../../ui/graph.js";
import { graphPhysicsMethods } from "../../ui/graph/physics.js";
import { graphInspectorMethods } from "../../ui/graph/inspector.js";
import { graphRenderer2dMethods } from "../../ui/graph/renderer-2d.js";
import { normalizeNodeId, topLevelFolder } from "../../ui/graph/utils.js";

function createGraphHarness({ rawNodes, triples, rawPositions = new Float32Array(0), currentFile = null }) {
  const rawIdxByNormId = new Map();
  for (let i = 0; i < rawNodes.length; i++) {
    rawIdxByNormId.set(normalizeNodeId(rawNodes[i].id), i);
  }

  const graph = {
    isOpen: true,
    displayMode: "fullscreen",
    localMode: false,
    localCenterId: null,
    clusterMode: false,
    showOrphans: true,
    showGhosts: true,
    showArrows: true,
    showSkills: true,
    filterText: "",
    activeFolderGroup: null,
    hoveredFolderGroup: null,
    hoveredNodeId: null,
    selectedNodeId: null,
    draggedNode: null,
    activePulseUntil: 0,
    width: 1200,
    height: 800,
    dpr: 1,
    camera: { x: 0, y: 0, zoom: 0.25 },
    rawNodes,
    rawEdgeTriples: triples instanceof Int32Array ? triples : Int32Array.from(triples),
    _rawPositions: rawPositions,
    rawIdxByNormId,
    communities: [],
    folderIndexMap: new Map(),
    communityLabelMap: new Map(),
    communityAnchors: new Map(),
    nodes: [],
    nodesByPriority: [],
    nodeMap: new Map(),
    edgeCount: 0,
    edgeSrc: new Int32Array(0),
    edgeDst: new Int32Array(0),
    edgeFwdW: new Uint16Array(0),
    edgeBwdW: new Uint16Array(0),
    edgeSpringK: null,
    edgeTargetLen: null,
    edgeBias: null,
    _physicsEdgesReady: false,
    edgeFlags: new Uint8Array(0),
    outOffsets: new Int32Array(0),
    outTargets: new Int32Array(0),
    outWeights: new Uint16Array(0),
    inOffsets: new Int32Array(0),
    inTargets: new Int32Array(0),
    inWeights: new Uint16Array(0),
    relevanceMap: null,
    glRenderer: null,
    _glNodeBuf: new Float32Array(0),
    _glPosBuf: new Float32Array(0),
    _glEdgesDirty: true,
    _glNodesDirty: true,
    _glPosDirty: true,
    _lastGlEdgeVisualKey: "",
    _lastGlNodeVisualKey: "",
    _spatialGrid: null,
    _spatialGridDirty: true,
    statsEl: null,
    sideStatsEl: null,
    legendEl: null,
    inspectorEl: null,
    sideFooterEl: null,
    energy: 0,
    hasBuiltGraph: false,
    _hasFramedView: false,
    getCurrentFile: () => currentFile,
    isCurrentNode(node, file) {
      return Boolean(node && file && normalizeNodeId(node.id) === normalizeNodeId(file));
    },
    findNodeById(id) {
      return id ? this.nodeMap.get(id) || null : null;
    },
    nodeGroupKey(node) {
      if (!node.exists || node.kind === "ghost") return "__ghost__";
      if (this.clusterMode && typeof node.community_id === "number" && node.community_id >= 0) {
        return `topic:${node.community_id}`;
      }
      const top = topLevelFolder(node.folder);
      return top ? `folder:${top}` : "__root__";
    },
    fitToView() {},
    scheduleDraw() {},
    wakeSimulation() {},
    stopSimulation() {},
    startIdleWarmup() {},
    cancelIdleWarmup() {},
    worldToScreen(wx, wy) {
      return {
        x: (wx + this.camera.x) * this.camera.zoom + this.width / 2,
        y: (wy + this.camera.y) * this.camera.zoom + this.height / 2,
      };
    },
    renderLegend() {},
    renderInspector() {},
    renderSideFooter() {},
    ensureGlRenderer() {
      return this.glRenderer;
    },
  };

  Object.assign(graph, graphPhysicsMethods, graphInspectorMethods, graphRenderer2dMethods);
  return graph;
}

function makeNode(id, label = id, extra = {}) {
  return {
    id,
    label,
    rel_path: `${id}.md`,
    folder: "",
    kind: "note",
    exists: true,
    degree: 1,
    pagerank: 0.1,
    community_id: 0,
    ...extra,
  };
}

test("rebuildActiveGraph deduplicates CSR edges across one-way, reversed one-way, parallel, and bidirectional links", () => {
  const rawNodes = [makeNode("a"), makeNode("b"), makeNode("c"), makeNode("d")];
  // 0->1 (w=2), 2->0 (w=3, reversed), 2->0 (w=4, parallel reversed -> total=7, NOT bidirectional),
  // 1->3 (w=2), 3->1 (w=5, bidirectional)
  const triples = [
    0, 1, 2,
    2, 0, 3,
    2, 0, 4,
    1, 3, 2,
    3, 1, 5,
  ];
  const graph = createGraphHarness({ rawNodes, triples });
  graph.rebuildActiveGraph(true);

  assert.equal(graph.edgeCount, 3);
  const byPair = new Map();
  for (let i = 0; i < graph.edgeCount; i++) {
    const s = graph.edgeSrc[i];
    const d = graph.edgeDst[i];
    const lo = Math.min(s, d);
    const hi = Math.max(s, d);
    byPair.set(`${lo}-${hi}`, {
      src: s,
      dst: d,
      fwd: graph.edgeFwdW[i],
      bwd: graph.edgeBwdW[i],
      flags: graph.edgeFlags[i],
    });
  }

  assert.deepEqual(byPair.get("0-1"), { src: 0, dst: 1, fwd: 2, bwd: 0, flags: 0 });
  assert.deepEqual(byPair.get("0-2"), { src: 2, dst: 0, fwd: 7, bwd: 0, flags: 2 });
  const e13 = byPair.get("1-3");
  assert.equal(e13.src, 1);
  assert.equal(e13.dst, 3);
  assert.equal(e13.fwd, 2);
  assert.equal(e13.bwd, 5);
  assert.equal((e13.flags & 8) !== 0, true);
});

test("rebuildActiveGraph reuses node objects in-place without _needsSpiral and lazy-allocates physics edge arrays", () => {
  const count = 1600;
  const rawNodes = new Array(count);
  const rawPositions = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    rawNodes[i] = makeNode(`n${i}`);
    rawPositions[i * 2] = i * 5;
    rawPositions[i * 2 + 1] = i * 3;
  }
  const graph = createGraphHarness({
    rawNodes,
    triples: [0, 1, 1],
    rawPositions,
  });
  graph.rebuildActiveGraph(true);

  assert.equal(graph.nodes[0], rawNodes[0]);
  assert.equal(graph.nodes[1], rawNodes[1]);
  assert.equal("_needsSpiral" in rawNodes[0], false);
  assert.equal("_needsSpiral" in rawNodes[1], false);
  assert.equal(graph.edgeSpringK, null);
  assert.equal(graph.edgeTargetLen, null);
  assert.equal(graph.edgeBias, null);
  assert.equal(graph._physicsEdgesReady, false);

  graph.applySpringAndIntegrate(0.5, 0.6, count, 0.5);
  assert.equal(graph._physicsEdgesReady, true);
  assert.ok(graph.edgeSpringK instanceof Float32Array);
  assert.equal(graph.edgeSpringK.length, 1);
  assert.equal(graph.edgeTargetLen.length, 1);
  assert.equal(graph.edgeBias.length, 1);
  assert.ok(graph.edgeSpringK[0] > 0);
  assert.ok(graph.edgeTargetLen[0] > 0);
});

test("computeCurrentRelevance omits hop 3 entries while preserving hops 0, 1, and 2", () => {
  const rawNodes = [makeNode("h0"), makeNode("h1"), makeNode("h2"), makeNode("h3")];
  const graph = createGraphHarness({
    rawNodes,
    triples: [0, 1, 2, 1, 2, 1, 2, 3, 1],
    currentFile: "h0",
  });
  graph.rebuildActiveGraph(true);

  assert.equal(graph.relevanceMap.get("h0")?.hop, 0);
  assert.equal(graph.relevanceMap.get("h1")?.hop, 1);
  assert.equal(graph.relevanceMap.get("h2")?.hop, 2);
  assert.equal(graph.relevanceMap.has("h3"), false);
});

test("renderer packs 16-byte WebGL edges in 3 tiers and avoids uploadEdges on hover via edgeDimColor", () => {
  const prevDoc = globalThis.document;
  const prevGetCS = globalThis.getComputedStyle;
  globalThis.document = { documentElement: { getAttribute: () => "dark" } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });

  try {
    const count = 1600;
    const rawNodes = new Array(count);
    const rawPositions = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      rawNodes[i] = makeNode(`n${i}`, `Node ${i}`, {
        pagerank: 1 / count,
        community_id: i % 3,
      });
      rawPositions[i * 2] = (i % 40) * 20;
      rawPositions[i * 2 + 1] = Math.floor(i / 40) * 20;
    }
    // 3 edges spanning strength tiers: weak (w=1 -> tier 2), medium (w=3 -> tier 1), strong (w=5 -> tier 0)
    const triples = [0, 1, 1, 2, 3, 3, 4, 5, 5];
    const graph = createGraphHarness({ rawNodes, triples, rawPositions });
    graph.rebuildActiveGraph(true);

    let uploadEdgeCalls = 0;
    let uploadedBytes = null;
    const renderCalls = [];
    graph.glRenderer = {
      supported: true,
      edgeCount: 0,
      uploadPositions() {},
      uploadNodes() {},
      uploadEdges(u8, byteLen) {
        uploadEdgeCalls++;
        uploadedBytes = u8.slice(0, byteLen);
        this.edgeCount = Math.floor(byteLen / 8);
      },
      render(camX, camY, zoom, w, h, maxEdgeVerts, edgeAlphaScale, edgeDimColor) {
        renderCalls.push({ maxEdgeVerts, edgeAlphaScale, edgeDimColor });
      },
      clear() {},
    };

    const noop = () => {};
    graph.ctx = {
      save: noop,
      restore: noop,
      setTransform: noop,
      clearRect: noop,
      createRadialGradient: () => ({ addColorStop: noop }),
      fillRect: noop,
      translate: noop,
      scale: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      stroke: noop,
      fill: noop,
      closePath: noop,
      quadraticCurveTo: noop,
      setLineDash: noop,
      measureText: (t) => ({ width: t.length * 6 }),
      fillText: noop,
    };

    graph.draw();
    assert.equal(uploadEdgeCalls, 1);
    assert.equal(uploadedBytes.byteLength, 3 * 16);
    assert.equal(renderCalls[0].edgeDimColor, null);

    // Check tier order in buffer: tier 0 (edge 4->5), tier 1 (edge 2->3), tier 2 (edge 0->1)
    const f32 = new Float32Array(uploadedBytes.buffer);
    assert.equal(f32[0], 4);
    assert.equal(f32[2], 5);
    assert.equal(f32[4], 2);
    assert.equal(f32[6], 3);
    assert.equal(f32[8], 0);
    assert.equal(f32[10], 1);

    // Hovering a node must NOT re-pack or re-upload edges; it passes edgeDimColor uniform
    graph.hoveredNodeId = "n0";
    graph.draw();
    assert.equal(uploadEdgeCalls, 1);
    assert.equal(renderCalls.length, 2);
    assert.ok(Array.isArray(renderCalls[1].edgeDimColor));
    assert.equal(renderCalls[1].edgeDimColor[3], 0.06);
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetCS;
  }
});

test("large Rust-laid-out graphs never wake simulation on prewarm or topology filtering", () => {
  const count = 1600;
  const rawNodes = new Array(count);
  const rawPositions = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    rawNodes[i] = makeNode(`n${i}`, `Node ${i}`, {
      degree: i === 0 ? 0 : 1,
    });
    rawPositions[i * 2] = i * 5;
    rawPositions[i * 2 + 1] = i * 3;
  }

  let wakeCalls = 0;
  let idleCalls = 0;
  const graph = createGraphHarness({
    rawNodes,
    triples: [1, 2, 1],
    rawPositions,
  });
  graph.isOpen = false;
  graph.wakeSimulation = () => {
    wakeCalls++;
  };
  graph.startIdleWarmup = () => {
    idleCalls++;
  };

  // Background prewarm with Rust layout must keep energy at 0 and skip idle warmup
  graph.rebuildActiveGraph(true, { deferWarmup: true });
  assert.equal(wakeCalls, 0);
  assert.equal(idleCalls, 0);
  assert.equal(graph.energy, 0);
  assert.equal(graph.edgeSpringK, null);

  // Opening and toggling topology filter (e.g. hiding orphans) on >1500 nodes must not wake simulation
  graph.isOpen = true;
  graph.showOrphans = false;
  graph.rebuildActiveGraph(false);
  assert.equal(wakeCalls, 0);
  assert.equal(graph.energy, 0);
  assert.equal(graph.edgeSpringK, null);
});

test("mega-hub 2D overlay batches strokes, arrowheads, neighbor circles, and caps collision-free weight badges", () => {
  const prevDoc = globalThis.document;
  const prevGetCS = globalThis.getComputedStyle;
  globalThis.document = { documentElement: { getAttribute: () => "dark" } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });

  try {
    const neighborCount = 60;
    const rawNodes = [makeNode("hub", "Mega Hub")];
    const triples = [];
    for (let i = 1; i <= neighborCount; i++) {
      rawNodes.push(makeNode(`nb${i}`, `Neighbor ${i}`));
      // All weak edges of weight 2, distributed across distinct angles around the hub
      triples.push(0, i, 2);
    }

    const graph = createGraphHarness({ rawNodes, triples });
    graph.camera = { x: 0, y: 0, zoom: 0.6 };
    graph.rebuildActiveGraph(true);

    // Position nodes cleanly far apart on a large ring (radius 400 -> screen radius 240 px, well separated)
    graph.nodes[0].x = 0;
    graph.nodes[0].y = 0;
    for (let i = 1; i <= neighborCount; i++) {
      const a = ((i - 1) / neighborCount) * Math.PI * 2;
      graph.nodes[i].x = Math.cos(a) * 400;
      graph.nodes[i].y = Math.sin(a) * 400;
    }
    graph.hoveredNodeId = "hub";

    let overlayStrokeCalls = 0;
    let overlayFillCalls = 0;
    let inPillPhase = false;
    const badgeTexts = [];
    const noop = () => {};
    graph.ctx = {
      save: noop,
      restore: noop,
      setTransform: noop,
      clearRect: noop,
      createRadialGradient: () => ({ addColorStop: noop }),
      fillRect: noop,
      translate: noop,
      scale: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      stroke: () => {
        if (!inPillPhase) overlayStrokeCalls++;
      },
      fill: () => {
        if (!inPillPhase) overlayFillCalls++;
      },
      closePath: noop,
      quadraticCurveTo: noop,
      setLineDash: noop,
      set font(v) {
        if (String(v).includes("monospace") || String(v).includes("Segoe UI")) {
          inPillPhase = true;
        }
      },
      measureText: (t) => ({ width: t.length * 6 }),
      fillText: (text) => {
        if (String(text).startsWith("×")) badgeTexts.push(text);
      },
    };

    graph.draw();

    // 60 edges + 60 arrowheads + 60 neighbor circles batched into <= 6 strokes and <= 6 fills
    assert.ok(overlayStrokeCalls <= 6, `Expected batched overlay strokes (<= 6), got ${overlayStrokeCalls}`);
    assert.ok(overlayFillCalls <= 6, `Expected batched overlay fills (<= 6), got ${overlayFillCalls}`);
    // Badges are capped at 28
    assert.ok(badgeTexts.length <= 28, `Expected <= 28 weight badges, got ${badgeTexts.length}`);
    assert.ok(badgeTexts.length > 10, `Expected separated badges to render, got ${badgeTexts.length}`);

    // Now stack 40 badges with varying weights near the same coordinate and verify highest weights win
    for (let i = 1; i <= 40; i++) {
      graph.rawEdgeTriples[(i - 1) * 3 + 2] = i + 1;
    }
    graph.rebuildActiveGraph(true);
    graph.nodes[0].x = -200;
    graph.nodes[0].y = 0;
    for (let i = 1; i <= 40; i++) {
      graph.nodes[i].x = 200;
      graph.nodes[i].y = (i % 2) * 0.5;
    }
    for (let i = 41; i <= neighborCount; i++) {
      graph.nodes[i].x = 5000; // offscreen
      graph.nodes[i].y = 5000;
    }
    inPillPhase = false;
    badgeTexts.length = 0;
    graph.draw();
    assert.equal(badgeTexts.length, 1);
    assert.equal(badgeTexts[0], "×41");
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetCS;
  }
});

test("GraphView.clearData disposes WebGL2 renderer and replaces glCanvasEl on vault switch", () => {
  let disposed = 0;
  let replacedWith = null;
  const freshCanvas = { nodeName: "CANVAS" };
  const fakeGlCanvas = {
    parentNode: {},
    cloneNode: (deep) => {
      assert.equal(deep, false);
      return freshCanvas;
    },
    replaceWith: (next) => {
      replacedWith = next;
    },
  };
  const fakeGraph = {
    _prewarmTimer: null,
    _gpuReleaseTimer: setTimeout(() => {}, 10000),
    glRenderer: {
      dispose: () => {
        disposed++;
      },
    },
    glCanvasEl: fakeGlCanvas,
    canvasEl: null,
    rawIdxByNormId: new Map(),
    folderIndexMap: new Map(),
    communityLabelMap: new Map(),
    communityAnchors: new Map(),
    nodeMap: new Map(),
    statsEl: null,
    sideStatsEl: null,
    legendEl: null,
    inspectorEl: null,
    sideFooterEl: null,
    cancelIdleWarmup: () => {},
    resetToDefault: () => {},
  };

  GraphView.prototype.clearData.call(fakeGraph);
  assert.equal(disposed, 1);
  assert.equal(fakeGraph.glRenderer, null);
  assert.equal(fakeGraph._gpuReleaseTimer, null);
  assert.equal(replacedWith, freshCanvas);
  assert.equal(fakeGraph.glCanvasEl, freshCanvas);
});
