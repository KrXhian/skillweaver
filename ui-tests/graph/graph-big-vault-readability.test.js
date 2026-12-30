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
import { GraphWebGLRenderer } from "../../ui/graph-webgl.js";
import { parseColorRgb } from "../../ui/graph/utils.js";

function makeMockCtx() {
  const ops = [];
  const ctx = {
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    translate() {},
    scale() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    arc() {},
    fill() {},
    stroke() {
      ops.push({
        type: "stroke",
        alpha: this.globalAlpha,
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth,
      });
    },
    fillRect() {},
    setLineDash() {},
    measureText(text) {
      return { width: String(text || "").length * 6.5 };
    },
    fillText(text, x, y) {
      ops.push({
        type: "fillText",
        text,
        x,
        y,
        alpha: this.globalAlpha,
        fillStyle: this.fillStyle,
      });
    },
  };
  return { ctx, ops };
}

function withTheme(timeKey, fn) {
  const themes = {
    morning: {
      "--accent": "#2474a6",
      "--sw-graph-edge-active": "#2474a6",
      "--text-primary": "#162b38",
      "--text-secondary": "#415c6d",
      "--text-muted": "#4f6878",
      "--sw-graph-bg": "#f8fbfd",
      "--bg-canvas": "#fcfdfc",
      "--sw-graph-grid": "rgba(22, 43, 56, 0.055)",
      "--sw-graph-edge": "rgba(36, 116, 166, 0.26)",
      "--border-subtle": "#d7e5ee",
    },
    afternoon: {
      "--accent": "#c95b32",
      "--sw-graph-edge-active": "#c95b32",
      "--text-primary": "#242420",
      "--text-secondary": "#635b52",
      "--text-muted": "#665e54",
      "--sw-graph-bg": "#fbf8f2",
      "--bg-canvas": "#fffcf7",
      "--sw-graph-grid": "rgba(36, 36, 32, 0.05)",
      "--sw-graph-edge": "rgba(94, 143, 155, 0.28)",
      "--border-subtle": "#e2dcd0",
    },
    night: {
      "--accent": "#68bbe3",
      "--sw-graph-edge-active": "#68bbe3",
      "--text-primary": "#e9f0f6",
      "--text-secondary": "#b2c3d4",
      "--text-muted": "#9db2c6",
      "--sw-graph-bg": "#131c28",
      "--bg-canvas": "#182230",
      "--sw-graph-grid": "rgba(140, 163, 184, 0.075)",
      "--sw-graph-edge": "rgba(104, 187, 227, 0.24)",
      "--border-subtle": "#2c3d54",
    },
  };
  const vars = themes[timeKey];
  const origDoc = globalThis.document;
  const origGcs = globalThis.getComputedStyle;
  globalThis.document = {
    documentElement: {
      getAttribute(attr) {
        if (attr === "data-time") return timeKey;
        if (attr === "data-theme") return timeKey === "night" ? "dark" : "light";
        return null;
      },
    },
  };
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (name) => vars[name] || "",
  });
  try {
    return fn();
  } finally {
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origGcs;
  }
}

