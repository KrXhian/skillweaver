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

/**
 * World-space link lines, arrowheads, and focused midpoint citation count collection.
 */
export function drawLinks(graph, frame) {
  const {
    ctx,
    colors,
    currentFile,
    currentNode,
    activeCurrentId,
    focusId,
    focusNode,
    focusNeighbors,
    folderHover,
    hasActiveRest,
    useWebGL,
  } = frame;
  // 1. Draw single weighted edges with bidirectional (<--->) or one-way (--->) arrows
  const zoom = graph.camera.zoom;
  frame.zoom = zoom;
  const baseLineWidth = 1.05 / Math.max(0.55, zoom);
  const arrowSize = Math.min(8.2, Math.max(5.0, 6.4 / Math.pow(Math.max(0.1, zoom), 0.45)));
  const weightBadges = frame.weightBadges;
  const viewMargin = 80 / Math.max(0.04, zoom);
  const viewHalfW = (graph.width * 0.5) / zoom + viewMargin;
  const viewHalfH = (graph.height * 0.5) / zoom + viewMargin;
  const viewCenterX = -graph.camera.x;
  const viewCenterY = -graph.camera.y;
  const viewMinX = viewCenterX - viewHalfW;
  frame.viewMinX = viewMinX;
  const viewMaxX = viewCenterX + viewHalfW;
  frame.viewMaxX = viewMaxX;
  const viewMinY = viewCenterY - viewHalfH;
  frame.viewMinY = viewMinY;
  const viewMaxY = viewCenterY + viewHalfH;
  frame.viewMaxY = viewMaxY;
  const largeGraph = graph.nodes.length > 500;
  frame.largeGraph = largeGraph;
  const need2dBatches = !useWebGL && largeGraph;
  const ultraFastBgEdges = need2dBatches && zoom < 0.75;
  const minWorldLenSq = ultraFastBgEdges ? 1.44 / (zoom * zoom) : 0;
  const bgDimBatch = need2dBatches ? [] : null;
  const bgWeakBatch = need2dBatches ? [] : null;
  const bgMediumBatch = need2dBatches ? [] : null;
  const bgStrongBatch = need2dBatches ? [] : null;
  const clusterEdgeBatches = need2dBatches && graph.clusterMode ? new Map() : null;
  const clusterBridgeBatch = need2dBatches && graph.clusterMode ? [] : null;
  const pushClusterBatch = (groupKey, x1, y1, x2, y2) => {
    let arr = clusterEdgeBatches.get(groupKey);
    if (!arr) {
      arr = [];
      clusterEdgeBatches.set(groupKey, arr);
    }
    arr.push(x1, y1, x2, y2);
  };

  const edgeN = graph.edgeCount;
  const nodes = graph.nodes;
  const edgeSrc = graph.edgeSrc;
  const edgeDst = graph.edgeDst;
  const edgeFwdW = graph.edgeFwdW;
  const edgeBwdW = graph.edgeBwdW;
  const edgeFlags = graph.edgeFlags;
  const overlayStrokeBatches = new Map();
  const overlayArrowBatches = new Map();
  const focusIdx = focusNode && typeof focusNode._idx === "number" ? focusNode._idx : -1;
  const focusDeg = focusNeighbors ? focusNeighbors.size : 0;
  const currentIdx = currentNode && typeof currentNode._idx === "number" ? currentNode._idx : -1;
  const draw2dFolderEdges = Boolean(folderHover && !useWebGL);
  const skip2dEdgeLoop = useWebGL && !draw2dFolderEdges && focusIdx < 0 && currentIdx < 0;
  for (let i = 0; !skip2dEdgeLoop && i < edgeN; i++) {
    const sIdx = edgeSrc[i];
    const tIdx = edgeDst[i];
    if (
      useWebGL &&
      !draw2dFolderEdges &&
      sIdx !== focusIdx &&
      tIdx !== focusIdx &&
      sIdx !== currentIdx &&
      tIdx !== currentIdx
    ) {
      continue;
    }
    const src = nodes[sIdx];
    const dst = nodes[tIdx];
    if (!src || !dst) continue;
    const flags = edgeFlags[i];
    const bidirectional = (flags & 8) !== 0;
    const crossCommunity = (flags & 4) !== 0;
    const strength = flags & 3;
    const totalWeight = edgeFwdW[i] + edgeBwdW[i];
    const source = src.id;
    const target = dst.id;

    if (
      (src.x < viewMinX && dst.x < viewMinX) ||
      (src.x > viewMaxX && dst.x > viewMaxX) ||
      (src.y < viewMinY && dst.y < viewMinY) ||
      (src.y > viewMaxY && dst.y > viewMaxY)
    ) {
      continue;
    }

    const dx = dst.x - src.x;
    const dy = dst.y - src.y;
    const touchesFocus = Boolean(
      focusId && (source === focusId || target === focusId)
    );
    const touchesCurrent = Boolean(
      activeCurrentId && (source === activeCurrentId || target === activeCurrentId)
    );
    const isFolderEdge =
      folderHover && (src.groupKey === folderHover || dst.groupKey === folderHover);

    if (useWebGL && !touchesFocus && !touchesCurrent && !draw2dFolderEdges) {
      continue; // Rendered by WebGL2 batch above
    }

    if (ultraFastBgEdges && !touchesFocus && !touchesCurrent && !isFolderEdge) {
      if (dx * dx + dy * dy < minWorldLenSq) continue;
      if (focusId || folderHover || hasActiveRest) {
        bgDimBatch.push(src.x, src.y, dst.x, dst.y);
      } else if (graph.clusterMode) {
        if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
          pushClusterBatch(src.groupKey, src.x, src.y, dst.x, dst.y);
        } else {
          clusterBridgeBatch.push(src.x, src.y, dst.x, dst.y);
        }
      } else if (strength === 2) {
        bgStrongBatch.push(src.x, src.y, dst.x, dst.y);
      } else if (strength === 1) {
        bgMediumBatch.push(src.x, src.y, dst.x, dst.y);
      } else {
        bgWeakBatch.push(src.x, src.y, dst.x, dst.y);
      }
      continue;
    }

    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;

    const srcIsCurrent = Boolean(activeCurrentId && src.id === activeCurrentId);
    const dstIsCurrent = Boolean(activeCurrentId && dst.id === activeCurrentId);
    const srcTrim =
      graph.nodeRadius(src, currentFile) + (srcIsCurrent ? 5.5 : src.kind === "skill" ? 4.5 : 2.5);
    const dstTrim =
      graph.nodeRadius(dst, currentFile) + (dstIsCurrent ? 5.5 : dst.kind === "skill" ? 4.5 : 2.5);
    if (dist <= srcTrim + dstTrim + 4) continue;

    const ux = dx / dist;
    const uy = dy / dist;
    const angle = Math.atan2(dy, dx);
    const startTipX = src.x + ux * srcTrim;
    const startTipY = src.y + uy * srcTrim;
    const endTipX = dst.x - ux * dstTrim;
    const endTipY = dst.y - uy * dstTrim;

    const strengthColor =
      strength === 2
        ? colors.strongEdge
        : strength === 1
          ? colors.mediumEdge
          : colors.weakEdge;
    const weightWidthMult =
      1 +
      Math.min(
        1.05,
        Math.log2(Math.max(1, totalWeight)) * 0.42 + (bidirectional ? 0.14 : 0)
      );

    let strokeColor = colors.edgeBase;
    let alpha = 0.38;
    let lineWidth = baseLineWidth * weightWidthMult;

    if (focusId) {
      if (touchesFocus) {
        strokeColor = strengthColor;
        if (focusDeg > 30) {
          const hubT = Math.min(1, Math.log2(focusDeg / 30) / Math.log2(400 / 30));
          const widthScale = 1.42 - 0.77 * hubT;
          const effWeightMult = 1 + (weightWidthMult - 1) * (1 - 0.65 * hubT);
          const baseAlpha = 0.94 - 0.68 * Math.pow(hubT, 0.85);
          const strengthMod = strength === 2 ? 1.15 : strength === 1 ? 1.0 : 0.78;
          alpha = Math.round(Math.min(0.94, Math.max(0.18, baseAlpha * strengthMod)) * 50) / 50;
          lineWidth = baseLineWidth * widthScale * effWeightMult;
        } else {
          alpha = 0.94;
          lineWidth = baseLineWidth * 1.42 * weightWidthMult;
        }
      } else {
        strokeColor = colors.neutralNode;
        alpha = 0.07;
        lineWidth = baseLineWidth;
      }
    } else if (folderHover) {
      if (isFolderEdge) {
        strokeColor = graph.groupColor(folderHover, colors);
        alpha = 0.72;
        lineWidth = baseLineWidth * 1.35 * weightWidthMult;
      } else {
        strokeColor = colors.edgeBase;
        alpha = 0.12;
        lineWidth = baseLineWidth;
      }
    } else if (hasActiveRest) {
      if (touchesCurrent) {
        strokeColor = strengthColor;
        alpha =
          strength === 2 ? 0.72 : strength === 1 ? 0.50 : 0.30;
        lineWidth = baseLineWidth * 1.12 * weightWidthMult;
      } else {
        const srcHop = graph.relevanceMap?.get(src.id)?.hop ?? 3;
        const dstHop = graph.relevanceMap?.get(dst.id)?.hop ?? 3;
        if (srcHop === 1 && dstHop === 1) {
          strokeColor = colors.edgeBase;
          alpha = 0.13;
          lineWidth = baseLineWidth * 0.95;
        } else {
          strokeColor = colors.edgeBase;
          alpha = 0.05;
          lineWidth = baseLineWidth * 0.85;
        }
      }
    } else if (graph.clusterMode) {
      if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
        strokeColor = graph.groupColor(src.groupKey, colors);
        alpha = strength === 2 ? 0.56 : strength === 1 ? 0.44 : 0.30;
      } else {
        strokeColor = colors.neutralNode;
        alpha = strength === 2 ? 0.16 : 0.08;
        lineWidth = baseLineWidth * 0.9;
      }
    } else {
      strokeColor =
        strength === 2 || strength === 1
          ? strengthColor
          : colors.edgeBase;
      alpha =
        strength === 2 ? 0.58 : strength === 1 ? 0.44 : 0.38;
    }

    const drawArrow =
      graph.showArrows &&
      !(touchesFocus && focusDeg > 120) &&
      (alpha >= 0.20 || touchesFocus) &&
      (!largeGraph || touchesFocus || touchesCurrent || zoom >= 0.35);
    const arrowInset = drawArrow ? arrowSize * 0.65 : 0;
    const lineStartX = bidirectional ? startTipX + ux * arrowInset : startTipX;
    const lineStartY = bidirectional ? startTipY + uy * arrowInset : startTipY;
    const lineEndX = endTipX - ux * arrowInset;
    const lineEndY = endTipY - uy * arrowInset;

    if (need2dBatches && !touchesFocus && !touchesCurrent && !isFolderEdge && !drawArrow) {
      if (graph.clusterMode && !focusId && !folderHover) {
        if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
          pushClusterBatch(src.groupKey, lineStartX, lineStartY, lineEndX, lineEndY);
        } else {
          clusterBridgeBatch.push(lineStartX, lineStartY, lineEndX, lineEndY);
        }
        continue;
      }
      if (strokeColor === colors.edgeBase) {
        if (alpha <= 0.14) {
          bgDimBatch.push(lineStartX, lineStartY, lineEndX, lineEndY);
          continue;
        }
        if (totalWeight === 1) {
          bgWeakBatch.push(lineStartX, lineStartY, lineEndX, lineEndY);
          continue;
        }
      }
    }

    const qLw = Math.round(lineWidth * 4) / 4 || 0.25;
    const strokeKey = `${strokeColor}|${alpha}|${qLw}`;
    let strokeBucket = overlayStrokeBatches.get(strokeKey);
    if (!strokeBucket) {
      strokeBucket = { strokeStyle: strokeColor, alpha, lineWidth: qLw, coords: [] };
      overlayStrokeBatches.set(strokeKey, strokeBucket);
    }
    strokeBucket.coords.push(lineStartX, lineStartY, lineEndX, lineEndY);

    if (drawArrow) {
      const arrowKey = `${strokeColor}|${alpha}`;
      let arrowBucket = overlayArrowBatches.get(arrowKey);
      if (!arrowBucket) {
        arrowBucket = { fillStyle: strokeColor, alpha, tris: [] };
        overlayArrowBatches.set(arrowKey, arrowBucket);
      }
      const a1 = angle - Math.PI / 7;
      const a2 = angle + Math.PI / 7;
      arrowBucket.tris.push(
        endTipX,
        endTipY,
        endTipX - arrowSize * Math.cos(a1),
        endTipY - arrowSize * Math.sin(a1),
        endTipX - arrowSize * Math.cos(a2),
        endTipY - arrowSize * Math.sin(a2)
      );
      if (bidirectional) {
        const bAngle = angle + Math.PI;
        const b1 = bAngle - Math.PI / 7;
        const b2 = bAngle + Math.PI / 7;
        arrowBucket.tris.push(
          startTipX,
          startTipY,
          startTipX - arrowSize * Math.cos(b1),
          startTipY - arrowSize * Math.sin(b1),
          startTipX - arrowSize * Math.cos(b2),
          startTipY - arrowSize * Math.sin(b2)
        );
      }
    }

    if (focusId && touchesFocus && totalWeight >= 2) {
      weightBadges.push({
        x: (src.x + dst.x) * 0.5,
        y: (src.y + dst.y) * 0.5,
        text: `×${totalWeight}`,
        color: strengthColor,
        weight: totalWeight,
      });
    }
  }

  const flushEdgeBatch = (batch, strokeStyle, alpha, lineWidth) => {
    if (!batch || batch.length === 0) return;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    for (let i = 0; i < batch.length; i += 4) {
      ctx.moveTo(batch[i], batch[i + 1]);
      ctx.lineTo(batch[i + 2], batch[i + 3]);
    }
    ctx.stroke();
  };
  if (clusterEdgeBatches) {
    flushEdgeBatch(clusterBridgeBatch, colors.neutralNode, 0.07, baseLineWidth * 0.85);
    for (const [groupKey, batch] of clusterEdgeBatches.entries()) {
      flushEdgeBatch(batch, graph.groupColor(groupKey, colors), 0.34, baseLineWidth);
    }
  }
  flushEdgeBatch(bgDimBatch, colors.neutralNode, focusId ? 0.07 : folderHover ? 0.12 : 0.06, baseLineWidth * 0.9);
  flushEdgeBatch(bgWeakBatch, colors.edgeBase, 0.36, baseLineWidth);
  flushEdgeBatch(bgMediumBatch, colors.mediumEdge, 0.44, baseLineWidth * 1.15);
  flushEdgeBatch(bgStrongBatch, colors.strongEdge, 0.58, baseLineWidth * 1.3);
  if (overlayStrokeBatches.size > 0) {
    ctx.lineCap = "round";
    for (const bucket of overlayStrokeBatches.values()) {
      flushEdgeBatch(bucket.coords, bucket.strokeStyle, bucket.alpha, bucket.lineWidth);
    }
  }
  if (overlayArrowBatches.size > 0) {
    for (const bucket of overlayArrowBatches.values()) {
      const tris = bucket.tris;
      if (tris.length === 0) continue;
      ctx.globalAlpha = bucket.alpha;
      ctx.fillStyle = bucket.fillStyle;
      ctx.beginPath();
      for (let i = 0; i < tris.length; i += 6) {
        ctx.moveTo(tris[i], tris[i + 1]);
        ctx.lineTo(tris[i + 2], tris[i + 3]);
        ctx.lineTo(tris[i + 4], tris[i + 5]);
        ctx.closePath();
      }
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;

}
