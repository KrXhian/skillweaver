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

function makeCtx() {
  let saves = 0;
  let restores = 0;
  const ctx = {
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() { saves += 1; },
    restore() { restores += 1; },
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
    stroke() {},
    fillRect() {},
    setLineDash() {},
    measureText(s) { return { width: String(s || "").length * 6 }; },
    fillText() {},
  };
  return { ctx, balance: () => saves - restores, counts: () => ({ saves, restores }) };
}

function makePalette(timeKey) {
  const isLight = timeKey !== "night";
  return {
    timeKey,
    isLight,
    accent: isLight ? "#2474a6" : "#68bbe3",
    incomingEdge: "#3d754a",
    strongEdge: isLight ? "#2474a6" : "#68bbe3",
    mediumEdge: isLight ? "#2474a6" : "#68bbe3",
    weakEdge: "#6c8596",
    skillColor: "#8459ab",
    ghostColor: isLight ? "#8a4a6b" : "#f2cf7e",
    rootColor: "#415c6d",
    neutralNode: "#8ea3b0",
    mutedIncoming: "#415c6d",
    textPrimary: isLight ? "#162b38" : "#e9f0f6",
    textSecondary: isLight ? "#415c6d" : "#b2c3d4",
    textMuted: "#6c8596",
    bgCanvas: isLight ? "#f8fbfd" : "#131c28",
    graphGrid: "rgba(22, 43, 56, 0.055)",
    edgeBase: "rgba(36, 116, 166, 0.24)",
    pillBg: isLight ? "rgba(252, 254, 253, 0.96)" : "rgba(28, 40, 56, 0.95)",
    pillBorder: "rgba(22, 43, 56, 0.14)",
    folderPalette: ["#2474a6", "#3d754a", "#c95b32", "#8459ab"],
  };
}

function makeGraph(nodeCount, timeKey, ctx) {
  const nodes = [];
  const nodeMap = new Map();
  for (let i = 0; i < nodeCount; i++) {
    const folder = `f${i % 4}`;
    const n = {
      id: `n${i}.md`,
      _idx: i,
      label: `Note ${i}`,
      x: ((i % 40) - 20) * 18,
      y: (Math.floor(i / 40) - 10) * 18,
      exists: true,
      kind: i === 2 ? "skill" : "note",
      groupKey: `folder:${folder}`,
      visDegree: 3,
      pagerank: 1 / nodeCount,
    };
    nodes.push(n);
    nodeMap.set(n.id, n);
  }
  const edgeCount = Math.min(nodeCount, 40);
  const edgeSrc = new Int32Array(edgeCount);
  const edgeDst = new Int32Array(edgeCount);
  const edgeFwdW = new Uint16Array(edgeCount);
  const edgeBwdW = new Uint16Array(edgeCount);
  const edgeFlags = new Uint8Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    edgeSrc[i] = 0;
    edgeDst[i] = (i + 1) % nodeCount;
    edgeFwdW[i] = i === 0 ? 3 : 1;
    edgeBwdW[i] = i === 1 ? 2 : 0;
    edgeFlags[i] = i === 0 ? 2 : 1;
  }

  const g = Object.create(GraphView.prototype);
  g.width = 900;
  g.height = 600;
  g.dpr = 1;
  g.camera = { x: 0, y: 0, zoom: 1 };
  g.displayMode = "fullscreen";
  g.localMode = false;
  g.clusterMode = false;
  g.showArrows = true;
  g.nodes = nodes;
  g.rawNodes = nodes;
  g.nodesByPriority = nodes.slice(0, 100);
  g.nodeMap = nodeMap;
  g.folderIndexMap = new Map([["f0", 0], ["f1", 1], ["f2", 2], ["f3", 3]]);
  g.edgeCount = edgeCount;
  g.edgeSrc = edgeSrc;
  g.edgeDst = edgeDst;
  g.edgeFwdW = edgeFwdW;
  g.edgeBwdW = edgeBwdW;
  g.edgeFlags = edgeFlags;
  g.vaultNodeCount = nodeCount;
  g.hoveredNodeId = null;
  g.selectedNodeId = null;
  g.hoveredFolderGroup = null;
  g.relevanceMap = new Map();
  g._glPosBuf = new Float32Array(0);
  g._glNodeBuf = new Float32Array(0);
  g._glPosDirty = true;
  g._glEdgesDirty = true;
  g._glNodesDirty = true;
  g.glRenderer = {
    supported: true,
    edgeCount: edgeCount * 2,
    clear() {},
    uploadPositions() {},
    uploadEdges() {},
    uploadNodes() {},
    render() {},
  };
  g.ensureGlRenderer = () => g.glRenderer;
  g.ensure2dContext = () => ctx;
  g.getCurrentFile = () => "n0.md";
  g.findNodeById = (id) => nodeMap.get(id) || null;
  g.getUndirectedNeighborIds = (n) => new Set([nodes[(n._idx + 1) % nodeCount].id]);
  g.getThemeColors = () => makePalette(timeKey);
  g.worldToScreen = (x, y) => ({ x: 450 + x, y: 300 + y });
  g.canvasEl = {};
  return g;
}

test("draw reuses one _drawFrame object and keeps save/restore balanced across all 3 sizes x 3 themes x 3 hover states", () => {
  for (const size of [30, 750, 1600]) {
    for (const theme of ["morning", "afternoon", "night"]) {
      const c = makeCtx();
      const g = makeGraph(size, theme, c.ctx);
      let firstFrame = null;
      for (const hover of ["none", "note", "folder"]) {
        g.hoveredNodeId = hover === "note" ? "n0.md" : null;
        g.hoveredFolderGroup = hover === "folder" ? "folder:f1" : null;
        g.draw();
        if (!firstFrame) firstFrame = g._drawFrame;
        assert.equal(g._drawFrame, firstFrame, "draw must reuse the same _drawFrame object");
        assert.equal(c.balance(), 0, `Unbalanced save/restore for size=${size} theme=${theme} hover=${hover}`);
        assert.equal(g._drawFrame.ctx, null, "transient ctx ref must be cleared after draw");
        assert.equal(g._drawFrame.weightBadges.length, 0);
        assert.equal(g._drawFrame.visibleNodes.length, 0);
      }
    }
  }
});