function makeMockWebGL2() {
  const calls = [];
  let nextId = 1;
  const makeObj = (kind) => ({ kind, id: nextId++ });
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RG32F: 0x8230,
    RG: 0x8227,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    BLEND: 0x0be2,
    ONE: 1,
    ZERO: 0,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    CONSTANT_ALPHA: 0x8003,
    COLOR_BUFFER_BIT: 0x4000,
    LINES: 0x0001,
    TRIANGLES: 0x0004,
    createShader: (type) => makeObj(`shader:${type}`),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => makeObj("program"),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    deleteProgram(p) {
      calls.push(["deleteProgram", p]);
    },
    getUniformLocation: (p, name) => ({ prog: p.id, name }),
    createTexture: () => makeObj("texture"),
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    texImage2D() {},
    texSubImage2D() {},
    deleteTexture() {},
    createVertexArray: () => makeObj("vao"),
    bindVertexArray(v) {
      calls.push(["bindVertexArray", v]);
    },
    deleteVertexArray(v) {
      calls.push(["deleteVertexArray", v]);
    },
    createBuffer: () => makeObj("buffer"),
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    enable() {},
    viewport() {},
    clearColor() {},
    clear() {},
    useProgram(p) {
      calls.push(["useProgram", p]);
    },
    uniform1i() {},
    uniform1f(loc, v) {
      calls.push(["uniform1f", loc?.name, v]);
    },
    uniform2f() {},
    uniform4f() {},
    blendColor(r, g, b, a) {
      calls.push(["blendColor", r, g, b, a]);
    },
    blendFunc(src, dst) {
      calls.push(["blendFunc", src, dst]);
    },
    drawArrays(mode, first, count) {
      calls.push(["drawArrays", mode, first, count]);
    },
    drawArraysInstanced(mode, first, count, instanceCount) {
      calls.push(["drawArraysInstanced", mode, first, count, instanceCount]);
    },
    getExtension: () => ({ loseContext() {} }),
  };
  return { gl, calls };
}

function makeGraph(nodeCount, { displayMode = "fullscreen", clusterMode = true, zoom = 1.0 } = {}) {
  const { ctx, ops } = makeMockCtx();
  const g = Object.create(GraphView.prototype);
  g.ctx = ctx;
  g.canvasEl = {};
  g.glRenderer = null;
  g.emptyOverlayEl = null;
  g.width = 1200;
  g.height = 800;
  g.dpr = 1;
  g.displayMode = displayMode;
  g.localMode = false;
  g.clusterMode = clusterMode;
  g.showArrows = true;
  g.hoveredNodeId = null;
  g.selectedNodeId = null;
  g.hoveredFolderGroup = null;
  g.camera = { x: 0, y: 0, zoom };
  g.cameraAnim = null;
  g.folderIndexMap = new Map([["alpha", 0], ["beta", 1]]);
  g.getCurrentFile = () => null;
  g._glPosBuf = new Float32Array(0);
  g._glNodeBuf = new Float32Array(0);
  g._glPosDirty = true;
  g._glEdgesDirty = true;
  g._glNodesDirty = true;

  const nodes = [];
  for (let i = 0; i < nodeCount; i++) {
    const col = i % 24;
    const row = Math.floor(i / 24);
    nodes.push({
      id: `n${i}.md`,
      label: `Note ${i}`,
      x: (col - 12) * 14,
      y: (row - 10) * 14,
      exists: true,
      kind: "note",
      groupKey: i % 2 === 0 ? "topic:0" : "topic:1",
      folder: "alpha",
      visDegree: i === 0 ? 10 : 2,
      pagerank: 1 / nodeCount,
      _idx: i,
    });
  }
  g.nodes = nodes;
  g.rawNodes = nodes;
  g.vaultNodeCount = nodes.length;
  g.nodeMap = new Map(nodes.map((n) => [n.id, n]));
  g.nodesByPriority = [...nodes];
  g.edgeCount = 0;
  g.edgeSrc = new Int32Array(0);
  g.edgeDst = new Int32Array(0);
  g.edgeFwdW = new Uint16Array(0);
  g.edgeBwdW = new Uint16Array(0);
  g.edgeFlags = new Uint8Array(0);
  g.outOffsets = new Int32Array(nodeCount + 1);
  g.outTargets = new Int32Array(0);
  g.outWeights = new Uint16Array(0);
  g.inOffsets = new Int32Array(nodeCount + 1);
  g.inTargets = new Int32Array(0);
  g.relevanceMap = new Map();
  return { g, ops, nodes };
}

