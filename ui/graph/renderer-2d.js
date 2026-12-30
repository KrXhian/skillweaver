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
  FOLDER_PALETTE_AFTERNOON,
  FOLDER_PALETTE_MORNING,
  FOLDER_PALETTE_NIGHT,
  blendColors,
  colorWithAlpha,
  parseColorRgb,
  rectHitsCircle,
  rectsOverlap,
  roundRectPath,
} from "./utils.js";

/**
 * Word-wraps canvas text to fit within maxWidth pixels, breaking a single
 * overlong word only when necessary so text never clips past the edge.
 */
export function wrapCanvasText(ctx, text, maxWidth) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  const limit = Math.max(48, Number(maxWidth) || 240);
  const words = clean.split(/\s+/);
  const lines = [];
  let current = "";
  const measure = (s) => (ctx?.measureText ? ctx.measureText(s).width : s.length * 7);

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measure(candidate) <= limit) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    if (measure(word) <= limit) {
      current = word;
      continue;
    }
    let chunk = "";
    for (const ch of word) {
      const next = chunk + ch;
      if (chunk && measure(next) > limit) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    current = chunk;
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * 2D Canvas palette, node/edge styling, and draw methods for GraphView.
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

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // Flat dot grid background (zero center radial glow)
    const gridSpacing = 28 * this.camera.zoom;
    if (gridSpacing >= 10) {
      const ox =
        ((this.width / 2 + this.camera.x * this.camera.zoom) % gridSpacing + gridSpacing) %
        gridSpacing;
      const oy =
        ((this.height / 2 + this.camera.y * this.camera.zoom) % gridSpacing + gridSpacing) %
        gridSpacing;
      ctx.fillStyle = colors.graphGrid;
      for (let x = ox; x < this.width; x += gridSpacing) {
        for (let y = oy; y < this.height; y += gridSpacing) {
          ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
        }
      }
    }

    if (this.nodes.length === 0) {
      this.glRenderer?.clear();
      this.renderEmptyOverlay?.();
      if (!this.emptyOverlayEl || this.emptyOverlayEl.hidden) {
        const emptyText = this._loadInFlight
          ? "Loading graph..."
          : this._loadError
            ? "Could not load graph."
            : this.rawNodes.length === 0
              ? "Open a folder with Markdown notes to view the graph."
              : "No notes match the current filter.";
        ctx.fillStyle = colors.textMuted;
        ctx.font = "13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        const maxWidth = Math.max(80, this.width - 32);
        const lineHeight = 18;
        const lines = wrapCanvasText(ctx, emptyText, maxWidth);
        const totalH = lines.length * lineHeight;
        const startY = Math.round((this.height - totalH) / 2);
        lines.forEach((line, i) => {
          ctx.fillText(line, this.width / 2, startY + i * lineHeight);
        });
      }
      ctx.restore();
      return;
    }
    if (this.emptyOverlayEl) this.emptyOverlayEl.hidden = true;

    if (this.edgeCount === 0 && !this._loadInFlight) {
      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = colors.textMuted;
      ctx.font = "12.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const hintText = this.localMode
        ? "This note has no links yet. Type @@ to link it to another note."
        : "Your notes are not linked yet. Type @@ in a note to link to another one.";
      const maxWidth = Math.max(80, this.width - 32);
      const lineHeight = 17;
      const lines = wrapCanvasText(ctx, hintText, maxWidth);
      const blockH = lines.length * lineHeight;
      const topSafeY = this.displayMode === "fullscreen" ? 72 : 20;
      const bottomSafeY = this.height - 68;
      let minNodeTop = Infinity;
      let maxNodeBottom = -Infinity;
      const zoom = this.camera?.zoom || 1;
      const camY = this.camera?.y || 0;
      for (const n of this.nodes) {
        const sy = this.height / 2 + (n.y + camY) * zoom;
        const r = (this.getNodeRadius?.(n, currentFile) || 8) * Math.min(1.5, Math.max(0.7, zoom));
        minNodeTop = Math.min(minNodeTop, sy - r - 12);
        maxNodeBottom = Math.max(maxNodeBottom, sy + r + 32);
      }
      const bottomCandidate = Math.max(topSafeY, bottomSafeY - blockH);
      let startY = bottomCandidate;
      if (Number.isFinite(maxNodeBottom) && bottomCandidate < maxNodeBottom + 14) {
        const bottomGap = bottomSafeY - maxNodeBottom;
        const topGap = minNodeTop - topSafeY;
        if (topGap >= blockH + 14 || topGap > bottomGap) {
          startY = topSafeY;
        }
      }
      lines.forEach((line, i) => {
        ctx.fillText(line, this.width / 2, Math.round(startY + i * lineHeight));
      });
      ctx.restore();
    }

    const useWebGL = Boolean(this.nodes.length > 1500 && this.ensureGlRenderer()?.supported);
    if (!useWebGL) {
      this.glRenderer?.clear();
    } else {
      const edgeVisualKey = `${colors.timeKey}|${this.clusterMode ? 1 : 0}`;
      if (edgeVisualKey !== this._lastGlEdgeVisualKey) {
        this._glEdgesDirty = true;
        this._lastGlEdgeVisualKey = edgeVisualKey;
      }
      const nodeVisualKey = `${edgeVisualKey}|${focusId || ""}|${folderHover || ""}|${activeCurrentId || ""}`;
      if (nodeVisualKey !== this._lastGlNodeVisualKey) {
        this._glNodesDirty = true;
        this._lastGlNodeVisualKey = nodeVisualKey;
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

      if (this._glPosDirty) {
        const nLen = this.nodes.length;
        const needed = nLen * 2;
        if (this._glPosBuf.length < needed) {
          this._glPosBuf = new Float32Array(needed);
        }
        const pBuf = this._glPosBuf;
        for (let i = 0; i < nLen; i++) {
          const node = this.nodes[i];
          pBuf[i * 2] = node.x;
          pBuf[i * 2 + 1] = node.y;
        }
        this.glRenderer.uploadPositions(pBuf, nLen);
        this._glPosDirty = false;
      }

      if (this._glEdgesDirty) {
        const edgeN = this.edgeCount;
        const baseRgbBytes = getRgbBytes(colors.edgeBase);
        const neutralRgbBytes = getRgbBytes(colors.neutralNode);
        const strongRgbBytes = getRgbBytes(colors.strongEdge);
        const mediumRgbBytes = getRgbBytes(colors.mediumEdge);
        const nodes = this.nodes;
        const edgeSrc = this.edgeSrc;
        const edgeDst = this.edgeDst;
        const edgeFlags = this.edgeFlags;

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
          if (this.clusterMode) {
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
        this._glBridgeVertStart = this.clusterMode && nLo > 0 ? (nHi + nMed) * 2 : 0;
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
            if (this.clusterMode) {
              if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
                rgb = getRgbBytes(this.groupColor(src.groupKey, colors));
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

          this.glRenderer.uploadEdges(u8, totalBytes);
        } else {
          this.glRenderer.uploadEdges(new Uint8Array(0), 0);
        }
        this._glEdgesDirty = false;
      }

      if (this._glNodesDirty) {
        const needed = this.nodes.length * 6; // nodeIdx, radius, r, g, b, a
        if (this._glNodeBuf.length < needed) {
          this._glNodeBuf = new Float32Array(needed);
        }
        const buf = this._glNodeBuf;
        let ptr = 0;
        const neutralRgb = getRgb(colors.neutralNode);

        for (let i = 0; i < this.nodes.length; i++) {
          const node = this.nodes[i];
          const isHovered = node.id === this.hoveredNodeId;
          const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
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
          const r = this.nodeRadius(node, currentFile);
          let rgb;
          let a;

          if (isWholeVaultRest) {
            const rel = this.relevanceMap?.get(node.id);
            const hop = rel?.hop ?? 3;
            rgb = getRgb(this.nodeColor(node, colors));
            a = isGhost ? 0.80 : hop === 1 ? 1.0 : 0.90;
          } else if (hasActiveRest) {
            const rel = this.relevanceMap?.get(node.id);
            const hop = rel?.hop ?? 3;
            const baseCol = this.nodeColor(node, colors);
            if (hop === 1) {
              rgb = getRgb(baseCol);
              a = isGhost ? 0.95 : 1.0;
            } else if (hop === 2) {
              rgb = getRgb(blendColors(colors.neutralNode, baseCol, 0.45));
              a = isGhost ? 0.68 : 0.72;
            } else {
              rgb = neutralRgb;
              a = this.displayMode === "side" ? 0.45 : 0.50;
            }
          } else {
            rgb = getRgb(this.nodeColor(node, colors));
            a = isDimmed ? (isGhost ? 0.30 : 0.55) : isGhost ? 0.45 : 1.0;
          }

          buf[ptr++] = i;
          buf[ptr++] = r;
          buf[ptr++] = rgb[0];
          buf[ptr++] = rgb[1];
          buf[ptr++] = rgb[2];
          buf[ptr++] = a;
        }
        this.glRenderer.uploadNodes(buf, ptr);
        this._glNodesDirty = false;
      }

      const z = this.camera.zoom;
      let maxEdgeVerts = this.glRenderer.edgeCount;
      let edgeAlphaScale = 1.0;
      if (maxEdgeVerts > 60000 && z < 0.42) {
        const t = Math.max(0, Math.min(1, (z - 0.08) / 0.34));
        const frac = 0.22 + 0.78 * (t * t);
        maxEdgeVerts = Math.max(40000, Math.floor((maxEdgeVerts * frac) / 2) * 2);
        edgeAlphaScale = 0.58 + 0.42 * t;
      }
      if (this._cameraInteracting && maxEdgeVerts > 48000) {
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
      const useBridgeCap = this.clusterMode && !focusId && !folderHover && !hasActiveRest;
      const bridgeVertStart = useBridgeCap ? this._glBridgeVertStart || 0 : 0;
      const bridgeCap = useBridgeCap && bridgeVertStart > 0 ? 0.10 : 0;

      this.glRenderer.render(
        this.camera.x,
        this.camera.y,
        this.camera.zoom,
        this.width,
        this.height,
        maxEdgeVerts,
        edgeAlphaScale,
        edgeDimColor,
        lineCap,
        bridgeVertStart,
        bridgeCap
      );
    }

    // World space transform for edges & nodes
    ctx.save();
    ctx.translate(this.width / 2, this.height / 2);
    ctx.scale(this.camera.zoom, this.camera.zoom);
    ctx.translate(this.camera.x, this.camera.y);

    // 1. Draw single weighted edges with bidirectional (<--->) or one-way (--->) arrows
    const zoom = this.camera.zoom;
    const baseLineWidth = 1.05 / Math.max(0.55, zoom);
    const arrowSize = Math.min(8.2, Math.max(5.0, 6.4 / Math.pow(Math.max(0.1, zoom), 0.45)));
    const weightBadges = [];
    const viewMargin = 80 / Math.max(0.04, zoom);
    const viewHalfW = (this.width * 0.5) / zoom + viewMargin;
    const viewHalfH = (this.height * 0.5) / zoom + viewMargin;
    const viewCenterX = -this.camera.x;
    const viewCenterY = -this.camera.y;
    const viewMinX = viewCenterX - viewHalfW;
    const viewMaxX = viewCenterX + viewHalfW;
    const viewMinY = viewCenterY - viewHalfH;
    const viewMaxY = viewCenterY + viewHalfH;
    const largeGraph = this.nodes.length > 500;
    const need2dBatches = !useWebGL && largeGraph;
    const ultraFastBgEdges = need2dBatches && zoom < 0.75;
    const minWorldLenSq = ultraFastBgEdges ? 1.44 / (zoom * zoom) : 0;
    const bgDimBatch = need2dBatches ? [] : null;
    const bgWeakBatch = need2dBatches ? [] : null;
    const bgMediumBatch = need2dBatches ? [] : null;
    const bgStrongBatch = need2dBatches ? [] : null;
    const clusterEdgeBatches = need2dBatches && this.clusterMode ? new Map() : null;
    const clusterBridgeBatch = need2dBatches && this.clusterMode ? [] : null;
    const pushClusterBatch = (groupKey, x1, y1, x2, y2) => {
      let arr = clusterEdgeBatches.get(groupKey);
      if (!arr) {
        arr = [];
        clusterEdgeBatches.set(groupKey, arr);
      }
      arr.push(x1, y1, x2, y2);
    };

    const edgeN = this.edgeCount;
    const nodes = this.nodes;
    const edgeSrc = this.edgeSrc;
    const edgeDst = this.edgeDst;
    const edgeFwdW = this.edgeFwdW;
    const edgeBwdW = this.edgeBwdW;
    const edgeFlags = this.edgeFlags;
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
        } else if (this.clusterMode) {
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
        this.nodeRadius(src, currentFile) + (srcIsCurrent ? 5.5 : src.kind === "skill" ? 4.5 : 2.5);
      const dstTrim =
        this.nodeRadius(dst, currentFile) + (dstIsCurrent ? 5.5 : dst.kind === "skill" ? 4.5 : 2.5);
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
          strokeColor = this.groupColor(folderHover, colors);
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
          const srcHop = this.relevanceMap?.get(src.id)?.hop ?? 3;
          const dstHop = this.relevanceMap?.get(dst.id)?.hop ?? 3;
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
      } else if (this.clusterMode) {
        if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
          strokeColor = this.groupColor(src.groupKey, colors);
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
        this.showArrows &&
        !(touchesFocus && focusDeg > 120) &&
        (alpha >= 0.20 || touchesFocus) &&
        (!largeGraph || touchesFocus || touchesCurrent || zoom >= 0.35);
      const arrowInset = drawArrow ? arrowSize * 0.65 : 0;
      const lineStartX = bidirectional ? startTipX + ux * arrowInset : startTipX;
      const lineStartY = bidirectional ? startTipY + uy * arrowInset : startTipY;
      const lineEndX = endTipX - ux * arrowInset;
      const lineEndY = endTipY - uy * arrowInset;

      if (need2dBatches && !touchesFocus && !touchesCurrent && !isFolderEdge && !drawArrow) {
        if (this.clusterMode && !focusId && !folderHover) {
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
        flushEdgeBatch(batch, this.groupColor(groupKey, colors), 0.34, baseLineWidth);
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

    // 2. Draw visible nodes in viewport (batched by color/alpha on large graphs, priority nodes on top)
    const visibleNodes = [];
    const nodeMargin = 28 / Math.max(0.08, zoom);
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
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
        const isHovered = node.id === this.hoveredNodeId;
        const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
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
        const isHovered = node.id === this.hoveredNodeId;
        const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
        const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
        const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
        const r = this.nodeRadius(node, currentFile);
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
        const baseGroupCol = this.nodeColor(node, colors);

        let nodeAlpha;
        let nodeCol;
        if (isWholeVaultRest) {
          const rel = this.relevanceMap?.get(node.id);
          const hop = rel?.hop ?? 3;
          nodeAlpha = isGhost ? 0.80 : hop === 1 ? 1 : 0.90;
          nodeCol = baseGroupCol;
        } else if (hasActiveRest) {
          const rel = this.relevanceMap?.get(node.id);
          const hop = rel?.hop ?? 3;
          if (hop === 1) {
            nodeAlpha = isGhost ? 0.95 : 1;
            nodeCol = baseGroupCol;
          } else if (hop === 2) {
            nodeAlpha = isGhost ? 0.68 : 0.72;
            nodeCol = blendColors(colors.neutralNode, baseGroupCol, 0.45);
          } else {
            nodeAlpha = this.displayMode === "side" ? 0.45 : 0.50;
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
        n.id === this.hoveredNodeId
          ? 5
          : n.id === activeCurrentId
            ? 4
            : this.displayMode === "fullscreen" && n.id === this.selectedNodeId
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
        const isHovered = node.id === this.hoveredNodeId;
        const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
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
          const r = this.nodeRadius(node, currentFile);
          const col = this.nodeColor(node, colors);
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
      const isHovered = node.id === this.hoveredNodeId;
      const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
      const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
      const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
      const matchesFolderHover = folderHover && node.groupKey === folderHover;
      const isDimmed = Boolean(
        (focusId && !isHovered && !isSelected && !isNeighbor) ||
          (folderHover && !matchesFolderHover)
      );
      const baseGroupCol = this.nodeColor(node, colors);
      const r = this.nodeRadius(node, currentFile);
      const rel = this.relevanceMap?.get(node.id);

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
          nodeAlpha = this.displayMode === "side" ? 0.45 : 0.50;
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

    ctx.restore(); // End world space transform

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
        const s = this.worldToScreen(b.x, b.y);
        const w = ctx.measureText(b.text).width + 10;
        const h = 16;
        const rect = { x: s.x - w / 2, y: s.y - h / 2, w, h };
        if (
          rect.x + rect.w < 0 ||
          rect.x > this.width ||
          rect.y + rect.h < 0 ||
          rect.y > this.height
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
      const vs = this.worldToScreen(vn.x, vn.y);
      const vr = this.nodeRadius(vn, currentFile) * zoom;
      if (
        vs.x + vr < -32 ||
        vs.x - vr > this.width + 32 ||
        vs.y + vr < -32 ||
        vs.y - vr > this.height + 32
      ) {
        continue;
      }
      nodeCircles.push({ id: vn.id, x: vs.x, y: vs.y, r: vr });
    }

    let labelCandidates;
    const zoomShowsAllLabels = zoom >= 0.45 || (this.nodes.length <= 28 && zoom >= 0.28);
    if (!zoomShowsAllLabels) {
      const quickSet = new Set();
      labelCandidates = [];
      const pushQuick = (n) => {
        if (!n || quickSet.has(n.id)) return;
        quickSet.add(n.id);
        labelCandidates.push(n);
      };
      if (this.hoveredNodeId) pushQuick(this.nodeMap.get(this.hoveredNodeId));
      if (activeCurrentId) pushQuick(currentNode);
      if (this.displayMode === "fullscreen" && this.selectedNodeId) {
        pushQuick(this.nodeMap.get(this.selectedNodeId));
      }
      if (focusNeighbors) {
        for (const nid of focusNeighbors) {
          pushQuick(this.nodeMap.get(nid));
          if (labelCandidates.length >= 44) break;
        }
      }
    } else if (largeGraph && !focusId && !folderHover && !hasActiveRest && this.nodesByPriority.length > 0) {
      labelCandidates = [];
      const prio = this.nodesByPriority;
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
      const nodeCount = Math.max(1, this.vaultNodeCount || this.rawNodes.length);
      labelCandidates = visibleNodes
        .filter((node) => {
          const isPriority =
            node.id === this.hoveredNodeId ||
            node.id === activeCurrentId ||
            (this.displayMode === "fullscreen" && node.id === this.selectedNodeId);
          if (isPriority) return true;
          const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
          if (isNeighbor) return true;
          if (focusId) return false;
          return zoomShowsAllLabels;
        })
        .sort((a, b) => {
          const prTie = (n) => Math.round((n.pagerank || 0) * nodeCount * 120);
          const score = (n) => {
            if (n.id === this.hoveredNodeId) return 10000;
            if (n.id === activeCurrentId) return 9500;
            if (this.displayMode === "fullscreen" && n.id === this.selectedNodeId) return 9000;
            const tie = prTie(n);
            if (focusNeighbors && focusNeighbors.has(n.id)) {
              return 6000 + (n.visDegree || 0) + Math.min(450, tie);
            }
            if (folderHover && n.groupKey === folderHover) {
              return 4000 + (n.visDegree || 0) + Math.min(450, tie);
            }
            if (hasActiveRest) {
              const relItem = this.relevanceMap?.get(n.id);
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
      const isHovered = node.id === this.hoveredNodeId;
      const isSelected = this.displayMode === "fullscreen" && node.id === this.selectedNodeId;
      const isCurrent = Boolean(activeCurrentId && node.id === activeCurrentId);
      const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
      const isPriority = isHovered || isSelected || isCurrent;
      const rel = this.relevanceMap?.get(node.id);

      if (
        hasActiveRest &&
        !this.localMode &&
        this.displayMode === "side" &&
        !isCurrent &&
        (rel?.hop ?? 3) >= 2 &&
        this.camera.zoom < 0.95
      ) {
        continue;
      }

      const zoomVisible =
        isPriority ||
        isNeighbor ||
        this.camera.zoom >= 0.45 ||
        (this.nodes.length <= 28 && this.camera.zoom >= 0.28);
      if (!zoomVisible) continue;

      const screen = this.worldToScreen(node.x, node.y);
      const rScreen = this.nodeRadius(node, currentFile) * this.camera.zoom;
      const maxLen = this.displayMode === "side" && !isPriority ? 22 : 34;
      const rawLabel =
        node.label.length > maxLen ? `${node.label.slice(0, maxLen - 1)}…` : node.label;

      ctx.font = `${isCurrent ? 600 : 500} ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      const textWidth = ctx.measureText(rawLabel).width;
      const leadDotSpace = isCurrent ? 10 : 0;
      const pillWidth = textWidth + 12 + leadDotSpace;
      const gap = isCurrent ? 9 : 6;
      const maxClampShift = pillWidth * 0.45 + rScreen;
      const minXAllowed = EDGE_MARGIN;
      const maxXAllowed = this.width - EDGE_MARGIN - pillWidth;

      const fitsInPanel = (rect) =>
        rect.x >= EDGE_MARGIN &&
        rect.x + rect.w <= this.width - EDGE_MARGIN &&
        rect.y >= EDGE_MARGIN &&
        rect.y + rect.h <= this.height - EDGE_MARGIN;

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
        const safeY = Math.max(EDGE_MARGIN, Math.min(this.height - EDGE_MARGIN - pillHeight, belowY));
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
          ? this.nodeColor(node, colors)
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

    this._lastDrawnLabels = drawnLabels;
    if (this.canvasEl) {
      this.canvasEl._swLastDrawnLabels = drawnLabels;
      this.canvasEl._swLastVisibleDots = nodeCircles;
    }

    ctx.restore();
  },
};
