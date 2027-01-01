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

import { drawBackground, wrapCanvasText } from "./draw-background.js";
import { drawBigGraph } from "./draw-big-graph.js";
import { drawLinks } from "./draw-links.js";
import { drawNames } from "./draw-names.js";
import { drawNotes } from "./draw-notes.js";
import {
  FOLDER_PALETTE_AFTERNOON,
  FOLDER_PALETTE_MORNING,
  FOLDER_PALETTE_NIGHT,
} from "./utils.js";

export { wrapCanvasText };

function createDrawFrame() {
  return {
    ctx: null,
    colors: null,
    currentFile: null,
    currentNode: null,
    activeCurrentId: null,
    focusId: null,
    focusNode: null,
    focusNeighbors: null,
    folderHover: null,
    hasActiveRest: false,
    isWholeVaultRest: false,
    useWebGL: false,
    zoom: 1,
    viewMinX: 0,
    viewMaxX: 0,
    viewMinY: 0,
    viewMaxY: 0,
    largeGraph: false,
    nodeMargin: 0,
    weightBadges: [],
    visibleNodes: [],
  };
}

/**
 * 2D Canvas palette, node/edge styling, and draw orchestration for GraphView.
 */
export const graphRenderer2dMethods = {
  getThemeColors() {
    const timeAttr = document.documentElement.getAttribute("data-time");
    const themeAttr = document.documentElement.getAttribute("data-theme") || "light";
    const timeKey =
      timeAttr === "morning" || timeAttr === "afternoon" || timeAttr === "night"
        ? timeAttr
        : themeAttr === "dark"
          ? "night"
          : "morning";
    if (this._cachedThemeKey === timeKey && this._cachedThemeColors) {
      return this._cachedThemeColors;
    }
    const cs = getComputedStyle(document.documentElement);
    const isLight = timeKey !== "night";
    const isAfternoon = timeKey === "afternoon";
    const accent = cs.getPropertyValue("--accent").trim() || (isAfternoon ? "#c95b32" : isLight ? "#2474a6" : "#68bbe3");
    const folderPalette =
      timeKey === "afternoon"
        ? FOLDER_PALETTE_AFTERNOON
        : timeKey === "night"
          ? FOLDER_PALETTE_NIGHT
          : FOLDER_PALETTE_MORNING;
    const colors = {
      timeKey,
      isLight,
      accent,
      incomingEdge: isAfternoon ? "#3d7d8a" : isLight ? "#3d754a" : "#58b8a4",
      strongEdge: cs.getPropertyValue("--sw-graph-edge-active").trim() || accent,
      mediumEdge: accent,
      weakEdge: isAfternoon ? "#787066" : isLight ? "#6c8596" : "#8ca3b8",
      skillColor: isAfternoon ? "#a34259" : isLight ? "#8459ab" : "#d9a7c7",
      ghostColor: isLight ? "#8a4a6b" : "#f2cf7e",
      rootColor: isAfternoon ? "#526569" : isLight ? "#415c6d" : "#8ca3b8",
      neutralNode: isAfternoon ? "#a89f91" : isLight ? "#8ea3b0" : "#5c748c",
      mutedIncoming: isAfternoon ? "#635b52" : isLight ? "#415c6d" : "#8ca3b8",
      textPrimary: cs.getPropertyValue("--text-primary").trim() || "#162b38",
      textSecondary: cs.getPropertyValue("--text-secondary").trim() || "#415c6d",
      textMuted: cs.getPropertyValue("--text-muted").trim() || "#6c8596",
      bgCanvas: cs.getPropertyValue("--sw-graph-bg").trim() || cs.getPropertyValue("--bg-canvas").trim() || "#f8fbfd",
      graphGrid: cs.getPropertyValue("--sw-graph-grid").trim() || (isLight ? "rgba(22, 43, 56, 0.055)" : "rgba(140, 163, 184, 0.075)"),
      edgeBase: cs.getPropertyValue("--sw-graph-edge").trim() || (isLight ? "rgba(36, 116, 166, 0.24)" : "rgba(104, 187, 227, 0.22)"),
      pillBg: isAfternoon
        ? "rgba(255, 253, 249, 0.96)"
        : isLight
          ? "rgba(252, 254, 253, 0.96)"
          : "rgba(28, 40, 56, 0.95)",
      pillBorder: cs.getPropertyValue("--border-subtle").trim() || (isLight ? "rgba(22, 43, 56, 0.14)" : "rgba(140, 163, 184, 0.22)"),
      folderPalette,
    };
    this._cachedThemeKey = timeKey;
    this._cachedThemeColors = colors;
    return colors;
  },

  groupColor(groupKey, colors) {
    if (groupKey === "__ghost__") return colors.ghostColor;
    if (groupKey === "__skill__") return colors.skillColor;
    if (groupKey === "__root__" || groupKey === "__unclustered__") return colors.rootColor;
    if (groupKey.startsWith("topic:")) {
      const cid = Number(groupKey.slice(6)) || 0;
      return colors.folderPalette[Math.abs(cid) % colors.folderPalette.length];
    }
    const folderName = groupKey.slice(7);
    const idx = this.folderIndexMap.get(folderName) ?? 0;
    return colors.folderPalette[idx % colors.folderPalette.length];
  },

  nodeColor(node, colors) {
    return this.groupColor(node.groupKey || this.nodeGroupKey(node), colors);
  },

  nodeRadius(node, currentFile = null) {
    let base = node._baseRadius;
    if (base === undefined) {
      const nodeCount = Math.max(1, this.vaultNodeCount || this.rawNodes.length);
      const prRatio =
        typeof node.pagerank === "number" && node.pagerank > 0 ? node.pagerank * nodeCount : 1;
      const excessPr = Math.max(0, prRatio - 1);
      if (!node.exists || node.kind === "ghost") {
        base = 6;
      } else if (node.kind === "skill") {
        base = Math.min(
          14.5,
          6.5 + Math.sqrt(excessPr) * 2.2 + Math.sqrt(node.visDegree || 0) * 0.8
        );
      } else {
        base = Math.min(19, 6.5 + Math.sqrt(excessPr) * 3.4 + Math.sqrt(node.visDegree || 0) * 0.85);
      }
      node._baseRadius = base;
    }
    if (this.isCurrentNode(node, currentFile)) {
      return Math.max(10.5, base + 3.0);
    }
    return base;
  },

  drawArrowhead(ctx, tipX, tipY, angle, size) {
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(
      tipX - size * Math.cos(angle - Math.PI / 7),
      tipY - size * Math.sin(angle - Math.PI / 7)
    );
    ctx.lineTo(
      tipX - size * Math.cos(angle + Math.PI / 7),
      tipY - size * Math.sin(angle + Math.PI / 7)
    );
    ctx.closePath();
    ctx.fill();
  },

  draw() {
    if (!this.width || !this.height) return;
    const ctx = typeof this.ensure2dContext === "function" ? this.ensure2dContext() : this.ctx;
    if (!ctx) return;
    // Reuse one frame state object per graph instance to avoid per-frame allocations.
    const frame = this._drawFrame || (this._drawFrame = createDrawFrame());
    const colors = this.getThemeColors();
    const currentFile = this.getCurrentFile();
    const currentNode = currentFile ? this.findNodeById(currentFile) : null;
    const activeCurrentId = currentNode ? currentNode.id : null;
    const focusId = this.hoveredNodeId || (this.displayMode === "fullscreen" ? this.selectedNodeId : null);
    const focusNode = focusId ? this.findNodeById(focusId) : null;
    const focusNeighbors = focusNode ? this.getUndirectedNeighborIds(focusNode) : null;
    const folderHover = !focusId ? this.hoveredFolderGroup : null;
    const hasActiveRest = Boolean(activeCurrentId && !focusId && !folderHover && !this.clusterMode);
    const isWholeVaultRest = Boolean(hasActiveRest && !this.localMode);

    frame.ctx = ctx;
    frame.colors = colors;
    frame.currentFile = currentFile;
    frame.currentNode = currentNode;
    frame.activeCurrentId = activeCurrentId;
    frame.focusId = focusId;
    frame.focusNode = focusNode;
    frame.focusNeighbors = focusNeighbors;
    frame.folderHover = folderHover;
    frame.hasActiveRest = hasActiveRest;
    frame.isWholeVaultRest = isWholeVaultRest;
    frame.useWebGL = false;
    frame.weightBadges.length = 0;
    frame.visibleNodes.length = 0;

    ctx.save();
    try {
      if (!drawBackground(this, frame)) return;
      drawBigGraph(this, frame);

      // World space transform for edges & nodes
      ctx.save();
      ctx.translate(this.width / 2, this.height / 2);
      ctx.scale(this.camera.zoom, this.camera.zoom);
      ctx.translate(this.camera.x, this.camera.y);
      drawLinks(this, frame);
      drawNotes(this, frame);
      ctx.restore(); // End world space transform

      drawNames(this, frame);
    } finally {
      ctx.restore();
      frame.ctx = null;
      frame.currentNode = null;
      frame.focusNode = null;
      frame.focusNeighbors = null;
      frame.weightBadges.length = 0;
      frame.visibleNodes.length = 0;
    }
  },
};
