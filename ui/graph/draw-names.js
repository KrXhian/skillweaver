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

import {
  colorWithAlpha,
  rectHitsCircle,
  rectsOverlap,
  roundRectPath,
} from "./utils.js";

/**
 * Screen-space midpoint citation count badges and collision-free note name pills.
 */
export function drawNames(graph, frame) {
  const {
    ctx,
    colors,
    currentFile,
    currentNode,
    activeCurrentId,
    focusId,
    focusNeighbors,
    folderHover,
    hasActiveRest,
    zoom,
    viewMinX,
    viewMaxX,
    viewMinY,
    viewMaxY,
    largeGraph,
    nodeMargin,
    weightBadges,
    visibleNodes,
  } = frame;
  // 2.5 Focused midpoint citation count badges (e.g. ×3), prioritized & collision-free
  if (weightBadges.length > 0) {
    if (weightBadges.length > 1) {
      weightBadges.sort((a, b) => b.weight - a.weight);
    }
    const placedBadgeRects = [];
    const MAX_WEIGHT_BADGES = 28;
    ctx.save();
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const b of weightBadges) {
      if (placedBadgeRects.length >= MAX_WEIGHT_BADGES) break;
      const s = graph.worldToScreen(b.x, b.y);
      const w = ctx.measureText(b.text).width + 10;
      const h = 16;
      const rect = { x: s.x - w / 2, y: s.y - h / 2, w, h };
      if (
        rect.x + rect.w < 0 ||
        rect.x > graph.width ||
        rect.y + rect.h < 0 ||
        rect.y > graph.height
      ) {
        continue;
      }
      let collides = false;
      for (let j = 0; j < placedBadgeRects.length; j++) {
        if (rectsOverlap(rect, placedBadgeRects[j], 3, 3)) {
          collides = true;
          break;
        }
      }
      if (collides) continue;
      placedBadgeRects.push(rect);
      roundRectPath(ctx, rect.x, rect.y, w, h, 8);
      ctx.fillStyle = colors.pillBg;
      ctx.fill();
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = b.color;
      ctx.stroke();
      ctx.fillStyle = b.color;
      ctx.fillText(b.text, s.x, s.y);
    }
    ctx.restore();
  }

  // 3. Screen-space collision-free frosted label pills
  const fontSize = Math.max(10.5, Math.min(12.5, 11.5 * Math.pow(Math.max(0.1, zoom), 0.12)));
  const placedRects = [];
  const drawnLabels = [];
  const pillHeight = fontSize + 8;
  const EDGE_MARGIN = 6;

  const nodeCircles = [];
  for (let i = 0; i < visibleNodes.length; i++) {
    const vn = visibleNodes[i];
    const vs = graph.worldToScreen(vn.x, vn.y);
    const vr = graph.nodeRadius(vn, currentFile) * zoom;
    if (
      vs.x + vr < -32 ||
      vs.x - vr > graph.width + 32 ||
      vs.y + vr < -32 ||
      vs.y - vr > graph.height + 32
    ) {
      continue;
    }
    nodeCircles.push({ id: vn.id, x: vs.x, y: vs.y, r: vr });
  }

  let labelCandidates;
  const zoomShowsAllLabels = zoom >= 0.45 || (graph.nodes.length <= 28 && zoom >= 0.28);
  if (!zoomShowsAllLabels) {
    const quickSet = new Set();
    labelCandidates = [];
    const pushQuick = (n) => {
      if (!n || quickSet.has(n.id)) return;
      quickSet.add(n.id);
      labelCandidates.push(n);
    };
    if (graph.hoveredNodeId) pushQuick(graph.nodeMap.get(graph.hoveredNodeId));
    if (activeCurrentId) pushQuick(currentNode);
    if (graph.displayMode === "fullscreen" && graph.selectedNodeId) {
      pushQuick(graph.nodeMap.get(graph.selectedNodeId));
    }
    if (focusNeighbors) {
      for (const nid of focusNeighbors) {
        pushQuick(graph.nodeMap.get(nid));
        if (labelCandidates.length >= 44) break;
      }
    }
  } else if (largeGraph && !focusId && !folderHover && !hasActiveRest && graph.nodesByPriority.length > 0) {
    labelCandidates = [];
    const prio = graph.nodesByPriority;
    for (let i = 0; i < prio.length && labelCandidates.length < 200; i++) {
      const n = prio[i];
      if (
        n.x + nodeMargin < viewMinX ||
        n.x - nodeMargin > viewMaxX ||
        n.y + nodeMargin < viewMinY ||
        n.y - nodeMargin > viewMaxY
      ) {
        continue;
      }
      labelCandidates.push(n);
    }
  } else {
    const nodeCount = Math.max(1, graph.vaultNodeCount || graph.rawNodes.length);
    labelCandidates = visibleNodes
      .filter((node) => {
        const isPriority =
          node.id === graph.hoveredNodeId ||
          node.id === activeCurrentId ||
          (graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId);
        if (isPriority) return true;
        const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
        if (isNeighbor) return true;
        if (focusId) return false;
        return zoomShowsAllLabels;
      })
      .sort((a, b) => {
        const prTie = (n) => Math.round((n.pagerank || 0) * nodeCount * 120);
        const score = (n) => {
          if (n.id === graph.hoveredNodeId) return 10000;
          if (n.id === activeCurrentId) return 9500;
          if (graph.displayMode === "fullscreen" && n.id === graph.selectedNodeId) return 9000;
          const tie = prTie(n);
          if (focusNeighbors && focusNeighbors.has(n.id)) {
            return 6000 + (n.visDegree || 0) + Math.min(450, tie);
          }
          if (folderHover && n.groupKey === folderHover) {
            return 4000 + (n.visDegree || 0) + Math.min(450, tie);
          }
          if (hasActiveRest) {
            const relItem = graph.relevanceMap?.get(n.id);
            if (relItem?.hop === 1) return 3000 + Math.round(relItem.score * 1000) + Math.min(450, tie);
            if (relItem?.hop === 2) return 1200 + Math.round(relItem.score * 500) + Math.min(450, tie);
          }
          if (n.kind === "skill") return 1500 + (n.visDegree || 0) + Math.min(450, tie);
          return (n.visDegree || 0) * 10 + tie + (n.exists ? 1 : 0);
        };
        return score(b) - score(a);
      });
  }
  const maxLabelsToTest = Math.min(labelCandidates.length, 240);

  for (let i = 0; i < maxLabelsToTest; i++) {
    const node = labelCandidates[i];
    const isHovered = node.id === graph.hoveredNodeId;
    const isSelected = graph.displayMode === "fullscreen" && node.id === graph.selectedNodeId;
    const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
    const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
    const isPriority = isHovered || isSelected || isCurrent;
    const rel = graph.relevanceMap?.get(node.id);

    if (
      hasActiveRest &&
      !graph.localMode &&
      graph.displayMode === "side" &&
      !isCurrent &&
      (rel?.hop ?? 3) >= 2 &&
      graph.camera.zoom < 0.95
    ) {
      continue;
    }

    const zoomVisible =
      isPriority ||
      isNeighbor ||
      graph.camera.zoom >= 0.45 ||
      (graph.nodes.length <= 28 && graph.camera.zoom >= 0.28);
    if (!zoomVisible) continue;

    const screen = graph.worldToScreen(node.x, node.y);
    const rScreen = graph.nodeRadius(node, currentFile) * graph.camera.zoom;
    const maxLen = graph.displayMode === "side" && !isPriority ? 22 : 34;
    const rawLabel =
      node.label.length > maxLen ? `${node.label.slice(0, maxLen - 1)}…` : node.label;

    ctx.font = `${isCurrent ? 600 : 500} ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    const textWidth = ctx.measureText(rawLabel).width;
    const leadDotSpace = isCurrent ? 10 : 0;
    const pillWidth = textWidth + 12 + leadDotSpace;
    const gap = isCurrent ? 9 : 6;
    const maxClampShift = pillWidth * 0.45 + rScreen;
    const minXAllowed = EDGE_MARGIN;
    const maxXAllowed = graph.width - EDGE_MARGIN - pillWidth;

    const fitsInPanel = (rect) =>
      rect.x >= EDGE_MARGIN &&
      rect.x + rect.w <= graph.width - EDGE_MARGIN &&
      rect.y >= EDGE_MARGIN &&
      rect.y + rect.h <= graph.height - EDGE_MARGIN;

    const hitsPlaced = (rect) => {
      for (let rIdx = 0; rIdx < placedRects.length; rIdx++) {
        if (rectsOverlap(rect, placedRects[rIdx], 5, 4)) return true;
      }
      return false;
    };

    const hitsAnyDot = (rect) => {
      for (let cIdx = 0; cIdx < nodeCircles.length; cIdx++) {
        const c = nodeCircles[cIdx];
        if (rectHitsCircle(rect, c.x, c.y, c.r + 3)) return true;
      }
      return false;
    };

    const centeredX = screen.x - pillWidth / 2;
    const clampedX = Math.max(minXAllowed, Math.min(maxXAllowed, centeredX));
    const belowY = screen.y + rScreen + gap;
    const aboveY = screen.y - rScreen - gap - pillHeight;
    const candidates = [{ x: centeredX, y: belowY, w: pillWidth, h: pillHeight }];
    if (maxXAllowed >= minXAllowed && Math.abs(clampedX - centeredX) > 0.5 && Math.abs(clampedX + pillWidth / 2 - screen.x) <= maxClampShift) {
      candidates.push({ x: clampedX, y: belowY, w: pillWidth, h: pillHeight });
    }
    candidates.push({ x: centeredX, y: aboveY, w: pillWidth, h: pillHeight });
    if (maxXAllowed >= minXAllowed && Math.abs(clampedX - centeredX) > 0.5 && Math.abs(clampedX + pillWidth / 2 - screen.x) <= maxClampShift) {
      candidates.push({ x: clampedX, y: aboveY, w: pillWidth, h: pillHeight });
    }

    let chosen = null;
    for (let k = 0; k < candidates.length; k++) {
      const cand = candidates[k];
      if (fitsInPanel(cand) && !hitsPlaced(cand) && !hitsAnyDot(cand)) {
        chosen = cand;
        break;
      }
    }

    if (!chosen && (isPriority || isNeighbor || largeGraph) && maxXAllowed >= minXAllowed) {
      for (let k = 0; k < candidates.length; k++) {
        const cand = candidates[k];
        if (fitsInPanel(cand) && !hitsPlaced(cand)) {
          chosen = cand;
          break;
        }
      }
    }

    if (!chosen && isPriority && maxXAllowed >= minXAllowed) {
      const safeY = Math.max(EDGE_MARGIN, Math.min(graph.height - EDGE_MARGIN - pillHeight, belowY));
      const clampedCand = { x: clampedX, y: safeY, w: pillWidth, h: pillHeight };
      if (fitsInPanel(clampedCand) && !hitsPlaced(clampedCand)) {
        chosen = clampedCand;
      }
    }

    if (!chosen) continue;

    const px = chosen.x;
    const py = chosen.y;
    placedRects.push(chosen);
    drawnLabels.push({
      id: node.id,
      label: rawLabel,
      x: px,
      y: py,
      w: pillWidth,
      h: pillHeight,
      hop: rel?.hop ?? 0,
      isGhost: !node.exists || node.kind === "ghost",
      isCurrent,
    });

    const matchesFolder = folderHover && node.groupKey === folderHover;
    const isDimmed = Boolean(
      (focusId && !isHovered && !isSelected && !isNeighbor) ||
        (folderHover && !matchesFolder)
    );

    let pillAlpha;
    if (isCurrent) {
      pillAlpha = isDimmed ? 0.65 : 1;
    } else if (hasActiveRest) {
      pillAlpha = 1;
    } else {
      pillAlpha = isDimmed ? 0.16 : 1;
    }

    ctx.save();
    ctx.globalAlpha = pillAlpha;
    roundRectPath(ctx, px, py, pillWidth, pillHeight, 6);
    ctx.fillStyle = isCurrent
      ? colorWithAlpha(colors.accent, colors.isLight ? 0.14 : 0.24)
      : colors.pillBg;
    ctx.fill();
    if (isCurrent) {
      ctx.fillStyle = colors.isLight ? "rgba(255, 255, 255, 0.80)" : "rgba(20, 24, 34, 0.62)";
      ctx.fill();
    }
    ctx.lineWidth = isCurrent ? 1.4 : !hasActiveRest && (isHovered || isSelected) ? 1.25 : 0.85;
    ctx.strokeStyle = isCurrent
      ? colors.accent
      : !hasActiveRest && (isHovered || isSelected)
        ? graph.nodeColor(node, colors)
        : colors.pillBorder;
    ctx.stroke();

    if (isCurrent) {
      ctx.beginPath();
      ctx.arc(px + 9, py + pillHeight / 2, 2.6, 0, Math.PI * 2);
      ctx.fillStyle = colors.accent;
      ctx.fill();
    }

    ctx.fillStyle = isPriority
      ? colors.textPrimary
      : !node.exists || node.kind === "ghost"
        ? colors.ghostColor
        : node.kind === "skill"
          ? colors.skillColor
          : colors.textPrimary;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(rawLabel, px + leadDotSpace + (pillWidth - leadDotSpace) / 2, py + pillHeight / 2);
    ctx.restore();
  }

  graph._lastDrawnLabels = drawnLabels;
  if (graph.canvasEl) {
    graph.canvasEl._swLastDrawnLabels = drawnLabels;
    graph.canvasEl._swLastVisibleDots = nodeCircles;
  }

}
