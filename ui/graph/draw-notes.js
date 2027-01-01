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

import { blendColors, colorWithAlpha } from "./utils.js";

/**
 * World-space note dots across all three size paths (small, 501-1500 batched, >1500 WebGL overlay).
 */
export function drawNotes(graph, frame) {
  const {
    ctx,
    colors,
    currentFile,
    activeCurrentId,
    focusId,
    focusNeighbors,
    folderHover,
    hasActiveRest,
    isWholeVaultRest,
    useWebGL,
    zoom,
    viewMinX,
    viewMaxX,
    viewMinY,
    viewMaxY,
    largeGraph,
  } = frame;
  // 2. Draw visible nodes in viewport (batched by color/alpha on large graphs, priority nodes on top)
  const visibleNodes = frame.visibleNodes;
  const nodeMargin = 28 / Math.max(0.08, zoom);
  frame.nodeMargin = nodeMargin;
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (
      node.x + nodeMargin < viewMinX ||
      node.x - nodeMargin > viewMaxX ||
      node.y + nodeMargin < viewMinY ||
      node.y - nodeMargin > viewMaxY
    ) {
      continue;
    }
    visibleNodes.push(node);
  }

  const zoomScale = Math.max(0.75, zoom);
  let drawOrder = visibleNodes;
  if (useWebGL) {
    const specialNodes = [];
    for (let i = 0; i < visibleNodes.length; i++) {
      const node = visibleNodes[i];
      const isHovered = node.id === graph.hoveredNodeId;
      const isSelected = graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId;
      const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
      const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
      if (
        isCurrent ||
        isHovered ||
        isSelected ||
        isNeighbor ||
        (node.kind === "skill" && !hasActiveRest)
      ) {
        specialNodes.push(node);
      }
    }
    drawOrder = specialNodes;
  } else if (largeGraph) {
    const specialNodes = [];
    const nodeBuckets = new Map();

    for (let i = 0; i < visibleNodes.length; i++) {
      const node = visibleNodes[i];
      const isHovered = node.id === graph.hoveredNodeId;
      const isSelected = graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId;
      const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
      const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
      const r = graph.nodeRadius(node, currentFile);
      const isGhost = !node.exists || node.kind === "ghost";

      if (
        isCurrent ||
        isHovered ||
        isSelected ||
        isNeighbor ||
        (node.kind === "skill" && !hasActiveRest) ||
        (isGhost && r * zoom >= 4.5)
      ) {
        specialNodes.push(node);
        continue;
      }

      const matchesFolderHover = folderHover && node.groupKey === folderHover;
      const isDimmed = Boolean((focusId && !isNeighbor) || (folderHover && !matchesFolderHover));
      const baseGroupCol = graph.nodeColor(node, colors);

      let nodeAlpha;
      let nodeCol;
      if (isWholeVaultRest) {
        const rel = graph.relevanceMap?.get(node.id);
        const hop = rel?.hop ?? 3;
        nodeAlpha = isGhost ? 0.80 : hop === 1 ? 1 : 0.90;
        nodeCol = baseGroupCol;
      } else if (hasActiveRest) {
        const rel = graph.relevanceMap?.get(node.id);
        const hop = rel?.hop ?? 3;
        if (hop === 1) {
          nodeAlpha = isGhost ? 0.95 : 1;
          nodeCol = baseGroupCol;
        } else if (hop === 2) {
          nodeAlpha = isGhost ? 0.68 : 0.72;
          nodeCol = blendColors(colors.neutralNode, baseGroupCol, 0.45);
        } else {
          nodeAlpha = graph.displayMode === "side" ? 0.45 : 0.50;
          nodeCol = colors.neutralNode;
        }
      } else if (isGhost) {
        nodeAlpha = isDimmed ? 0.30 : 0.45;
        nodeCol = baseGroupCol;
      } else {
        nodeAlpha = isDimmed ? 0.55 : 1;
        nodeCol = baseGroupCol;
      }

      const qAlpha = Math.round(nodeAlpha * 20) / 20;
      const bucketKey = `${nodeCol}|${qAlpha}`;
      let bucket = nodeBuckets.get(bucketKey);
      if (!bucket) {
        bucket = { color: nodeCol, alpha: qAlpha, items: [] };
        nodeBuckets.set(bucketKey, bucket);
      }
      bucket.items.push(node.x, node.y, r);
    }

    const useRectDots = zoom < 0.32;
    for (const bucket of nodeBuckets.values()) {
      ctx.globalAlpha = bucket.alpha;
      ctx.fillStyle = bucket.color;
      const items = bucket.items;
      if (useRectDots) {
        for (let j = 0; j < items.length; j += 3) {
          const nx = items[j];
          const ny = items[j + 1];
          const nr = items[j + 2];
          ctx.fillRect(nx - nr, ny - nr, nr * 2, nr * 2);
        }
      } else {
        ctx.beginPath();
        for (let j = 0; j < items.length; j += 3) {
          const nx = items[j];
          const ny = items[j + 1];
          const nr = items[j + 2];
          ctx.moveTo(nx + nr, ny);
          ctx.arc(nx, ny, nr, 0, Math.PI * 2);
        }
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    drawOrder = specialNodes;
  }

  drawOrder.sort((a, b) => {
    const rank = (n) =>
      n.id === graph.hoveredNodeId
        ? 5
        : n.id === activeCurrentId
          ? 4
          : graph.displayMode === "fullscreen" && n.id === graph.selectedNodeId
            ? 3
            : n.kind === "skill"
              ? 1
              : 0;
    return rank(a) - rank(b);
  });

  if (drawOrder.length > 40 && !hasActiveRest && !folderHover) {
    const plainNeighborFillBuckets = new Map();
    const plainNeighborRingCoords = [];
    const specialOnly = [];
    for (let i = 0; i < drawOrder.length; i++) {
      const node = drawOrder[i];
      const isHovered = node.id === graph.hoveredNodeId;
      const isSelected = graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId;
      const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
      const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
      if (
        isNeighbor &&
        !isCurrent &&
        !isHovered &&
        !isSelected &&
        node.exists &&
        node.kind !== "ghost" &&
        node.kind !== "skill"
      ) {
        const r = graph.nodeRadius(node, currentFile);
        const col = graph.nodeColor(node, colors);
        let arr = plainNeighborFillBuckets.get(col);
        if (!arr) {
          arr = [];
          plainNeighborFillBuckets.set(col, arr);
        }
        arr.push(node.x, node.y, r);
        plainNeighborRingCoords.push(node.x, node.y, r);
      } else {
        specialOnly.push(node);
      }
    }
    if (plainNeighborRingCoords.length > 0) {
      ctx.save();
      ctx.globalAlpha = 1;
      for (const [col, items] of plainNeighborFillBuckets.entries()) {
        ctx.fillStyle = col;
        ctx.beginPath();
        for (let j = 0; j < items.length; j += 3) {
          const nx = items[j];
          const ny = items[j + 1];
          const nr = items[j + 2];
          ctx.moveTo(nx + nr, ny);
          ctx.arc(nx, ny, nr, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      ctx.lineWidth = 1.6 / zoomScale;
      ctx.strokeStyle = colors.bgCanvas;
      ctx.beginPath();
      for (let j = 0; j < plainNeighborRingCoords.length; j += 3) {
        const nx = plainNeighborRingCoords[j];
        const ny = plainNeighborRingCoords[j + 1];
        const nr = plainNeighborRingCoords[j + 2];
        ctx.moveTo(nx + nr, ny);
        ctx.arc(nx, ny, nr, 0, Math.PI * 2);
      }
      ctx.stroke();
      ctx.restore();
    }
    drawOrder = specialOnly;
  }

  for (let i = 0; i < drawOrder.length; i++) {
    const node = drawOrder[i];
    const isHovered = node.id === graph.hoveredNodeId;
    const isSelected = graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId;
    const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
    const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
    const matchesFolderHover = folderHover && node.groupKey === folderHover;
    const isDimmed = Boolean(
      (focusId && !isHovered && !isSelected && !isNeighbor) ||
        (folderHover && !matchesFolderHover)
    );
    const baseGroupCol = graph.nodeColor(node, colors);
    const r = graph.nodeRadius(node, currentFile);
    const rel = graph.relevanceMap?.get(node.id);

    let nodeAlpha;
    let nodeCol;
    if (isCurrent) {
      nodeAlpha = isDimmed ? 0.60 : 1;
      nodeCol =
        node.kind === "skill"
          ? colors.skillColor
          : !node.exists || node.kind === "ghost"
            ? colors.ghostColor
            : colors.accent;
    } else if (isWholeVaultRest) {
      const hop = rel?.hop ?? 3;
      nodeAlpha = node.exists ? (hop === 1 ? 1 : 0.90) : 0.80;
      nodeCol = baseGroupCol;
    } else if (hasActiveRest) {
      const hop = rel?.hop ?? 3;
      const isGhost = !node.exists || node.kind === "ghost";
      if (hop === 1) {
        nodeAlpha = isGhost ? 0.95 : 1;
        nodeCol = baseGroupCol;
      } else if (hop === 2) {
        nodeAlpha = isGhost ? 0.68 : 0.72;
        nodeCol = blendColors(colors.neutralNode, baseGroupCol, 0.45);
      } else {
        nodeAlpha = graph.displayMode === "side" ? 0.45 : 0.50;
        nodeCol = colors.neutralNode;
      }
    } else {
      nodeAlpha = isDimmed ? (node.exists ? 0.55 : 0.30) : node.exists ? 1 : 0.78;
      nodeCol = baseGroupCol;
    }

    ctx.save();
    ctx.globalAlpha = nodeAlpha;

    // Flat crisp nodes: zero outer glow or radial aura in all three themes (including Night).

    if (!node.exists || node.kind === "ghost") {
      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fillStyle = colorWithAlpha(
        nodeCol,
        hasActiveRest && !isWholeVaultRest ? 0.12 : colors.isLight ? 0.10 : 0.14
      );
      ctx.fill();
      ctx.setLineDash([2.8, 2.8]);
      ctx.lineWidth = 1.5 / Math.max(0.7, zoom);
      ctx.strokeStyle = nodeCol;
      ctx.stroke();
    } else {
      // Skill orbit ring appears only on current note, hover/selection, or when no note is open
      if (node.kind === "skill" && (isCurrent || !hasActiveRest)) {
        ctx.beginPath();
        ctx.arc(node.x, node.y, r + 3.2 / zoomScale, 0, Math.PI * 2);
        ctx.lineWidth = 1.2 / zoomScale;
        ctx.strokeStyle = colors.skillColor;
        ctx.globalAlpha = isDimmed && !isCurrent ? 0.1 : 0.55;
        ctx.stroke();
        ctx.globalAlpha = nodeAlpha;
      }

      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fillStyle = nodeCol;
      ctx.fill();

      if (isCurrent) {
        ctx.lineWidth = 2.0 / zoomScale;
        ctx.strokeStyle = colors.bgCanvas;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(node.x, node.y, r + (node.kind === "skill" ? 5.2 : 4.2) / zoomScale, 0, Math.PI * 2);
        ctx.lineWidth = 2.1 / zoomScale;
        ctx.strokeStyle = colors.accent;
        ctx.stroke();
      } else if (!hasActiveRest && (isHovered || isSelected || isNeighbor)) {
        ctx.lineWidth = (isHovered || isSelected ? 2.4 : 1.6) / zoomScale;
        ctx.strokeStyle = colors.bgCanvas;
        ctx.stroke();
      }

      if (node.kind === "skill" && (isCurrent || !hasActiveRest || (rel?.hop ?? 3) <= 1)) {
        const d = r * 0.46;
        ctx.fillStyle = colors.isLight ? "#ffffff" : "#18181b";
        ctx.beginPath();
        ctx.moveTo(node.x, node.y - d);
        ctx.lineTo(node.x + d, node.y);
        ctx.lineTo(node.x, node.y + d);
        ctx.lineTo(node.x - d, node.y);
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }

}