function setEdges(g, edgePairs) {
  const n = g.nodes.length;
  g.edgeCount = edgePairs.length;
  g.edgeSrc = Int32Array.from(edgePairs, (e) => e[0]);
  g.edgeDst = Int32Array.from(edgePairs, (e) => e[1]);
  g.edgeFwdW = Uint16Array.from(edgePairs, (e) => e[2] ?? 1);
  g.edgeBwdW = Uint16Array.from(edgePairs, () => 0);
  g.edgeFlags = Uint8Array.from(edgePairs, (e) => e[3] ?? 0);

  const outAdj = Array.from({ length: n }, () => []);
  const inAdj = Array.from({ length: n }, () => []);
  for (const [s, d, w = 1] of edgePairs) {
    outAdj[s].push([d, w]);
    inAdj[d].push(s);
  }
  const outOffsets = new Int32Array(n + 1);
  const outTargets = [];
  const outWeights = [];
  for (let i = 0; i < n; i++) {
    outOffsets[i] = outTargets.length;
    for (const [d, w] of outAdj[i]) {
      outTargets.push(d);
      outWeights.push(w);
    }
  }
  outOffsets[n] = outTargets.length;

  const inOffsets = new Int32Array(n + 1);
  const inTargets = [];
  for (let i = 0; i < n; i++) {
    inOffsets[i] = inTargets.length;
    for (const s of inAdj[i]) {
      inTargets.push(s);
    }
  }
  inOffsets[n] = inTargets.length;

  g.outOffsets = outOffsets;
  g.outTargets = Int32Array.from(outTargets);
  g.outWeights = Uint16Array.from(outWeights);
  g.inOffsets = inOffsets;
  g.inTargets = Int32Array.from(inTargets);
}

