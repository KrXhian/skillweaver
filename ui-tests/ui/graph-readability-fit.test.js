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
import {
  FOLDER_PALETTE_AFTERNOON,
  FOLDER_PALETTE_MORNING,
  FOLDER_PALETTE_NIGHT,
  parseColorRgb,
  rectHitsCircle,
  rectsOverlap,
} from "../../ui/graph/utils.js";

function relLum({ r, g, b }) {
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(c1, c2) {
  const l1 = relLum(c1);
  const l2 = relLum(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositeRgba(fgStr, bgStr) {
  const m = fgStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  const bg = parseColorRgb(bgStr);
  if (!m) return parseColorRgb(fgStr);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  return {
    r: Number(m[1]) * a + bg.r * (1 - a),
    g: Number(m[2]) * a + bg.g * (1 - a),
    b: Number(m[3]) * a + bg.b * (1 - a),
  };
}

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
    save() {
      ops.push({ type: "save", alpha: this.globalAlpha });
    },
    restore() {
      ops.push({ type: "restore" });
    },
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

test("Graph folder palettes and special dots meet >= 3:1 and rest labels meet >= 4.5:1 in all 3 themes", () => {
  const checks = [
    ["morning", FOLDER_PALETTE_MORNING],
    ["afternoon", FOLDER_PALETTE_AFTERNOON],
    ["night", FOLDER_PALETTE_NIGHT],
  ];
  for (const [timeKey, palette] of checks) {
    withTheme(timeKey, () => {
      const dummy = Object.create(GraphView.prototype);
      const colors = dummy.getThemeColors();
      const bg = parseColorRgb(colors.bgCanvas);
      const pill = compositeRgba(colors.pillBg, colors.bgCanvas);

      palette.forEach((hex, idx) => {
        const cr = contrastRatio(parseColorRgb(hex), bg);
        assert.ok(cr >= 3.0, `${timeKey} folder[${idx}] ${hex} contrast ${cr.toFixed(2)}:1 < 3.0:1`);
      });

      for (const dotKey of ["rootColor", "ghostColor", "skillColor"]) {
        const cr = contrastRatio(parseColorRgb(colors[dotKey]), bg);
        assert.ok(cr >= 3.0, `${timeKey} ${dotKey} ${colors[dotKey]} contrast ${cr.toFixed(2)}:1 < 3.0:1`);
      }

      for (const txtKey of ["textPrimary", "ghostColor", "skillColor"]) {
        const cr = contrastRatio(parseColorRgb(colors[txtKey]), pill);
        assert.ok(cr >= 4.5, `${timeKey} label ${txtKey} ${colors[txtKey]} contrast ${cr.toFixed(2)}:1 < 4.5:1`);
      }
    });
  }
});

test("Local graph rest draw uses pillAlpha=1, full folder hop-1 color, and avoids edges/dots/label overlaps", () => {
  withTheme("morning", () => {
    const { ctx, ops } = makeMockCtx();
    const g = Object.create(GraphView.prototype);
    g.ctx = ctx;
    g.canvasEl = {};
    g.glRenderer = null;
    g.emptyOverlayEl = null;
    g.width = 340;
    g.height = 420;
    g.dpr = 1;
    g.displayMode = "side";
    g.localMode = true;
    g.clusterMode = false;
    g.hoveredNodeId = null;
    g.selectedNodeId = null;
    g.hoveredFolderGroup = null;
    g.camera = { x: 0, y: 0, zoom: 1 };
    g.cameraAnim = null;
    g.folderIndexMap = new Map([["alpha", 0], ["beta", 1]]);
    g.getCurrentFile = () => "hub.md";

    const nodes = [
      { id: "hub.md", label: "Hub Note", x: 0, y: 0, exists: true, kind: "note", groupKey: "folder:alpha", folder: "alpha", visDegree: 3, pagerank: 0.4, _idx: 0 },
      { id: "left.md", label: "Questions and Answers", x: -135, y: -20, exists: true, kind: "note", groupKey: "folder:beta", folder: "beta", visDegree: 1, pagerank: 0.2, _idx: 1 },
      { id: "ghost.md", label: "Missing Ghost", x: 100, y: -60, exists: false, kind: "ghost", groupKey: "__ghost__", folder: "", visDegree: 1, pagerank: 0.1, _idx: 2 },
      { id: "hop2.md", label: "Second Level", x: 0, y: 120, exists: true, kind: "note", groupKey: "folder:alpha", folder: "alpha", visDegree: 1, pagerank: 0.1, _idx: 3 },
      { id: "blocked.md", label: "Blocked Label", x: 0, y: 20, exists: true, kind: "note", groupKey: "folder:beta", folder: "beta", visDegree: 1, pagerank: 0.05, _idx: 4 },
    ];
    g.nodes = nodes;
    g.nodeMap = new Map(nodes.map((n) => [n.id, n]));
    g.rawNodes = nodes;
    g.vaultNodeCount = nodes.length;
    g.edgeCount = 0;
    g.edgeSrc = new Int32Array(0);
    g.edgeDst = new Int32Array(0);
    g.edgeFwdW = new Uint16Array(0);
    g.edgeBwdW = new Uint16Array(0);
    g.edgeFlags = new Uint8Array(0);
    g.relevanceMap = new Map([
      ["hub.md", { hop: 0, score: 1, strength: "strong", mutual: true }],
      ["left.md", { hop: 1, score: 0.7, strength: "weak", mutual: false }],
      ["ghost.md", { hop: 1, score: 0.6, strength: "weak", mutual: false }],
      ["hop2.md", { hop: 2, score: 0.3, strength: "weak", mutual: false }],
      ["blocked.md", { hop: 2, score: 0.25, strength: "weak", mutual: false }],
    ]);

    g.fitToView(false);
    g.draw();

    const textOps = ops.filter((o) => o.type === "fillText");
    assert.ok(textOps.length >= 3, "Expected visible labels");
    for (const op of textOps) {
      assert.equal(op.alpha, 1, `Label "${op.text}" must render at pillAlpha=1 at rest`);
    }

    const drawn = g._lastDrawnLabels;
    assert.ok(Array.isArray(drawn) && drawn.length >= 3);
    const dots = g.canvasEl._swLastVisibleDots;
    for (let i = 0; i < drawn.length; i++) {
      const r = drawn[i];
      assert.ok(r.x >= 6 - 0.01, `Label "${r.label}" left edge ${r.x} crossed panel margin`);
      assert.ok(r.x + r.w <= g.width - 6 + 0.01, `Label "${r.label}" right edge ${r.x + r.w} crossed panel margin`);
      assert.ok(r.y >= 6 - 0.01, `Label "${r.label}" top edge ${r.y} crossed panel margin`);
      assert.ok(r.y + r.h <= g.height - 6 + 0.01, `Label "${r.label}" bottom edge ${r.y + r.h} crossed panel margin`);
      for (let j = i + 1; j < drawn.length; j++) {
        assert.equal(rectsOverlap(r, drawn[j], 4.5, 3.5), false, `Labels "${r.label}" and "${drawn[j].label}" overlapped`);
      }
      if (!r.isCurrent) {
        for (const c of dots) {
          assert.equal(rectHitsCircle(r, c.x, c.y, c.r + 2.5), false, `Label "${r.label}" overlapped dot ${c.id}`);
        }
      }
    }

    // Verify hop-1 folder note uses its exact full folder color (not neutral blend)
    const colors = g.getThemeColors();
    assert.equal(g.nodeColor(nodes[1], colors), FOLDER_PALETTE_MORNING[1]);
    // Verify leftmost long name stayed completely inside the side panel after fitToView
    const leftLabel = drawn.find((d) => d.id === "left.md");
    assert.ok(leftLabel, "Leftmost long name should fit and remain visible after fitToView");
    assert.ok(leftLabel.x >= 6, `Questions and Answers crossed left edge: ${leftLabel.x}`);
  });
});
