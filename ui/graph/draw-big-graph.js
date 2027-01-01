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

import { blendColors, parseColorRgb } from "./utils.js";

/**
 * WebGL2 fast-path uploads and rendering for graphs above 1,500 nodes.
 */
export function drawBigGraph(graph, frame) {
  const {
    colors,
    currentFile,
    activeCurrentId,
    focusId,
    focusNeighbors,
    folderHover,
    hasActiveRest,
    isWholeVaultRest,
  } = frame;
  const useWebGL = Boolean(graph.nodes.length > 1500 && graph.ensureGlRenderer()?.supported);
  frame.useWebGL = useWebGL;
  if (!useWebGL) {
    graph.glRenderer?.clear();
  } else {
    const edgeVisualKey = `${colors.timeKey}|${graph.clusterMode ? 1 : 0}`;
    if (edgeVisualKey !== graph._lastGlEdgeVisualKey) {
      graph._glEdgesDirty = true;
      graph._lastGlEdgeVisualKey = edgeVisualKey;
    }
    const nodeVisualKey = `${edgeVisualKey}|${focusId || ""}|${folderHover || ""}|${activeCurrentId || ""}`;
    if (nodeVisualKey !== graph._lastGlNodeVisualKey) {
      graph._glNodesDirty = true;
      graph._lastGlNodeVisualKey = nodeVisualKey;
    }
    const glRgbCache = new Map();
    const getRgb = (hexOrRgb) => {
      let parsed = glRgbCache.get(hexOrRgb);
      if (!parsed) {
        const c = parseColorRgb(hexOrRgb);
        parsed = [c.r / 255, c.g / 255, c.b / 255];
        glRgbCache.set(hexOrRgb, parsed);
      }
      return parsed;
    };
    const glRgbBytesCache = new Map();
    const getRgbBytes = (hexOrRgb) => {
      let parsed = glRgbBytesCache.get(hexOrRgb);
      if (!parsed) {
        const c = parseColorRgb(hexOrRgb);
        parsed = [c.r & 255, c.g & 255, c.b & 255];
        glRgbBytesCache.set(hexOrRgb, parsed);
      }
      return parsed;
    };

    if (graph._glPosDirty) {
      const nLen = graph.nodes.length;
      const needed = nLen * 2;
      if (graph._glPosBuf.length < needed) {
        graph._glPosBuf = new Float32Array(needed);
      }
      const pBuf = graph._glPosBuf;
      for (let i = 0; i < nLen; i++) {
        const node = graph.nodes[i];
        pBuf[i * 2] = node.x;
        pBuf[i * 2 + 1] = node.y;
      }
      graph.glRenderer.uploadPositions(pBuf, nLen);
      graph._glPosDirty = false;
    }

    if (graph._glEdgesDirty) {
      const edgeN = graph.edgeCount;
      const baseRgbBytes = getRgbBytes(colors.edgeBase);
      const neutralRgbBytes = getRgbBytes(colors.neutralNode);
      const strongRgbBytes = getRgbBytes(colors.strongEdge);
      const mediumRgbBytes = getRgbBytes(colors.mediumEdge);
      const nodes = graph.nodes;
      const edgeSrc = graph.edgeSrc;
      const edgeDst = graph.edgeDst;
      const edgeFlags = graph.edgeFlags;

      // Pass 1: count edges per priority tier (0=hi, 1=med, 2=lo) for zero-overhead direct pack.
      let nHi = 0;
      let nMed = 0;
      let nLo = 0;
      for (let i = 0; i < edgeN; i++) {
        const src = nodes[edgeSrc[i]];
        const dst = nodes[edgeDst[i]];
        if (!src || !dst) continue;
        const flags = edgeFlags[i];
        const strength = flags & 3;
        const crossCommunity = (flags & 4) !== 0;
        if (graph.clusterMode) {
          if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
            if (strength >= 1) nHi++;
            else nMed++;
          } else {
            nLo++;
          }
        } else if (strength === 2) {
          nHi++;
        } else if (strength === 1) {
          nMed++;
        } else {
          nLo++;
        }
      }

      const totalEdges = nHi + nMed + nLo;
      const totalBytes = totalEdges * 16; // 2 vertices * 8 bytes (float32 nodeIdx + uint8 rgba)
      graph._glBridgeVertStart = graph.clusterMode && nLo > 0 ? (nHi + nMed) * 2 : 0;
      if (totalBytes > 0) {
        const ab = new ArrayBuffer(totalBytes);
        const f32 = new Float32Array(ab);
        const u8 = new Uint8Array(ab);
        let offHi = 0;
        let offMed = nHi * 16;
        let offLo = (nHi + nMed) * 16;

        const ALPHA_CLUSTER_TOPIC = Math.round(0.30 * 255);
        const ALPHA_CLUSTER_OTHER = Math.round(0.05 * 255);
        const ALPHA_STRONG = Math.round(0.52 * 255);
        const ALPHA_MEDIUM = Math.round(0.40 * 255);
        const ALPHA_BASE = Math.round(0.24 * 255);

        // Pass 2: write packed 8-byte vertices directly by tier offset, then free staging buffer.
        for (let i = 0; i < edgeN; i++) {
          const sIdx = edgeSrc[i];
          const tIdx = edgeDst[i];
          const src = nodes[sIdx];
          const dst = nodes[tIdx];
          if (!src || !dst) continue;
          const flags = edgeFlags[i];
          const strength = flags & 3;
          const crossCommunity = (flags & 4) !== 0;

          let rgb = baseRgbBytes;
          let aByte = ALPHA_BASE;
          let tier = 2;
          if (graph.clusterMode) {
            if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
              rgb = getRgbBytes(graph.groupColor(src.groupKey, colors));
              aByte = ALPHA_CLUSTER_TOPIC;
              tier = strength >= 1 ? 0 : 1;
            } else {
              rgb = neutralRgbBytes;
              aByte = ALPHA_CLUSTER_OTHER;
              tier = 2;
            }
          } else if (strength === 2) {
            rgb = strongRgbBytes;
            aByte = ALPHA_STRONG;
            tier = 0;
          } else if (strength === 1) {
            rgb = mediumRgbBytes;
            aByte = ALPHA_MEDIUM;
            tier = 1;
          }

          let bOff;
          if (tier === 0) {
            bOff = offHi;
            offHi += 16;
          } else if (tier === 1) {
            bOff = offMed;
            offMed += 16;
          } else {
            bOff = offLo;
            offLo += 16;
          }

          f32[bOff >> 2] = sIdx;
          u8[bOff + 4] = rgb[0];
          u8[bOff + 5] = rgb[1];
          u8[bOff + 6] = rgb[2];
          u8[bOff + 7] = aByte;

          f32[(bOff + 8) >> 2] = tIdx;
          u8[bOff + 12] = rgb[0];
          u8[bOff + 13] = rgb[1];
          u8[bOff + 14] = rgb[2];
          u8[bOff + 15] = aByte;
        }

        graph.glRenderer.uploadEdges(u8, totalBytes);
      } else {
        graph.glRenderer.uploadEdges(new Uint8Array(0), 0);
      }
      graph._glEdgesDirty = false;
    }

    if (graph._glNodesDirty) {
      const needed = graph.nodes.length * 6; // nodeIdx, radius, r, g, b, a
      if (graph._glNodeBuf.length < needed) {
        graph._glNodeBuf = new Float32Array(needed);
      }
      const buf = graph._glNodeBuf;
      let ptr = 0;
      const neutralRgb = getRgb(colors.neutralNode);

      for (let i = 0; i < graph.nodes.length; i++) {
        const node = graph.nodes[i];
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
          continue; // Drawn crisply on 2D overlay
        }

        const matchesFolderHover = folderHover && node.groupKey === folderHover;
        const isDimmed = Boolean((focusId && !isNeighbor) || (folderHover && !matchesFolderHover));
        const isGhost = !node.exists || node.kind === "ghost";
        const r = graph.nodeRadius(node, currentFile);
        let rgb;
        let a;

        if (isWholeVaultRest) {
          const rel = graph.relevanceMap?.get(node.id);
          const hop = rel?.hop ?? 3;
          rgb = getRgb(graph.nodeColor(node, colors));
          a = isGhost ? 0.80 : hop === 1 ? 1.0 : 0.90;
        } else if (hasActiveRest) {
          const rel = graph.relevanceMap?.get(node.id);
          const hop = rel?.hop ?? 3;
          const baseCol = graph.nodeColor(node, colors);
          if (hop === 1) {
            rgb = getRgb(baseCol);
            a = isGhost ? 0.95 : 1.0;
          } else if (hop === 2) {
            rgb = getRgb(blendColors(colors.neutralNode, baseCol, 0.45));
            a = isGhost ? 0.68 : 0.72;
          } else {
            rgb = neutralRgb;
            a = graph.displayMode === "side" ? 0.45 : 0.50;
          }
        } else {
          rgb = getRgb(graph.nodeColor(node, colors));
          a = isDimmed ? (isGhost ? 0.30 : 0.55) : isGhost ? 0.45 : 1.0;
        }

        buf[ptr++] = i;
        buf[ptr++] = r;
        buf[ptr++] = rgb[0];
        buf[ptr++] = rgb[1];
        buf[ptr++] = rgb[2];
        buf[ptr++] = a;
      }
      graph.glRenderer.uploadNodes(buf, ptr);
      graph._glNodesDirty = false;
    }

    const z = graph.camera.zoom;
    let maxEdgeVerts = graph.glRenderer.edgeCount;
    let edgeAlphaScale = 1.0;
    if (maxEdgeVerts > 60000 && z < 0.42) {
      const t = Math.max(0, Math.min(1, (z - 0.08) / 0.34));
      const frac = 0.22 + 0.78 * (t * t);
      maxEdgeVerts = Math.max(40000, Math.floor((maxEdgeVerts * frac) / 2) * 2);
      edgeAlphaScale = 0.58 + 0.42 * t;
    }
    if (graph._cameraInteracting && maxEdgeVerts > 48000) {
      const interactCap = z > 0.40 ? 48000 : z > 0.25 ? 80000 : 120000;
      maxEdgeVerts = Math.min(maxEdgeVerts, interactCap);
    }

    let edgeDimColor = null;
    if (focusId || folderHover || hasActiveRest) {
      const dimRgb = getRgb(colors.neutralNode);
      const dimAlpha = focusId ? 0.06 : folderHover ? 0.10 : 0.05;
      edgeDimColor = [dimRgb[0], dimRgb[1], dimRgb[2], dimAlpha];
    }

    const lineCap = focusId || folderHover ? 0.25 : 0.35;
    const useBridgeCap = graph.clusterMode && !focusId && !folderHover && !hasActiveRest;
    const bridgeVertStart = useBridgeCap ? graph._glBridgeVertStart || 0 : 0;
    const bridgeCap = useBridgeCap && bridgeVertStart > 0 ? 0.10 : 0;

    graph.glRenderer.render(
      graph.camera.x,
      graph.camera.y,
      graph.camera.zoom,
      graph.width,
      graph.height,
      maxEdgeVerts,
      edgeAlphaScale,
      edgeDimColor,
      lineCap,
      bridgeVertStart,
      bridgeCap
    );
  }

}