test("Dense large graph falls back over dots for selected note, neighbors, and zoomed rest labels", () => {
  withTheme("morning", () => {
    const { g, nodes } = makeGraph(520, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    // Connect node 0 to nodes 1..5
    const neighbors = [1, 2, 3, 4, 5];
    setEdges(g, neighbors.map((d) => [0, d, 1, 0]));
    g.selectedNodeId = nodes[0].id;

    g.draw();
    const drawnIds = new Set(g._lastDrawnLabels.map((l) => l.id));
    assert.ok(drawnIds.has(nodes[0].id), "Selected note must always be named in a dense cluster");
    assert.ok(
      neighbors.some((idx) => drawnIds.has(nodes[idx].id)),
      "At least one neighbor should fall back over dots when no dot-free spot exists"
    );

    // Nothing selected, zoomed in -> top priority labels should appear instead of 0
    g.selectedNodeId = null;
    g.draw();
    assert.ok(
      g._lastDrawnLabels.length >= 10,
      `Expected >= 10 rest labels in dense zoomed large graph, got ${g._lastDrawnLabels.length}`
    );
  });
});

test("Small dense graph always names hovered/selected note while keeping dot-avoidance at rest", () => {
  withTheme("morning", () => {
    // Tightly pack 49 dots so every candidate around node 0 hits another dot
    const { g, nodes } = makeGraph(49, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    for (let i = 0; i < nodes.length; i++) {
      const col = i % 7;
      const row = Math.floor(i / 7);
      nodes[i].x = (col - 3) * 18;
      nodes[i].y = (row - 3) * 18;
    }
    // Center node is nodes[24]
    const center = nodes[24];
    g.selectedNodeId = center.id;
    g.draw();
    assert.ok(
      g._lastDrawnLabels.some((l) => l.id === center.id),
      "Selected note must show its name in a small dense graph"
    );

    // Hovered note also always shows its name
    g.selectedNodeId = null;
    g.hoveredNodeId = center.id;
    g.draw();
    assert.ok(
      g._lastDrawnLabels.some((l) => l.id === center.id),
      "Hovered note must show its name in a small dense graph"
    );

    // At rest, interior dot (completely surrounded) must still respect dot-avoidance
    g.hoveredNodeId = null;
    g.draw();
    assert.equal(
      g._lastDrawnLabels.some((l) => l.id === center.id),
      false,
      "At rest on a small graph, non-current labels must still avoid dots"
    );
  });
});

test("Selecting a note suppresses faded unrelated labels", () => {
  withTheme("morning", () => {
    const { g, nodes } = makeGraph(60, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    // Spread nodes apart so labels have plenty of space
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].x = (i % 10) * 100 - 450;
      nodes[i].y = Math.floor(i / 10) * 100 - 250;
    }
    // Node 0 linked only to node 1
    setEdges(g, [[0, 1, 1, 0]]);
    g.selectedNodeId = nodes[0].id;

    g.draw();
    const drawnIds = g._lastDrawnLabels.map((l) => l.id);
    assert.deepEqual(
      drawnIds.sort(),
      ["n0.md", "n1.md"],
      `Expected only selected and neighbor labels, got: ${drawnIds.join(", ")}`
    );
  });
});

test("GraphWebGLRenderer applies single/two-slice line cap and disposes cap resources", () => {
  const { gl, calls } = makeMockWebGL2();
  const canvas = { width: 100, height: 100, getContext: () => gl };
  const renderer = new GraphWebGLRenderer(canvas);
  assert.equal(renderer.supported, true);
  assert.ok(renderer.capProgram, "capProgram must be created");
  assert.ok(renderer.capVao, "capVao must be created");

  renderer.edgeCount = 100;
  renderer.nodeCount = 20;

  // Single cap pass
  calls.length = 0;
  renderer.render(0, 0, 1, 800, 600, 100, 1.0, null, 0.25);
  const scaleCall = calls.find((c) => c[0] === "uniform1f" && c[1] === "u_edgeAlphaScale");
  assert.ok(scaleCall && Math.abs(scaleCall[2] - 4.0) < 1e-6, `Expected u_edgeAlphaScale = 4.0, got ${scaleCall?.[2]}`);
  const linesIdx = calls.findIndex((c) => c[0] === "drawArrays" && c[1] === gl.LINES);
  const capTriIdx = calls.findIndex((c) => c[0] === "drawArrays" && c[1] === gl.TRIANGLES && c[3] === 3);
  const nodesIdx = calls.findIndex((c) => c[0] === "drawArraysInstanced");
  assert.ok(linesIdx >= 0 && capTriIdx > linesIdx && nodesIdx > capTriIdx, "Order must be LINES -> cap TRIANGLE -> instanced nodes");
  const blendCol = calls.find((c) => c[0] === "blendColor");
  assert.deepEqual(blendCol, ["blendColor", 0, 0, 0, 0.25]);
  const capBlend = calls.find((c) => c[0] === "blendFunc" && c[1] === gl.ZERO && c[2] === gl.CONSTANT_ALPHA);
  assert.ok(capBlend, "Expected blendFunc(ZERO, CONSTANT_ALPHA)");
  const restoreBlend = calls.slice(capTriIdx).find((c) => c[0] === "blendFunc" && c[1] === gl.ONE && c[2] === gl.ONE_MINUS_SRC_ALPHA);
  assert.ok(restoreBlend, "Expected blendFunc restored to (ONE, ONE_MINUS_SRC_ALPHA)");

  // Two-slice bridge cap pass
  calls.length = 0;
  renderer.render(0, 0, 1, 800, 600, 100, 1.0, null, 0.35, 60, 0.10);
  const drawLines = calls.filter((c) => c[0] === "drawArrays" && c[1] === gl.LINES);
  assert.equal(drawLines.length, 2, "Expected two gl.LINES draws for bridge slice + intra-cluster slice");
  assert.deepEqual(drawLines[0], ["drawArrays", gl.LINES, 60, 40]);
  assert.deepEqual(drawLines[1], ["drawArrays", gl.LINES, 0, 60]);
  const blendCols = calls.filter((c) => c[0] === "blendColor");
  assert.equal(blendCols.length, 2);
  assert.ok(Math.abs(blendCols[0][4] - 0.10 / 0.35) < 1e-6);
  assert.ok(Math.abs(blendCols[1][4] - 0.35) < 1e-6);

  // Dispose cleans up cap program and VAO
  calls.length = 0;
  const capProg = renderer.capProgram;
  const capVao = renderer.capVao;
  renderer.dispose();
  assert.ok(calls.some((c) => c[0] === "deleteProgram" && c[1] === capProg), "dispose must delete capProgram");
  assert.ok(calls.some((c) => c[0] === "deleteVertexArray" && c[1] === capVao), "dispose must delete capVao");
});

test("Renderer passes lineCap, raises dimmed dot alpha to 0.55, quiets bridge edges, and calms hub focus lines", () => {
  withTheme("morning", () => {
    const { g, nodes } = makeGraph(1600, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    // Two edges: edge 0 intra-cluster (topic:0 -> topic:0), edge 1 cross-cluster bridge (topic:0 -> topic:1)
    setEdges(g, [
      [0, 2, 1, 0],
      [0, 1, 1, 4],
    ]);

    let uploadedEdges = null;
    let uploadedNodes = null;
    const renderCalls = [];
    g.ensureGlRenderer = () => g.glRenderer;
    g.glRenderer = {
      supported: true,
      edgeCount: 4,
      uploadPositions() {},
      uploadEdges(u8, len) {
        uploadedEdges = u8.slice(0, len);
      },
      uploadNodes(f32, len) {
        uploadedNodes = f32.slice(0, len);
      },
      render(...args) {
        renderCalls.push(args);
      },
      clear() {},
    };

    // Rest state (nothing selected)
    g.draw();
    assert.ok(renderCalls.length === 1);
    assert.equal(renderCalls[0][8], 0.35, "Expected lineCap = 0.35 at rest");
    assert.equal(renderCalls[0][9], 2, "Expected bridgeVertStart = 2 (after 1 intra-cluster edge)");
    assert.equal(renderCalls[0][10], 0.10, "Expected bridgeCap = 0.10 at rest in clusterMode");

    // Verify bridge edge (second edge at byte offset 16) uses neutralNode RGB, not edgeBase
    const colors = g.getThemeColors();
    const neutral = parseColorRgb(colors.neutralNode);
    assert.equal(uploadedEdges[16 + 4], neutral.r);
    assert.equal(uploadedEdges[16 + 5], neutral.g);
    assert.equal(uploadedEdges[16 + 6], neutral.b);

    // Selected state: lineCap = 0.25, dimmed dots alpha = 0.55
    g.selectedNodeId = nodes[0].id;
    g.draw();
    assert.equal(renderCalls[1][8], 0.25, "Expected lineCap = 0.25 when a note is selected");
    assert.equal(renderCalls[1][9], 0, "Expected bridgeVertStart = 0 when a note is selected");
    assert.ok(uploadedNodes && uploadedNodes.length >= 6);
    const dimmedNodeAlpha = uploadedNodes[5];
    assert.ok(
      Math.abs(dimmedNodeAlpha - 0.55) < 1e-4,
      `Expected dimmed dot alpha 0.55 in WebGL buffer, got ${dimmedNodeAlpha}`
    );

    // High-degree hub focus lines should be calmer (lower alpha & thinner) than low-degree focus
    const low = makeGraph(40, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    setEdges(low.g, [1, 2, 3, 4, 5].map((d) => [0, d, 1, 0]));
    low.nodes[0].x = 0;
    low.nodes[0].y = 0;
    for (let i = 1; i <= 5; i++) {
      low.nodes[i].x = Math.cos(i) * 180;
      low.nodes[i].y = Math.sin(i) * 180;
    }
    low.g.selectedNodeId = low.nodes[0].id;
    low.g.draw();
    const lowStroke = low.ops.find((o) => o.type === "stroke" && o.alpha > 0.15);

    const high = makeGraph(320, { displayMode: "fullscreen", clusterMode: true, zoom: 1.0 });
    const count = 300;
    setEdges(high.g, Array.from({ length: count }, (_, i) => [0, i + 1, 1, 0]));
    high.nodes[0].x = 0;
    high.nodes[0].y = 0;
    for (let i = 1; i <= count; i++) {
      high.nodes[i].x = Math.cos(i * 0.1) * 180;
      high.nodes[i].y = Math.sin(i * 0.1) * 180;
    }
    high.g.selectedNodeId = high.nodes[0].id;
    high.g.draw();
    const highStroke = high.ops.find((o) => o.type === "stroke" && o.alpha > 0.15);

    assert.ok(lowStroke && highStroke, "Expected focus edge strokes for both low and high degree");
    assert.ok(
      highStroke.alpha < lowStroke.alpha,
      `Expected high-degree focus alpha (${highStroke.alpha}) < low-degree (${lowStroke.alpha})`
    );
    assert.ok(
      highStroke.lineWidth < lowStroke.lineWidth,
      `Expected high-degree focus lineWidth (${highStroke.lineWidth}) < low-degree (${lowStroke.lineWidth})`
    );
  });
});

test("folderHover on WebGL skips 2D edge flood and _cameraInteracting caps maxEdgeVerts", () => {
  withTheme("morning", () => {
    const { g, ops } = makeGraph(1600, { displayMode: "fullscreen", clusterMode: true, zoom: 0.6 });
    setEdges(g, [
      [0, 2, 1, 0],
      [0, 1, 1, 4],
    ]);
    let uploadedNodes = null;
    const renderCalls = [];
    g.ensureGlRenderer = () => g.glRenderer;
    g.glRenderer = {
      supported: true,
      edgeCount: 700000,
      uploadPositions() {},
      uploadEdges() {},
      uploadNodes(f32, len) {
        uploadedNodes = f32.slice(0, len);
      },
      render(...args) {
        renderCalls.push(args);
      },
      clear() {},
    };

    // 1. folderHover on WebGL must NOT flood 2D edge strokes (label pills still stroke with pillBorder)
    const colors = g.getThemeColors();
    const hoveredColor = g.groupColor("topic:0", colors);
    g.hoveredFolderGroup = "topic:0";
    g.draw();
    assert.equal(renderCalls[0][8], 0.25, "Expected lineCap = 0.25 on folderHover");
    const folderEdgeStrokes = ops.filter(
      (o) => o.type === "stroke" && (o.strokeStyle === hoveredColor || o.alpha === 0.72)
    );
    assert.equal(folderEdgeStrokes.length, 0, "Expected zero 2D folder-edge strokes on WebGL large graph");
    assert.ok(uploadedNodes && uploadedNodes.length >= 12);
    // node 0 is topic:0 (hovered, alpha 1.0), node 1 is topic:1 (dimmed, alpha 0.55)
    assert.ok(Math.abs(uploadedNodes[5] - 1.0) < 1e-4, `Expected hovered dot alpha 1.0, got ${uploadedNodes[5]}`);
    assert.ok(Math.abs(uploadedNodes[11] - 0.55) < 1e-4, `Expected dimmed dot alpha 0.55, got ${uploadedNodes[11]}`);

    // 2. _cameraInteracting caps maxEdgeVerts to 48000 at zoom > 0.40, settles back to full edgeCount
    g.hoveredFolderGroup = null;
    g._cameraInteracting = true;
    g.camera.zoom = 0.6;
    g.draw();
    assert.equal(renderCalls[1][5], 48000, "Expected maxEdgeVerts capped to 48000 while interacting at zoom > 0.40");

    g._cameraInteracting = false;
    g.draw();
    assert.equal(renderCalls[2][5], 700000, "Expected full edgeCount after interaction settles");
  });
});

test("scheduleClosedGraphRelease arms zero timers when graph was never built or opened", () => {
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const timers = new Map();
  let nextId = 1;
  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  try {
    const g = Object.create(GraphView.prototype);
    g.isOpen = false;
    g.hasBuiltGraph = false;
    g.glRenderer = null;
    g.nodes = [];
    g.rawNodes = [];
    g._gpuReleaseTimer = null;

    g.scheduleClosedGraphRelease();
    assert.equal(timers.size, 0, "Never-opened graph must not arm a 15s release timer");
    assert.equal(g._gpuReleaseTimer, null);

    // Once built, closing arms the 15s release timer normally
    g.hasBuiltGraph = true;
    g.scheduleClosedGraphRelease();
    assert.equal(timers.size, 1, "Built graph must arm release timer when closed");
    assert.equal([...timers.values()][0].ms, 15000);
    clearTimeout(g._gpuReleaseTimer);
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

