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

import { escapeHtml } from "./inline.js";
import { GraphWebGLRenderer } from "./graph-webgl.js";

const FOLDER_PALETTE_DARK = [
  "#34d399", // Emerald
  "#38bdf8", // Sky
  "#fbbf24", // Amber
  "#f472b6", // Rose
  "#818cf8", // Indigo
  "#fb923c", // Orange
  "#2dd4bf", // Teal
  "#a78bfa", // Violet
  "#a3e635", // Lime
  "#22d3ee", // Cyan
  "#fb7185", // Coral
  "#facc15", // Gold
];

const FOLDER_PALETTE_LIGHT = [
  "#059669", // Emerald
  "#0284c7", // Sky
  "#d97706", // Amber
  "#db2777", // Rose
  "#4f46e5", // Indigo
  "#ea580c", // Orange
  "#0d9488", // Teal
  "#7c3aed", // Violet
  "#65a30d", // Lime
  "#0891b2", // Cyan
  "#e11d48", // Coral
  "#ca8a04", // Gold
];

function topLevelFolder(folder) {
  const trimmed = String(folder || "").trim();
  if (!trimmed) return "";
  return trimmed.split("/")[0] || "";
}

function normalizeNodeId(id) {
  return String(id || "")
    .replace(/\\/g, "/")
    .trim()
    .toLowerCase();
}

function orderedPairKey(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function rectsOverlap(a, b, padX = 5, padY = 4) {
  return !(
    a.x + a.w + padX < b.x ||
    b.x + b.w + padX < a.x ||
    a.y + a.h + padY < b.y ||
    b.y + b.h + padY < a.y
  );
}

function formatTokens(n) {
  const val = Number(n) || 0;
  if (val >= 1000) return `~${(val / 1000).toFixed(1)}k`;
  return `~${val}`;
}

function formatPageRankBadge(pagerank, totalNodes) {
  if (typeof pagerank !== "number" || pagerank <= 0) return "";
  if ((totalNodes || 0) >= 100) {
    const mult = pagerank * totalNodes;
    return `PR ${mult >= 10 ? mult.toFixed(0) : mult.toFixed(1)}×`;
  }
  return `PR ${(pagerank * 100).toFixed(1)}%`;
}

function parseColorRgb(color) {
  const s = String(color || "").trim();
  if (s.startsWith("#")) {
    let hex = s.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return { r, g, b };
      }
    }
  }
  const rgbMatch = s.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
    };
  }
  return { r: 148, g: 163, b: 184 };
}

function colorWithAlpha(color, alpha) {
  const { r, g, b } = parseColorRgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function blendColors(baseColor, tintColor, weight) {
  const t = Math.min(1, Math.max(0, Number(weight) || 0));
  const a = parseColorRgb(baseColor);
  const b = parseColorRgb(tintColor);
  const r = Math.round(a.r + (b.r - a.r) * t);
  const g = Math.round(a.g + (b.g - a.g) * t);
  const bl = Math.round(a.b + (b.b - a.b) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}

const MAX_QT_DEPTH = 24;

/**
 * Spatial quadtree for O(N log N) Barnes-Hut force-directed repulsion on large vaults.
 */
class QuadTreeNode {
  constructor(x, y, size, depth = 0) {
    this.x = x;
    this.y = y;
    this.size = size;
    this.depth = depth;
    this.mass = 0;
    this.comX = 0;
    this.comY = 0;
    this.body = null;
    this.children = null;
  }

  insert(node) {
    if (this.mass === 0) {
      this.body = node;
      this.mass = 1;
      this.comX = node.x;
      this.comY = node.y;
      return;
    }

    if (this.depth >= MAX_QT_DEPTH) {
      const nextMass = this.mass + 1;
      this.comX = (this.comX * this.mass + node.x) / nextMass;
      this.comY = (this.comY * this.mass + node.y) / nextMass;
      this.mass = nextMass;
      this.body = null;
      return;
    }

    if (!this.children) {
      const half = this.size * 0.5;
      const d = this.depth + 1;
      this.children = [
        new QuadTreeNode(this.x, this.y, half, d),
        new QuadTreeNode(this.x + half, this.y, half, d),
        new QuadTreeNode(this.x, this.y + half, half, d),
        new QuadTreeNode(this.x + half, this.y + half, half, d),
      ];
      if (this.body) {
        const prev = this.body;
        this.body = null;
        this.insertIntoChild(prev);
      }
    }

    const nextMass = this.mass + 1;
    this.comX = (this.comX * this.mass + node.x) / nextMass;
    this.comY = (this.comY * this.mass + node.y) / nextMass;
    this.mass = nextMass;
    this.insertIntoChild(node);
  }

  insertIntoChild(node) {
    const midX = this.x + this.size * 0.5;
    const midY = this.y + this.size * 0.5;
    const idx = (node.x >= midX ? 1 : 0) + (node.y >= midY ? 2 : 0);
    this.children[idx].insert(node);
  }

  applyRepulsion(
    node,
    repulsionStrength,
    minDist,
    alpha,
    thetaSq = 0.5625,
    maxDistSq = Infinity,
    applyOverlap = true
  ) {
    if (this.mass === 0 || this.body === node) return;

    let dx = this.comX - node.x;
    let dy = this.comY - node.y;
    let distSq = dx * dx + dy * dy;

    if (!this.children || this.size * this.size < thetaSq * distSq) {
      if (distSq < 1) {
        dx = 0.6;
        dy = 0.6;
        distSq = 0.72;
      }
      if (distSq > maxDistSq) return;

      const softDistSq = distSq + 144;
      const dist = Math.sqrt(distSq);
      let force = ((repulsionStrength * this.mass) / softDistSq) * alpha;
      // Only push apart individual single-node leaves; multiplying overlap by cluster mass causes explosive oscillation
      if (applyOverlap && !this.children && this.body && dist < minDist) {
        force += Math.min(6, (minDist - dist) * 0.08) * alpha;
      }
      node.vx -= (dx / dist) * force;
      node.vy -= (dy / dist) * force;
      return;
    }

    for (let i = 0; i < 4; i++) {
      this.children[i].applyRepulsion(
        node,
        repulsionStrength,
        minDist,
        alpha,
        thetaSq,
        maxDistSq,
        applyOverlap
      );
    }
  }
}

function parseSwg1Buffer(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 8) return null;
  const view = new DataView(buf);
  if (
    view.getUint8(0) !== 0x53 || // S
    view.getUint8(1) !== 0x57 || // W
    view.getUint8(2) !== 0x47 || // G
    view.getUint8(3) !== 0x31 // 1
  ) {
    return null;
  }
  const headerLen = view.getUint32(4, true);
  if (8 + headerLen > buf.byteLength) return null;
  const headerJson = new TextDecoder().decode(new Uint8Array(buf, 8, headerLen));
  const header = JSON.parse(headerJson);
  if (header.unchanged) return header;

  let off = 8 + headerLen;
  const pad = (4 - (off & 3)) & 3;
  off += pad;
  const edgeCount3 = Number(header.edge_triple_count) || 0;
  const posCount = Number(header.pos_count) || 0;
  const edgeBytes = edgeCount3 * 4;
  const posBytes = posCount * 4;
  if (off + edgeBytes + posBytes > buf.byteLength) return null;

  header.edge_triples = new Int32Array(buf, off, edgeCount3);
  header.positions = new Float32Array(buf, off + edgeBytes, posCount);
  return header;
}

/**
 * Interactive force-directed knowledge graph supporting both side-docked live exploration
 * and fullscreen mode with folder clusters, active note highlighting, and AI integration.
 */
export class GraphView {
  constructor(elements, callbacks) {
    this.viewEl = elements.viewEl;
    this.canvasWrapEl = elements.canvasWrapEl || elements.viewEl;
    this.glCanvasEl = elements.glCanvasEl || null;
    this.canvasEl = elements.canvasEl;
    this.filterInputEl = elements.filterInputEl;
    this.localToggleBtn = elements.localToggleBtn;
    this.clusterToggleBtn = elements.clusterToggleBtn;
    this.orphansToggleBtn = elements.orphansToggleBtn;
    this.ghostsToggleBtn = elements.ghostsToggleBtn;
    this.arrowsToggleBtn = elements.arrowsToggleBtn;
    this.skillsToggleBtn = elements.skillsToggleBtn;
    this.refreshBtn = elements.refreshBtn;
    this.statsEl = elements.statsEl;
    this.sideStatsEl = elements.sideStatsEl;
    this.sideLocalToggleBtn = elements.sideLocalToggleBtn;
    this.sideClusterToggleBtn = elements.sideClusterToggleBtn;
    this.sideFilterToggleBtn = elements.sideFilterToggleBtn;
    this.sideRefreshBtn = elements.sideRefreshBtn;
    this.expandBtn = elements.expandBtn;
    this.dockBtn = elements.dockBtn;
    this.closeBtn = elements.closeBtn;
    this.sideCloseBtn = elements.sideCloseBtn;
    this.legendEl = elements.legendEl;
    this.inspectorEl = elements.inspectorEl;
    this.sideFooterEl = elements.sideFooterEl;
    this.zoomLocateBtn = elements.zoomLocateBtn;
    this.zoomInBtn = elements.zoomInBtn;
    this.zoomOutBtn = elements.zoomOutBtn;
    this.zoomFitBtn = elements.zoomFitBtn;

    this.invoke = callbacks.invoke;
    this.getCurrentFile = callbacks.getCurrentFile || (() => null);
    this.onOpenNode = callbacks.onOpenNode || (() => {});
    this.onAskAiNode = callbacks.onAskAiNode || (() => {});
    this.onAskAiCluster = callbacks.onAskAiCluster || (() => {});
    this.onExpand = callbacks.onExpand || (() => {});
    this.onDock = callbacks.onDock || (() => {});
    this.onClose = callbacks.onClose || (() => {});
    this.onToast = callbacks.onToast || (() => {});

    this.isOpen = false;
    this.displayMode = "side";
    this.sideFiltersOpen = false;
    this.activePulseUntil = 0;

    this.localMode = false;
    this.clusterMode = false;
    this.localCenterId = null;
    this.showOrphans = true;
    this.showGhosts = true;
    this._userToggledGhosts = false;
    this.omittedGhostCount = 0;
    this.showArrows = true;
    this.showSkills = true;
    this.filterText = "";
    this.activeFolderGroup = null;
    this.hoveredFolderGroup = null;

    this.rawNodes = [];
    this.rawEdges = [];
    this.rawEdgeTriples = new Int32Array(0);
    this.rawIdxById = new Map();
    this.rawIdxByNormId = new Map();
    this.communities = [];
    this.nodes = [];
    this.nodesByPriority = [];
    this.edgeCount = 0;
    this.edgeSrc = new Int32Array(0);
    this.edgeDst = new Int32Array(0);
    this.edgeFwdW = new Uint16Array(0);
    this.edgeBwdW = new Uint16Array(0);
    this.edgeSpringK = new Float32Array(0);
    this.edgeTargetLen = new Float32Array(0);
    this.edgeBias = new Float32Array(0);
    this.edgeFlags = new Uint8Array(0);
    this.nodeMap = new Map();
    this.rawToActiveIdx = new Int32Array(0);
    this.outOffsets = new Int32Array(0);
    this.outTargets = new Int32Array(0);
    this.outWeights = new Int32Array(0);
    this.inOffsets = new Int32Array(0);
    this.inTargets = new Int32Array(0);
    this.inWeights = new Int32Array(0);
    this.folderIndexMap = new Map();
    this.communityLabelMap = new Map();
    this.communityAnchors = new Map();
    this.relevanceMap = null;

    this.glRenderer = null;
    this._settledPositions = null;
    this._gpuReleaseTimer = null;
    this._rawPositions = new Float32Array(0);
    this._glEdgeBuf = new Float32Array(0);
    this._glNodeBuf = new Float32Array(0);
    this._glPosBuf = new Float32Array(0);
    this._glEdgesDirty = true;
    this._glNodesDirty = true;
    this._glPosDirty = true;
    this._lastGlVisualKey = "";
    this._spatialGrid = null;
    this._spatialCellSize = 80;
    this._spatialGridDirty = true;

    this.camera = { x: 0, y: 0, zoom: 1 };
    this.cameraAnim = null;
    this.energy = 0;
    this.rafId = null;
    this._drawRaf = null;
    this._lastHoverHitTime = 0;
    this._cachedThemeKey = null;
    this._cachedThemeColors = null;

    this.selectedNodeId = null;
    this.hoveredNodeId = null;
    this.draggedNode = null;
    this.isPanning = false;
    this.panButton = -1;
    this.spacePressed = false;
    this.pointerStart = { x: 0, y: 0 };
    this.panOrigin = { x: 0, y: 0 };
    this.pointerMoved = false;
    this.lastClickNodeId = null;
    this.lastClickTime = 0;

    this.loadedGeneration = null;
    this.hasBuiltGraph = false;
    this._hasFramedView = false;
    this._loadInFlight = null;
    this._interactiveLoadWanted = false;
    this._interactiveResetWanted = false;
    this._prewarmTimer = null;
    this._idleWarmupHandle = null;
    this._idleWarmupRemaining = 0;
    this._pointerInsideCanvas = false;

    this.ctx = this.canvasEl.getContext("2d");
    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    if (this.viewEl) {
      this.viewEl.dataset.mode = this.displayMode;
    }
    this.bindEvents();
  }

  bindEvents() {
    this.resizeObserver = new ResizeObserver(() => {
      if (this.isOpen) {
        this.resizeCanvas();
        this.scheduleDraw();
      }
    });
    this.resizeObserver.observe(this.canvasWrapEl);

    this.filterInputEl?.addEventListener("input", () => {
      this.filterText = this.filterInputEl.value.trim().toLowerCase();
      this.rebuildActiveGraph(false);
    });

    this.localToggleBtn?.addEventListener("click", () => {
      this.toggleLocalMode();
    });

    this.sideLocalToggleBtn?.addEventListener("click", () => {
      this.toggleLocalMode();
    });

    this.clusterToggleBtn?.addEventListener("click", () => {
      this.toggleClusterMode();
    });

    this.sideClusterToggleBtn?.addEventListener("click", () => {
      this.toggleClusterMode();
    });

    this.sideFilterToggleBtn?.addEventListener("click", () => {
      this.setSideFiltersOpen(!this.sideFiltersOpen, { focusInput: !this.sideFiltersOpen });
    });

    this.orphansToggleBtn?.addEventListener("click", () => {
      this.showOrphans = !this.showOrphans;
      this.syncControlStates();
      this.rebuildActiveGraph(false);
    });

    this.ghostsToggleBtn?.addEventListener("click", () => {
      this.showGhosts = !this.showGhosts;
      this._userToggledGhosts = true;
      this.syncControlStates();
      this.rebuildActiveGraph(false);
    });

    this.arrowsToggleBtn?.addEventListener("click", () => {
      this.showArrows = !this.showArrows;
      this.syncControlStates();
      this.scheduleDraw();
    });

    this.skillsToggleBtn?.addEventListener("click", () => {
      this.showSkills = !this.showSkills;
      this.syncControlStates();
      this.rebuildActiveGraph(false);
    });

    this.refreshBtn?.addEventListener("click", () => {
      this.resetToDefault({ reload: true, notify: true });
    });

    this.sideRefreshBtn?.addEventListener("click", () => {
      this.resetToDefault({ reload: true, notify: true });
    });

    this.expandBtn?.addEventListener("click", () => this.onExpand());
    this.dockBtn?.addEventListener("click", () => this.onDock());
    this.closeBtn?.addEventListener("click", () => this.onClose());
    this.sideCloseBtn?.addEventListener("click", () => this.onClose());

    this.zoomLocateBtn?.addEventListener("click", () => this.locateCurrentNode(true));
    this.zoomInBtn?.addEventListener("click", () => this.zoomBy(1.25));
    this.zoomOutBtn?.addEventListener("click", () => this.zoomBy(0.8));
    this.zoomFitBtn?.addEventListener("click", () => this.fitToView(true));

    this.canvasEl.addEventListener("wheel", (e) => this.handleWheel(e), { passive: false });
    this.canvasEl.addEventListener("contextmenu", (e) => e.preventDefault());
    this.canvasEl.addEventListener("pointerdown", (e) => this.handlePointerDown(e));
    window.addEventListener("pointermove", (e) => this.handlePointerMove(e));
    window.addEventListener("pointerup", (e) => this.handlePointerUp(e));
    this.canvasEl.addEventListener("pointerenter", () => {
      this._pointerInsideCanvas = true;
    });
    this.canvasEl.addEventListener("pointerleave", () => {
      this._pointerInsideCanvas = false;
      if (!this.draggedNode && !this.isPanning && this.hoveredNodeId !== null) {
        this.hoveredNodeId = null;
        this.canvasEl.style.cursor = "grab";
        this.renderSideFooter();
        this.scheduleDraw();
      }
    });

    window.addEventListener("keydown", (e) => this.handleKeydown(e));
    window.addEventListener("keyup", (e) => this.handleKeyup(e));
    window.addEventListener("blur", () => {
      this.spacePressed = false;
    });
  }

  syncControlStates() {
    this.localToggleBtn?.classList.toggle("active", this.localMode);
    this.sideLocalToggleBtn?.classList.toggle("active", this.localMode);
    this.clusterToggleBtn?.classList.toggle("active", this.clusterMode);
    this.sideClusterToggleBtn?.classList.toggle("active", this.clusterMode);
    this.orphansToggleBtn?.classList.toggle("active", this.showOrphans);
    if (this.ghostsToggleBtn) {
      this.ghostsToggleBtn.classList.toggle("active", this.showGhosts);
      this.ghostsToggleBtn.title =
        this.omittedGhostCount > 0
          ? `Show Top Unresolved Ghost Links (${this.omittedGhostCount.toLocaleString()} rare ghosts capped)`
          : "Show Unresolved Ghost Links";
    }
    this.arrowsToggleBtn?.classList.toggle("active", this.showArrows);
    this.skillsToggleBtn?.classList.toggle("active", this.showSkills);
    this.sideFilterToggleBtn?.classList.toggle("active", this.sideFiltersOpen);
  }

  setSideFiltersOpen(open, { focusInput = false } = {}) {
    this.sideFiltersOpen = Boolean(open);
    this.viewEl?.classList.toggle("side-filters-open", this.sideFiltersOpen);
    this.syncControlStates();
    if (this.sideFiltersOpen && focusInput) {
      this.filterInputEl?.focus();
      this.filterInputEl?.select();
    }
    this.resizeCanvas();
    this.draw();
    if (this.isOpen) {
      requestAnimationFrame(() => {
        if (this.isOpen) {
          this.resizeCanvas();
          this.draw();
        }
      });
    }
  }

  resetToDefault({ reload = false, relayout = false, notify = false } = {}) {
    this.cameraAnim = null;
    this.localMode = false;
    this.clusterMode = false;
    this.communityAnchors.clear();
    this.localCenterId = null;
    this.showOrphans = true;
    if (!this._userToggledGhosts) {
      this.showGhosts = true;
    }
    this.showArrows = true;
    this.showSkills = true;
    this.filterText = "";
    if (this.filterInputEl) {
      this.filterInputEl.value = "";
    }
    this.activeFolderGroup = null;
    this.hoveredFolderGroup = null;
    this.selectedNodeId = null;
    this.hoveredNodeId = null;
    this.draggedNode = null;
    this.isPanning = false;
    this.lastClickNodeId = null;
    this.lastClickTime = 0;
    this.activePulseUntil = 0;
    this.sideFiltersOpen = false;
    this.viewEl?.classList.remove("side-filters-open");
    this.camera = { x: 0, y: 0, zoom: 1 };
    if (this.canvasEl) {
      this.canvasEl.style.cursor = "grab";
    }
    this.syncControlStates();

    if (!reload && !relayout) {
      this.stopSimulation();
      this.glRenderer?.clear();
      this.nodes = [];
      this.nodesByPriority = [];
      this.clearDisplayEdges();
      this.nodeMap.clear();
      this.rawToActiveIdx = new Int32Array(0);
      this.outOffsets = new Int32Array(0);
      this.outTargets = new Int32Array(0);
      this.outWeights = new Int32Array(0);
      this.inOffsets = new Int32Array(0);
      this.inTargets = new Int32Array(0);
      this.inWeights = new Int32Array(0);
      this._spatialGrid = null;
      this._spatialGridDirty = true;
      this._glEdgesDirty = true;
      this._glNodesDirty = true;
      this._glPosDirty = true;
      this.relevanceMap = null;
      if (this.legendEl) this.legendEl.innerHTML = "";
      this.renderInspector();
      this.renderSideFooter();
      return;
    }

    if (reload && this.isOpen) {
      this.loadAndRender(true);
    } else if (relayout && this.isOpen) {
      if (this.rawNodes.length > 0) {
        this.rebuildActiveGraph(true);
      } else {
        this.loadAndRender(true);
      }
    }

    if (notify) {
      this.onToast("Graph reset to default", false);
    }
  }

  setDisplayMode(mode) {
    const nextMode = mode === "fullscreen" ? "fullscreen" : "side";
    const changed = this.displayMode !== nextMode;
    this.displayMode = nextMode;
    if (this.viewEl) {
      this.viewEl.dataset.mode = nextMode;
    }
    this.renderInspector();
    this.renderSideFooter();

    if (this.isOpen) {
      this.resizeCanvas();
      if (this.width > 0 && this.height > 0 && this.hasBuiltGraph) {
        if (changed && this.nodes.length > 0) {
          this.fitToView(false);
          this._hasFramedView = true;
        } else {
          this.draw();
        }
      }
      requestAnimationFrame(() => {
        if (!this.isOpen) return;
        this.resizeCanvas();
        if (changed && this.nodes.length > 0) {
          this.fitToView(false);
          this._hasFramedView = true;
        } else {
          this.draw();
        }
      });
    }
  }

  clearData() {
    if (this._prewarmTimer) {
      clearTimeout(this._prewarmTimer);
      this._prewarmTimer = null;
    }
    this.cancelIdleWarmup();
    this.loadedGeneration = null;
    this.hasBuiltGraph = false;
    this._hasFramedView = false;
    this._loadInFlight = null;
    this._interactiveLoadWanted = false;
    this._interactiveResetWanted = false;
    this._userToggledGhosts = false;
    this.omittedGhostCount = 0;
    this.resetToDefault({ reload: false, relayout: false });
    this.rawNodes = [];
    this.rawEdges = [];
    this.rawEdgeTriples = new Int32Array(0);
    this.rawIdxById.clear();
    this.rawIdxByNormId.clear();
    this.communities = [];
    this.folderIndexMap.clear();
    this.communityLabelMap.clear();
    this.communityAnchors.clear();
    if (this.statsEl) this.statsEl.textContent = "0 nodes · 0 links";
    if (this.sideStatsEl) this.sideStatsEl.textContent = "0 nodes · 0 links";
  }

  findNodeById(id) {
    if (!id) return null;
    const direct = this.nodeMap.get(id);
    if (direct) return direct;
    const targetNorm = normalizeNodeId(id);
    for (const node of this.nodes) {
      if (normalizeNodeId(node.id) === targetNorm) return node;
    }
    return null;
  }

  isCurrentNode(node, currentFile) {
    if (!node || !currentFile) return false;
    return normalizeNodeId(node.id) === normalizeNodeId(currentFile);
  }

  handleEscape() {
    if (!this.isOpen) return false;
    const active = document.activeElement;
    if (active === this.filterInputEl) {
      if (this.filterInputEl.value) {
        this.filterInputEl.value = "";
        this.filterText = "";
        this.rebuildActiveGraph(false);
      } else {
        this.filterInputEl.blur();
        if (this.displayMode === "side" && this.sideFiltersOpen) {
          this.setSideFiltersOpen(false);
        }
      }
      return true;
    }
    if (this.displayMode === "fullscreen" && this.selectedNodeId) {
      this.selectNode(null);
      return true;
    }
    if (this.activeFolderGroup) {
      this.activeFolderGroup = null;
      this.rebuildActiveGraph(false);
      return true;
    }
    if (this.displayMode === "side" && this.sideFiltersOpen) {
      this.setSideFiltersOpen(false);
      return true;
    }
    return false;
  }

  handleKeydown(e) {
    if (!this.isOpen) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const active = document.activeElement;
    const isTyping =
      active &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        active.isContentEditable);

    if (e.code === "Space" && !isTyping) {
      if (this.displayMode === "fullscreen" || this._pointerInsideCanvas || this.viewEl?.contains(active)) {
        e.preventDefault();
        if (!this.spacePressed) {
          this.spacePressed = true;
          if (!this.draggedNode && !this.isPanning && this.canvasEl) {
            this.canvasEl.style.cursor = "grab";
          }
        }
        return;
      }
    }

    if (this.displayMode === "side") {
      if (!active || !this.viewEl?.contains(active)) return;
    } else if (active?.closest?.(".ai-panel")) {
      return;
    }

    if (e.key === "Escape") {
      if (this.displayMode === "side" && this.handleEscape()) {
        e.preventDefault();
      }
      return;
    }

    if (isTyping) return;

    if (e.key === "/") {
      e.preventDefault();
      if (this.displayMode === "side") {
        this.setSideFiltersOpen(true, { focusInput: true });
      } else {
        this.filterInputEl?.focus();
        this.filterInputEl?.select();
      }
    } else if (e.key === "f" || e.key === "F") {
      e.preventDefault();
      this.fitToView(true);
    } else if (e.key === "l" || e.key === "L") {
      e.preventDefault();
      this.toggleLocalMode();
    } else if (e.key === "b" || e.key === "B") {
      e.preventDefault();
      this.toggleClusterMode();
    } else if (e.key === "c" || e.key === "C") {
      e.preventDefault();
      this.locateCurrentNode(true);
    } else if (e.key === "r" || e.key === "R") {
      e.preventDefault();
      this.resetToDefault({ reload: true, notify: true });
    } else if (e.key === "Enter" && this.selectedNodeId) {
      if (active && active.closest?.(".graph-controls, .graph-inspector, .graph-legend")) {
        return;
      }
      const selected = this.findNodeById(this.selectedNodeId);
      if (selected) {
        e.preventDefault();
        this.onOpenNode(selected);
      }
    }
  }

  handleKeyup(e) {
    if (e.code === "Space" && this.spacePressed) {
      this.spacePressed = false;
      if (this.isOpen && !this.draggedNode && !this.isPanning && this.canvasEl) {
        this.canvasEl.style.cursor = this.hoveredNodeId ? "pointer" : "grab";
      }
    }
  }

  toggleLocalMode(explicitCenterId = null) {
    if (explicitCenterId) {
      if (this.localMode && this.localCenterId === explicitCenterId) {
        this.localMode = false;
        this.localCenterId = null;
      } else {
        this.localMode = true;
        this.localCenterId = explicitCenterId;
      }
      this.syncControlStates();
      this.rebuildActiveGraph(true);
      return;
    }

    const center = this.selectedNodeId || this.getCurrentFile();
    if (!this.localMode && !center) {
      this.onToast("Select a node or open a note first to inspect its 1-hop subgraph", false);
      return;
    }
    this.localMode = !this.localMode;
    this.localCenterId = this.localMode ? center : null;
    this.syncControlStates();
    this.rebuildActiveGraph(true);
  }

  toggleClusterMode() {
    this.clusterMode = !this.clusterMode;
    this.activeFolderGroup = null;
    this.hoveredFolderGroup = null;
    if (!this.clusterMode) {
      this.communityAnchors.clear();
    }
    this.syncControlStates();
    if (this.rawNodes.length > 1500) {
      this.invoke("get_graph_layout_binary", { clusterMode: this.clusterMode })
        .then((buf) => {
          if (buf instanceof ArrayBuffer && buf.byteLength >= 8) {
            this._rawPositions = new Float32Array(buf);
          }
          if (this.rawNodes.length > 0) {
            this.rebuildActiveGraph(true);
          }
        })
        .catch(() => {
          if (this.rawNodes.length > 0) {
            this.rebuildActiveGraph(true);
          }
        });
      return;
    }
    if (this.rawNodes.length > 0) {
      this.rebuildActiveGraph(true);
    }
  }

  cancelIdleWarmup() {
    this._idleWarmupRemaining = 0;
    if (!this._idleWarmupHandle) return;
    if (this._idleWarmupHandle.type === "idle" && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(this._idleWarmupHandle.id);
    } else {
      clearTimeout(this._idleWarmupHandle.id);
    }
    this._idleWarmupHandle = null;
  }

  startIdleWarmup(totalSteps) {
    this.cancelIdleWarmup();
    if (this.isOpen || this.nodes.length === 0 || totalSteps <= 0) return;
    this._idleWarmupRemaining = totalSteps;

    const scheduleNext = () => {
      if (this.isOpen || this._idleWarmupRemaining <= 0) {
        this._idleWarmupHandle = null;
        return;
      }
      if (typeof window.requestIdleCallback === "function") {
        const id = window.requestIdleCallback(runSlice, { timeout: 120 });
        this._idleWarmupHandle = { type: "idle", id };
      } else {
        const id = setTimeout(() => runSlice(null), 16);
        this._idleWarmupHandle = { type: "timeout", id };
      }
    };

    const runSlice = (deadline) => {
      this._idleWarmupHandle = null;
      if (this.isOpen || this._idleWarmupRemaining <= 0 || this.nodes.length === 0) {
        this._idleWarmupRemaining = 0;
        return;
      }
      const sliceStart = performance.now();
      while (this._idleWarmupRemaining > 0 && this.energy >= 0.015) {
        this.stepPhysics();
        this._idleWarmupRemaining -= 1;
        if (performance.now() - sliceStart >= 6) break;
        if (deadline && typeof deadline.timeRemaining === "function" && deadline.timeRemaining() < 2) {
          break;
        }
      }
      if (this.energy < 0.015) {
        this._idleWarmupRemaining = 0;
      }
      if (this._idleWarmupRemaining > 0 && !this.isOpen) {
        scheduleNext();
      }
    };

    scheduleNext();
  }

  schedulePrewarm(delayMs = 350) {
    if (this._prewarmTimer) {
      clearTimeout(this._prewarmTimer);
      this._prewarmTimer = null;
    }
    if (this.isOpen || this.hasBuiltGraph) return;
    this._prewarmTimer = setTimeout(() => {
      this._prewarmTimer = null;
      this.prewarmInBackground();
    }, delayMs);
  }

  prewarmInBackground() {
    if (this.isOpen || this.hasBuiltGraph || this._loadInFlight) return;
    this.loadAndRender(false, { background: true });
  }

  ensureGlRenderer() {
    if (this.glRenderer?.supported) return this.glRenderer;
    if (!this.glCanvasEl || !this.isOpen) return null;
    if (!this.width || !this.height) {
      this.resizeCanvas();
    }
    this.glRenderer = new GraphWebGLRenderer(this.glCanvasEl);
    if (this.glRenderer.supported) {
      this.glRenderer.resize(this.width, this.height, this.dpr);
      this._glEdgesDirty = true;
      this._glNodesDirty = true;
      this._glPosDirty = true;
      return this.glRenderer;
    }
    return null;
  }

  scheduleClosedGraphRelease() {
    if (this._gpuReleaseTimer) clearTimeout(this._gpuReleaseTimer);
    this._gpuReleaseTimer = setTimeout(() => {
      this._gpuReleaseTimer = null;
      if (!this.isOpen) this.releaseClosedGraphMemory();
    }, 15000);
  }

  releaseClosedGraphMemory() {
    if (this.isOpen) return;
    const positions = new Map();
    for (const node of this.nodes) {
      if (node?.id) positions.set(node.id, [node.x, node.y]);
    }
    this._settledPositions = positions.size ? positions : this._settledPositions;
    this.glRenderer?.dispose();
    this.glRenderer = null;
    if (this.glCanvasEl && this.glCanvasEl.parentNode) {
      const freshCanvas = this.glCanvasEl.cloneNode(false);
      this.glCanvasEl.replaceWith(freshCanvas);
      this.glCanvasEl = freshCanvas;
    }
    this.rawNodes = [];
    this.rawEdges = [];
    this.rawEdgeTriples = new Int32Array(0);
    this._rawPositions = new Float32Array(0);
    this.rawIdxById = new Map();
    this.rawIdxByNormId = new Map();
    this.clearDisplayEdges();
    this.nodes = [];
    this.nodesByPriority = [];
    this.nodeMap = new Map();
    this.outOffsets = new Int32Array(0);
    this.outTargets = new Int32Array(0);
    this.outWeights = new Int32Array(0);
    this.inOffsets = new Int32Array(0);
    this.inTargets = new Int32Array(0);
    this.inWeights = new Int32Array(0);
    this._glEdgeBuf = new Float32Array(0);
    this._glNodeBuf = new Float32Array(0);
    this._glPosBuf = new Float32Array(0);
    this.hasBuiltGraph = false;
    this._hasFramedView = false;
    this.loadedGeneration = null;
  }

  setVisible(open) {
    const wasOpen = this.isOpen;
    this.isOpen = Boolean(open);
    if (!this.isOpen) {
      this.stopSimulation();
      this.cancelIdleWarmup();
      this.scheduleClosedGraphRelease();
      this.draggedNode = null;
      this.isPanning = false;
      this.panButton = -1;
      this.hoveredNodeId = null;
      this.spacePressed = false;
      this.cameraAnim = null;
      if (this.canvasEl) {
        this.canvasEl.style.cursor = "grab";
      }
      return;
    }

    if (this._prewarmTimer) {
      clearTimeout(this._prewarmTimer);
      this._prewarmTimer = null;
    }
    if (this._gpuReleaseTimer) {
      clearTimeout(this._gpuReleaseTimer);
      this._gpuReleaseTimer = null;
    }
    this.cancelIdleWarmup();
    this.resizeCanvas();

    if (!wasOpen) {
      if (this.hasBuiltGraph && this.nodes.length > 0) {
        this.computeCurrentRelevance();
        this.syncControlStates();
        this.renderInspector();
        this.renderSideFooter();
        if (!this._hasFramedView) {
          this.fitToView(false);
          this._hasFramedView = true;
        } else {
          this.draw();
        }
        if (this.energy >= 0.015) {
          this.wakeSimulation(this.energy);
        }
        this.loadAndRender(false, { background: true });
      } else {
        this.loadAndRender(false);
      }
    }
  }

  async loadAndRender(resetPositions = false, { background = false } = {}) {
    if (!background && !this.isOpen) return;
    if (!background) {
      this._interactiveLoadWanted = true;
      if (resetPositions) this._interactiveResetWanted = true;
    }

    if (this._loadInFlight) {
      await this._loadInFlight;
      if (this.isOpen && this.hasBuiltGraph && !this._hasFramedView && this.nodes.length > 0) {
        this.resizeCanvas();
        this.fitToView(false);
        this._hasFramedView = true;
        if (this.energy >= 0.015) {
          this.wakeSimulation(this.energy);
        }
      }
      return;
    }

    const knownGeneration = resetPositions ? null : this.loadedGeneration;
    const reqPromise = this.invoke("get_vault_graph_binary", {
      knownGeneration,
      clusterMode: this.clusterMode,
    })
      .then((res) => parseSwg1Buffer(res) || this.invoke("get_vault_graph", { knownGeneration }))
      .catch(() => this.invoke("get_vault_graph", { knownGeneration }));
    this._loadInFlight = reqPromise;
    if (this.isOpen && this.rawNodes.length === 0) {
      this.scheduleDraw();
    }

    try {
      const data = await reqPromise;
      const effectiveBackground =
        background && !this._interactiveLoadWanted && !this.isOpen;
      const effectiveReset = resetPositions || this._interactiveResetWanted;

      if (data?.unchanged) {
        if (typeof data.generation === "number") {
          this.loadedGeneration = data.generation;
        }
        if (effectiveReset && this.rawNodes.length > 0) {
          this.rebuildActiveGraph(true, { deferWarmup: effectiveBackground });
        }
        return;
      }

      this.loadedGeneration =
        typeof data?.generation === "number" ? data.generation : this.loadedGeneration;
      this.rawNodes = data?.nodes || [];
      this.omittedGhostCount = Number(data?.omitted_ghost_count) || 0;
      this.rawIdxById = new Map();
      this.rawIdxByNormId = new Map();
      let ghostCount = 0;
      for (let i = 0; i < this.rawNodes.length; i++) {
        const n = this.rawNodes[i];
        this.rawIdxById.set(n.id, i);
        this.rawIdxByNormId.set(normalizeNodeId(n.id), i);
        if (!n.exists || n.kind === "ghost") ghostCount++;
      }

      if (data?.edge_triples instanceof Int32Array) {
        this.rawEdgeTriples = data.edge_triples;
        this.rawEdges = [];
      } else if (Array.isArray(data?.edge_triples)) {
        this.rawEdgeTriples = Int32Array.from(data.edge_triples);
        this.rawEdges = [];
      } else {
        this.rawEdges = data?.edges || [];
        const tmp = new Int32Array(this.rawEdges.length * 3);
        let write = 0;
        for (let i = 0; i < this.rawEdges.length; i++) {
          const e = this.rawEdges[i];
          const si = this.rawIdxById.get(e.source);
          const ti = this.rawIdxById.get(e.target);
          if (si === undefined || ti === undefined || si === ti) continue;
          tmp[write++] = si;
          tmp[write++] = ti;
          tmp[write++] = Math.max(1, Number(e.weight) || 1);
        }
        this.rawEdgeTriples = tmp.subarray(0, write);
      }
      this._rawPositions =
        data?.positions instanceof Float32Array ? data.positions : new Float32Array(0);

      if (!this._userToggledGhosts) {
        this.showGhosts = ghostCount <= 1500 && this.omittedGhostCount === 0;
      }

      this.communities = Array.isArray(data?.communities) ? data.communities : [];
      this.communityLabelMap = new Map(
        this.communities.map((c) => [c.id, c.label || `Topic ${c.id + 1}`])
      );

      const uniqueTopFolders = Array.from(
        new Set(
          this.rawNodes
            .filter((n) => n.exists && n.kind !== "skill" && topLevelFolder(n.folder))
            .map((n) => topLevelFolder(n.folder))
        )
      ).sort((a, b) => a.localeCompare(b));
      this.folderIndexMap = new Map(uniqueTopFolders.map((f, idx) => [f, idx]));

      if (this.localMode && !this.localCenterId) {
        const cur = this.getCurrentFile();
        if (cur) {
          this.localCenterId = cur;
        } else {
          this.localMode = false;
        }
      }

      this.syncControlStates();
      this.rebuildActiveGraph(effectiveReset || !this.hasBuiltGraph, {
        deferWarmup: effectiveBackground,
      });
    } catch (err) {
      if (!background || this.isOpen) {
        this.onToast(`Failed to load graph: ${err}`, true);
      }
    } finally {
      if (this._loadInFlight === reqPromise) {
        this._loadInFlight = null;
        this._interactiveLoadWanted = false;
        this._interactiveResetWanted = false;
        if (this.isOpen && this.nodes.length === 0) {
          this.scheduleDraw();
        }
      }
    }
  }

  handleActiveFileChanged(relPath) {
    if (this.localMode && relPath) {
      this.localCenterId = relPath;
      this.rebuildActiveGraph(false);
      return;
    }
    if (this.displayMode === "fullscreen" && relPath) {
      this.selectedNodeId = relPath;
    }
    this.computeCurrentRelevance();
    this.renderInspector();
    this.renderSideFooter();
    if (!this.isOpen) return;

    const activeNode = relPath ? this.findNodeById(relPath) : null;
    if (activeNode && this.width > 0 && this.height > 0) {
      const screen = this.worldToScreen(activeNode.x, activeNode.y);
      const outOfComfortableView =
        screen.x < this.width * 0.15 ||
        screen.x > this.width * 0.85 ||
        screen.y < this.height * 0.15 ||
        screen.y > this.height * 0.85;
      if (outOfComfortableView) {
        this.animateCameraTo(
          {
            x: -activeNode.x,
            y: -activeNode.y,
            zoom: Math.max(this.camera.zoom, 0.55),
          },
          240
        );
        return;
      }
    }
    this.draw();
  }

  getDirectedWeight(srcIdx, dstIdx) {
    if (srcIdx < 0 || srcIdx >= this.nodes.length) return 0;
    const start = this.outOffsets[srcIdx];
    const end = this.outOffsets[srcIdx + 1];
    for (let k = start; k < end; k++) {
      if (this.outTargets[k] === dstIdx) return this.outWeights[k];
    }
    return 0;
  }

  getUndirectedNeighborIndices(nodeIdx) {
    const set = new Set();
    if (nodeIdx < 0 || nodeIdx >= this.nodes.length) return set;
    const oStart = this.outOffsets[nodeIdx];
    const oEnd = this.outOffsets[nodeIdx + 1];
    for (let k = oStart; k < oEnd; k++) {
      set.add(this.outTargets[k]);
    }
    const iStart = this.inOffsets[nodeIdx];
    const iEnd = this.inOffsets[nodeIdx + 1];
    for (let k = iStart; k < iEnd; k++) {
      set.add(this.inTargets[k]);
    }
    return set;
  }

  getUndirectedNeighborIds(node) {
    const set = new Set();
    if (!node || typeof node._idx !== "number") return set;
    for (const idx of this.getUndirectedNeighborIndices(node._idx)) {
      const nb = this.nodes[idx];
      if (nb) set.add(nb.id);
    }
    return set;
  }

  countSharedNeighbors(nodeIdx, curIdx, curAdjSet) {
    let shared = 0;
    const seen = new Set();
    const oStart = this.outOffsets[nodeIdx];
    const oEnd = this.outOffsets[nodeIdx + 1];
    for (let k = oStart; k < oEnd; k++) {
      const nb = this.outTargets[k];
      if (nb !== curIdx && curAdjSet.has(nb) && !seen.has(nb)) {
        seen.add(nb);
        shared++;
      }
    }
    const iStart = this.inOffsets[nodeIdx];
    const iEnd = this.inOffsets[nodeIdx + 1];
    for (let k = iStart; k < iEnd; k++) {
      const nb = this.inTargets[k];
      if (nb !== curIdx && curAdjSet.has(nb) && !seen.has(nb)) {
        seen.add(nb);
        shared++;
      }
    }
    return shared;
  }

  computeCurrentRelevance() {
    const currentNode = this.findNodeById(this.getCurrentFile());
    if (!currentNode || typeof currentNode._idx !== "number") {
      this.relevanceMap = null;
      return;
    }

    const curIdx = currentNode._idx;
    const curOutSet = new Set();
    for (let k = this.outOffsets[curIdx]; k < this.outOffsets[curIdx + 1]; k++) {
      curOutSet.add(this.outTargets[k]);
    }
    const curInSet = new Set();
    for (let k = this.inOffsets[curIdx]; k < this.inOffsets[curIdx + 1]; k++) {
      curInSet.add(this.inTargets[k]);
    }
    const curAdj = this.getUndirectedNeighborIndices(curIdx);

    const hopByIdx = new Int8Array(this.nodes.length);
    hopByIdx.fill(3);
    hopByIdx[curIdx] = 0;
    const queue = [curIdx];
    for (let qIdx = 0; qIdx < queue.length; qIdx++) {
      const idx = queue[qIdx];
      const hop = hopByIdx[idx];
      if (hop >= 2) continue;
      for (let k = this.outOffsets[idx]; k < this.outOffsets[idx + 1]; k++) {
        const nxt = this.outTargets[k];
        if (hopByIdx[nxt] === 3) {
          hopByIdx[nxt] = hop + 1;
          queue.push(nxt);
        }
      }
      for (let k = this.inOffsets[idx]; k < this.inOffsets[idx + 1]; k++) {
        const nxt = this.inTargets[k];
        if (hopByIdx[nxt] === 3) {
          hopByIdx[nxt] = hop + 1;
          queue.push(nxt);
        }
      }
    }

    const map = new Map();
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      const hop = hopByIdx[i];
      if (hop === 0) {
        map.set(node.id, { hop: 0, score: 1.0, mutual: true, shared: 0 });
      } else if (hop === 1) {
        const fwd = this.getDirectedWeight(curIdx, i);
        const rev = this.getDirectedWeight(i, curIdx);
        const mutual = curOutSet.has(i) && curInSet.has(i);
        const shared = this.countSharedNeighbors(i, curIdx, curAdj);
        const totalWeight = Math.max(1, fwd + rev);
        const citeBoost = Math.min(0.22, Math.log2(totalWeight) * 0.11);
        const score = mutual
          ? Math.min(0.92, 0.72 + citeBoost + shared * 0.025)
          : Math.min(0.84, 0.48 + citeBoost + shared * 0.03);
        const tieScore = totalWeight + (mutual ? 1.5 : 0) + Math.min(2, shared * 0.45);
        const strength = tieScore >= 4.0 ? "strong" : tieScore >= 2.5 ? "medium" : "weak";
        map.set(node.id, {
          hop: 1,
          score,
          mutual,
          shared,
          totalWeight,
          strength,
        });
      } else if (hop === 2) {
        const shared = this.countSharedNeighbors(i, curIdx, curAdj);
        const score = Math.min(0.38, 0.22 + shared * 0.05);
        map.set(node.id, { hop: 2, score, mutual: false, shared });
      } else {
        map.set(node.id, { hop: 3, score: 0.12, mutual: false, shared: 0 });
      }
    }

    this.relevanceMap = map;
  }

  locateCurrentNode(animate = true) {
    const curFile = this.getCurrentFile();
    const targetNode = curFile
      ? this.findNodeById(curFile)
      : this.selectedNodeId
        ? this.findNodeById(this.selectedNodeId)
        : null;
    if (!targetNode) {
      this.onToast("Open a note first to center on its node", false);
      return;
    }
    const targetCam = {
      x: -targetNode.x,
      y: -targetNode.y,
      zoom: Math.max(this.camera.zoom, this.displayMode === "side" ? 0.85 : 1.0),
    };
    this.activePulseUntil = performance.now() + 900;
    if (animate) {
      this.animateCameraTo(targetCam, 240);
    } else {
      this.cameraAnim = null;
      this.camera = targetCam;
      this.draw();
    }
  }

  nodeGroupKey(node) {
    if (!node.exists || node.kind === "ghost") return "__ghost__";
    if (this.clusterMode) {
      if (typeof node.community_id === "number" && node.community_id >= 0) {
        return `topic:${node.community_id}`;
      }
      if (node.kind === "skill") return "__skill__";
      return "__unclustered__";
    }
    if (node.kind === "skill") return "__skill__";
    const top = topLevelFolder(node.folder);
    return top ? `folder:${top}` : "__root__";
  }

  nodeGroupLabel(groupKey) {
    if (groupKey === "__ghost__") return "Unresolved";
    if (groupKey === "__skill__") return "@skills";
    if (groupKey === "__root__") return "Root Vault";
    if (groupKey === "__unclustered__") return "Long Tail";
    if (groupKey.startsWith("topic:")) {
      const cid = Number(groupKey.slice(6));
      return this.communityLabelMap.get(cid) || `Topic ${cid + 1}`;
    }
    return groupKey.slice(7);
  }

  computeCommunityAnchors(nodes, spacing) {
    const counts = new Map();
    for (let i = 0; i < nodes.length; i++) {
      const g = nodes[i].groupKey;
      if (g && g !== "__ghost__") {
        counts.set(g, (counts.get(g) || 0) + 1);
      }
    }

    const groups = Array.from(counts.entries())
      .map(([key, count]) => ({
        key,
        count,
        rank: key.startsWith("topic:")
          ? Number(key.slice(6))
          : key === "__unclustered__"
            ? 1000
            : 1001,
      }))
      .sort((a, b) => a.rank - b.rank || b.count - a.count);

    const anchors = new Map();
    if (groups.length === 0) {
      this.communityAnchors = anchors;
      return;
    }

    const gap = Math.max(95, spacing * 3.6);
    const placed = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const radius = Math.max(spacing * 2.8, spacing * 1.12 * Math.sqrt(g.count) + spacing * 1.4);
      let x = 0;
      let y = 0;
      if (i > 0) {
        const angle = i * 2.399963229728653;
        const r = Math.max(gap + radius, gap * 1.65 * Math.sqrt(i));
        x = Math.cos(angle) * r;
        y = Math.sin(angle) * r;
      }
      placed.push({ key: g.key, count: g.count, radius, x, y });
    }

    for (let iter = 0; iter < 20; iter++) {
      for (let i = 0; i < placed.length; i++) {
        for (let j = i + 1; j < placed.length; j++) {
          const a = placed[i];
          const b = placed[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let dist = Math.hypot(dx, dy);
          const minDist = a.radius + b.radius + gap;
          if (dist < 0.01) {
            dx = 1;
            dy = 0.5;
            dist = Math.hypot(dx, dy);
          }
          if (dist < minDist) {
            const push = (minDist - dist) * 0.5;
            const nx = (dx / dist) * push;
            const ny = (dy / dist) * push;
            if (i === 0) {
              b.x += nx * 2;
              b.y += ny * 2;
            } else {
              a.x -= nx;
              a.y -= ny;
              b.x += nx;
              b.y += ny;
            }
          }
        }
      }
    }

    let cx = 0;
    let cy = 0;
    let totalWeight = 0;
    for (const p of placed) {
      cx += p.x * p.count;
      cy += p.y * p.count;
      totalWeight += p.count;
    }
    if (totalWeight > 0) {
      cx /= totalWeight;
      cy /= totalWeight;
    }

    for (const p of placed) {
      anchors.set(p.key, {
        x: p.x - cx,
        y: p.y - cy,
        radius: p.radius,
        count: p.count,
      });
    }
    this.communityAnchors = anchors;
  }

  rebuildActiveGraph(resetPositions = false, { deferWarmup = false } = {}) {
    this.hasBuiltGraph = true;
    const prevPositions = new Map();
    if (this._settledPositions) {
      for (const [id, pos] of this._settledPositions) {
        prevPositions.set(id, { x: pos[0], y: pos[1], vx: 0, vy: 0 });
      }
      this._settledPositions = null;
    }
    if (!resetPositions) {
      for (const n of this.nodes) {
        prevPositions.set(n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy });
      }
    }

    const currentFile = this.getCurrentFile();
    const localFocus = this.localMode ? this.localCenterId || currentFile : null;
    const localFocusNorm = normalizeNodeId(localFocus);
    let allowedRawSet = null;

    if (localFocusNorm) {
      allowedRawSet = new Set();
      const focusRawIdx = this.rawIdxByNormId.get(localFocusNorm);
      if (focusRawIdx !== undefined) {
        allowedRawSet.add(focusRawIdx);
        const triples = this.rawEdgeTriples;
        for (let k = 0; k < triples.length; k += 3) {
          const s = triples[k];
          const t = triples[k + 1];
          if (s === focusRawIdx || t === focusRawIdx) {
            allowedRawSet.add(s);
            allowedRawSet.add(t);
          }
        }
      }
    }

    const q = this.filterText;
    const rawCount = this.rawNodes.length;
    const rawToActive = new Int32Array(rawCount);
    rawToActive.fill(-1);
    const candidateRawIdx = [];
    const candidateNodes = [];

    for (let rawIdx = 0; rawIdx < rawCount; rawIdx++) {
      const n = this.rawNodes[rawIdx];
      const isFocus = Boolean(localFocusNorm && normalizeNodeId(n.id) === localFocusNorm);
      const isCurrent = this.isCurrentNode(n, currentFile);
      if (!this.showGhosts && (!n.exists || n.kind === "ghost") && !isCurrent && !isFocus) {
        continue;
      }
      if (!this.showSkills && n.kind === "skill" && !isFocus) continue;
      if (allowedRawSet && !allowedRawSet.has(rawIdx)) continue;
      if (!this.showOrphans && n.degree === 0 && !isCurrent && !isFocus) {
        continue;
      }
      if (this.activeFolderGroup && this.nodeGroupKey(n) !== this.activeFolderGroup) {
        if (!isFocus) continue;
      }
      if (q) {
        const hay = `${n.label} ${n.rel_path || ""} ${n.folder || ""} ${n.skill_slug || ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rawToActive[rawIdx] = candidateNodes.length;
      candidateRawIdx.push(rawIdx);
      candidateNodes.push(n);
    }

    const count = candidateNodes.length;
    const triples = this.rawEdgeTriples;
    const outCount = new Int32Array(count);
    const inCount = new Int32Array(count);
    const visibleDegree = new Int32Array(count);
    let activeEdgeCount = 0;

    for (let k = 0; k < triples.length; k += 3) {
      const s = rawToActive[triples[k]];
      const t = rawToActive[triples[k + 1]];
      if (s >= 0 && t >= 0 && s !== t) {
        outCount[s]++;
        inCount[t]++;
        visibleDegree[s]++;
        visibleDegree[t]++;
        activeEdgeCount++;
      }
    }

    const outOffsets = new Int32Array(count + 1);
    const inOffsets = new Int32Array(count + 1);
    for (let i = 0; i < count; i++) {
      outOffsets[i + 1] = outOffsets[i] + outCount[i];
      inOffsets[i + 1] = inOffsets[i] + inCount[i];
    }

    const outTargets = new Int32Array(activeEdgeCount);
    const outWeights = new Int32Array(activeEdgeCount);
    const inTargets = new Int32Array(activeEdgeCount);
    const inWeights = new Int32Array(activeEdgeCount);
    const outCursor = new Int32Array(outOffsets.subarray(0, count));
    const inCursor = new Int32Array(inOffsets.subarray(0, count));

    const nodeCountAll = Math.max(1, rawCount);
    const spacing = count > 1000 ? 22 : count > 200 ? 34 : 58;
    const prevNodeCount = this.nodes.length;
    const prevEdgeCount = this.edgeCount;

    const preparedNodes = new Array(count);
    for (let i = 0; i < count; i++) {
      const n = candidateNodes[i];
      const groupKey = this.nodeGroupKey(n);
      const visDegree = visibleDegree[i];
      const prRatio =
        typeof n.pagerank === "number" && n.pagerank > 0 ? n.pagerank * nodeCountAll : 1;
      const excessPr = Math.max(0, prRatio - 1);
      let baseRadius;
      if (!n.exists || n.kind === "ghost") {
        baseRadius = 6;
      } else if (n.kind === "skill") {
        baseRadius = Math.min(14.5, 6.5 + Math.sqrt(excessPr) * 2.2 + Math.sqrt(visDegree) * 0.8);
      } else {
        baseRadius = Math.min(19, 6.5 + Math.sqrt(excessPr) * 3.4 + Math.sqrt(visDegree) * 0.85);
      }
      const labelScore =
        visDegree * 10 +
        Math.round((n.pagerank || 0) * nodeCountAll * 120) +
        (n.kind === "skill" ? 1500 : 0) +
        (n.exists ? 1 : 0);

      const prev = prevPositions.get(n.id);
      const rawIdx = candidateRawIdx[i];
      if (prev) {
        preparedNodes[i] = {
          ...n,
          _idx: i,
          groupKey,
          visDegree,
          _baseRadius: baseRadius,
          _labelScore: labelScore,
          x: prev.x,
          y: prev.y,
          vx: prev.vx,
          vy: prev.vy,
        };
      } else if (localFocusNorm && normalizeNodeId(n.id) === localFocusNorm) {
        preparedNodes[i] = {
          ...n,
          _idx: i,
          groupKey,
          visDegree,
          _baseRadius: baseRadius,
          _labelScore: labelScore,
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
        };
      } else if (!localFocusNorm && this._rawPositions.length >= rawIdx * 2 + 2) {
        preparedNodes[i] = {
          ...n,
          _idx: i,
          groupKey,
          visDegree,
          _baseRadius: baseRadius,
          _labelScore: labelScore,
          x: this._rawPositions[rawIdx * 2],
          y: this._rawPositions[rawIdx * 2 + 1],
          vx: 0,
          vy: 0,
        };
      } else {
        preparedNodes[i] = {
          ...n,
          _idx: i,
          groupKey,
          visDegree,
          _baseRadius: baseRadius,
          _labelScore: labelScore,
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          _needsSpiral: true,
        };
      }
    }

    if (this.clusterMode) {
      this.computeCommunityAnchors(preparedNodes, spacing);
    } else {
      this.communityAnchors.clear();
    }

    // Place newly added nodes along a compact phyllotaxis spiral (per galaxy in Clusters mode)
    const unplaced = [];
    for (let i = 0; i < count; i++) {
      if (preparedNodes[i]._needsSpiral) {
        unplaced.push(preparedNodes[i]);
      }
    }
    if (unplaced.length > 0) {
      unplaced.sort(
        (a, b) =>
          (a.exists === b.exists ? 0 : a.exists ? -1 : 1) ||
          (this.clusterMode ? (a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0) : 0) ||
          b._labelScore - a._labelScore ||
          (a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : 0)
      );
      if (this.clusterMode && this.communityAnchors.size > 0) {
        const groupCursor = new Map();
        for (let idx = 0; idx < unplaced.length; idx++) {
          const node = unplaced[idx];
          delete node._needsSpiral;
          const gIdx = groupCursor.get(node.groupKey) || 0;
          groupCursor.set(node.groupKey, gIdx + 1);
          const anchor = this.communityAnchors.get(node.groupKey);
          const cx = anchor ? anchor.x : 0;
          const cy = anchor ? anchor.y : 0;
          const angle = gIdx * 2.399963229728653;
          const r = spacing * Math.sqrt(gIdx + 0.5);
          node.x = cx + Math.cos(angle) * r;
          node.y = cy + Math.sin(angle) * r;
        }
      } else {
        for (let idx = 0; idx < unplaced.length; idx++) {
          const node = unplaced[idx];
          delete node._needsSpiral;
          const angle = idx * 2.399963229728653;
          const r = spacing * Math.sqrt(idx + 0.5);
          node.x = Math.cos(angle) * r;
          node.y = Math.sin(angle) * r;
        }
      }
    }

    this.nodes = preparedNodes;
    this.nodesByPriority = preparedNodes.slice().sort((a, b) => b._labelScore - a._labelScore);
    this.rawToActiveIdx = rawToActive;
    this.outOffsets = outOffsets;
    this.outTargets = outTargets;
    this.outWeights = outWeights;
    this.inOffsets = inOffsets;
    this.inTargets = inTargets;
    this.inWeights = inWeights;

    this.nodeMap = new Map();
    for (let i = 0; i < count; i++) {
      this.nodeMap.set(preparedNodes[i].id, preparedNodes[i]);
    }

    const pairIndexByKey = new Map();
    this.ensureEdgeCapacity(Math.max(1, (triples.length / 3) | 0));
    this.edgeCount = 0;
    for (let k = 0; k < triples.length; k += 3) {
      const sIdx = rawToActive[triples[k]];
      const tIdx = rawToActive[triples[k + 1]];
      if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
      const w = Math.max(1, triples[k + 2] | 0);
      const storedW = w > 65535 ? 65535 : w;

      const oPos = outCursor[sIdx]++;
      outTargets[oPos] = tIdx;
      outWeights[oPos] = w;
      const iPos = inCursor[tIdx]++;
      inTargets[iPos] = sIdx;
      inWeights[iPos] = w;

      const lo = sIdx < tIdx ? sIdx : tIdx;
      const hi = sIdx < tIdx ? tIdx : sIdx;
      const pKey = lo * count + hi;
      let deIdx = pairIndexByKey.get(pKey);
      if (deIdx === undefined) {
        deIdx = this.edgeCount;
        if (deIdx >= this.edgeSrc.length) this.ensureEdgeCapacity(deIdx + 1);
        pairIndexByKey.set(pKey, deIdx);
        this.edgeSrc[deIdx] = sIdx;
        this.edgeDst[deIdx] = tIdx;
        this.edgeFwdW[deIdx] = storedW;
        this.edgeBwdW[deIdx] = 0;
        this.edgeFlags[deIdx] = 0;
        this.edgeCount = deIdx + 1;
      } else if (this.edgeSrc[deIdx] === sIdx) {
        const sum = this.edgeFwdW[deIdx] + storedW;
        this.edgeFwdW[deIdx] = sum > 65535 ? 65535 : sum;
      } else {
        const sum = this.edgeBwdW[deIdx] + storedW;
        this.edgeBwdW[deIdx] = sum > 65535 ? 65535 : sum;
        this.edgeFlags[deIdx] |= 8;
      }
    }

    const baseSpringRate = count > 500 ? 0.35 : 0.28;
    const skipSharedAnalysis = activeEdgeCount > 4000;
    const neighborScratch = skipSharedAnalysis ? null : new Set();

    const edgeN = this.edgeCount;
    for (let i = 0; i < edgeN; i++) {
      const sIdx = this.edgeSrc[i];
      const tIdx = this.edgeDst[i];
      const srcNode = preparedNodes[sIdx];
      const dstNode = preparedNodes[tIdx];
      const degS = Math.max(1, srcNode.visDegree || 1);
      const degT = Math.max(1, dstNode.visDegree || 1);
      const bidirectional = (this.edgeFlags[i] & 8) !== 0;

      let shared = 0;
      if (!skipSharedAnalysis && degS <= 80 && degT <= 80) {
        neighborScratch.clear();
        for (let k = outOffsets[sIdx]; k < outOffsets[sIdx + 1]; k++) {
          const nb = outTargets[k];
          if (nb !== tIdx) neighborScratch.add(nb);
        }
        for (let k = inOffsets[sIdx]; k < inOffsets[sIdx + 1]; k++) {
          const nb = inTargets[k];
          if (nb !== tIdx) neighborScratch.add(nb);
        }
        const seenDst = new Set();
        for (let k = outOffsets[tIdx]; k < outOffsets[tIdx + 1]; k++) {
          const nb = outTargets[k];
          if (nb !== sIdx && neighborScratch.has(nb) && !seenDst.has(nb)) {
            seenDst.add(nb);
            shared++;
          }
        }
        for (let k = inOffsets[tIdx]; k < inOffsets[tIdx + 1]; k++) {
          const nb = inTargets[k];
          if (nb !== sIdx && neighborScratch.has(nb) && !seenDst.has(nb)) {
            seenDst.add(nb);
            shared++;
          }
        }
      }

      const totalWeight = this.edgeFwdW[i] + this.edgeBwdW[i];
      const tieScore = totalWeight + (bidirectional ? 1.5 : 0) + Math.min(2, shared * 0.45);

      const bias = degS / (degS + degT);
      const degNorm = 1 / Math.min(degS, degT);
      const wMult =
        1 +
        Math.min(
          0.6,
          Math.log2(Math.max(1, totalWeight)) * 0.25 + (bidirectional ? 0.15 : 0)
        );
      const weightPull = Math.min(
        48,
        Math.log2(Math.max(1, totalWeight)) * 22 + (bidirectional ? 12 : 0)
      );
      const sameTopicCluster =
        this.clusterMode &&
        srcNode.groupKey === dstNode.groupKey &&
        srcNode.groupKey.startsWith("topic:");
      const crossCommunity = this.clusterMode && !sameTopicCluster;
      const baseTargetLen =
        count > 1000
          ? Math.max(36, 62 - Math.min(20, Math.log2(Math.max(1, totalWeight)) * 10))
          : Math.max(96, 155 + Math.min(60, (degS + degT) * 2.5) - weightPull);
      let flags = bidirectional ? 8 : 0;
      if (crossCommunity) flags |= 4;
      if (tieScore >= 4.0) flags |= 2;
      else if (tieScore >= 2.5) flags |= 1;
      this.edgeFlags[i] = flags;
      this.edgeBias[i] = bias;
      this.edgeTargetLen[i] = crossCommunity ? baseTargetLen * 1.65 : baseTargetLen;
      this.edgeSpringK[i] = Math.min(
        0.45,
        baseSpringRate * degNorm * wMult * (crossCommunity ? 0.28 : 1.0)
      );
    }

    this._glEdgesDirty = true;
    this._glNodesDirty = true;
    this._glPosDirty = true;
    this._spatialGridDirty = true;

    if (this.selectedNodeId && !this.findNodeById(this.selectedNodeId)) {
      this.selectedNodeId = null;
    }

    this.computeCurrentRelevance();

    const statsText = `${this.nodes.length} ${this.nodes.length === 1 ? "node" : "nodes"} · ${this.edgeCount} ${this.edgeCount === 1 ? "link" : "links"}`;
    if (this.statsEl) this.statsEl.textContent = statsText;
    if (this.sideStatsEl) this.sideStatsEl.textContent = statsText;
    this.renderLegend();
    this.renderInspector();
    this.renderSideFooter();

    const usedRustLayout =
      !localFocusNorm &&
      this._rawPositions.length >= rawCount * 2 &&
      (resetPositions || prevPositions.size === 0);
    if (usedRustLayout && count > 1500 && this.isOpen) {
      this.energy = 0;
      this.fitToView(false);
      this._hasFramedView = true;
      this.scheduleDraw();
      return;
    }

    // Background prewarm settles physics in small idle slices; interactive large graphs render Frame 1 immediately
    const needsWarmup = resetPositions || prevPositions.size === 0;
    if (needsWarmup && this.nodes.length > 0) {
      if (deferWarmup && !this.isOpen) {
        this._hasFramedView = false;
        this.energy = count > 6000 ? 0.35 : count > 1500 ? 0.55 : 0.45;
        this.startIdleWarmup(count > 6000 ? 14 : count > 3000 ? 22 : 36);
        return;
      }

      if (count <= 400) {
        const maxWarmupSteps = 40;
        const t0 = performance.now();
        this.energy = 1.0;
        for (let step = 0; step < maxWarmupSteps; step++) {
          const alphaStep = Math.max(0.25, 1 - (step / maxWarmupSteps) * 0.75);
          this.stepPhysics(alphaStep);
          if (step >= 4 && performance.now() - t0 > 12) {
            break;
          }
        }
        this.energy = 0.22;
      } else {
        this.energy = count > 6000 ? 0.35 : count > 1500 ? 0.55 : 0.45;
      }
      this.fitToView(false);
      this._hasFramedView = true;
      this.wakeSimulation(this.energy);
      return;
    }

    if (deferWarmup && !this.isOpen) {
      return;
    }

    const topologyChanged =
      this.nodes.length !== prevNodeCount || this.edgeCount !== prevEdgeCount;
    if (topologyChanged) {
      this.wakeSimulation(0.10);
    } else {
      this.scheduleDraw();
    }
  }

  resizeCanvas() {
    const target = this.canvasWrapEl || this.viewEl;
    const rect = target?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    this.width = rect.width;
    this.height = rect.height;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvasEl.width = Math.round(this.width * this.dpr);
    this.canvasEl.height = Math.round(this.height * this.dpr);
    this.glRenderer?.resize(this.width, this.height, this.dpr);
  }

  scheduleDraw() {
    if (!this.isOpen || this.rafId || this._drawRaf) return;
    this._drawRaf = requestAnimationFrame(() => {
      this._drawRaf = null;
      if (this.isOpen && !this.rafId) {
        this.draw();
      }
    });
  }

  wakeSimulation(energy = 0.6) {
    this.energy = Math.max(this.energy, energy);
    if (!this.rafId && this.isOpen) {
      this.tick();
    }
  }

  stopSimulation() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this._drawRaf) {
      cancelAnimationFrame(this._drawRaf);
      this._drawRaf = null;
    }
  }

  stepCameraAnim(now) {
    if (!this.cameraAnim) return false;
    const tRaw = (now - this.cameraAnim.startTime) / this.cameraAnim.duration;
    const t = Math.min(1, Math.max(0, tRaw));
    const ease = 1 - Math.pow(1 - t, 3);
    const { from, to } = this.cameraAnim;
    this.camera = {
      x: from.x + (to.x - from.x) * ease,
      y: from.y + (to.y - from.y) * ease,
      zoom: from.zoom + (to.zoom - from.zoom) * ease,
    };
    if (t >= 1) {
      this.cameraAnim = null;
    }
    return true;
  }

  animateCameraTo(target, duration = 220) {
    this.cameraAnim = {
      startTime: performance.now(),
      duration,
      from: { ...this.camera },
      to: { ...target },
    };
    if (!this.rafId && this.isOpen) {
      this.tick();
    }
  }

  tick() {
    if (!this.isOpen) {
      this.rafId = null;
      return;
    }
    if (this._drawRaf) {
      cancelAnimationFrame(this._drawRaf);
      this._drawRaf = null;
    }

    const now = performance.now();
    const animatingCam = this.stepCameraAnim(now);
    const pulsing = this.activePulseUntil > now;
    const runningPhysics = this.energy >= 0.015 || Boolean(this.draggedNode);
    if (runningPhysics) {
      this.stepPhysics();
    }
    this.draw();

    if (runningPhysics || animatingCam || pulsing) {
      this.rafId = requestAnimationFrame(() => this.tick());
    } else {
      this.rafId = null;
    }
  }

  stepPhysics(alphaOverride = null) {
    const nodes = this.nodes;
    const nLen = nodes.length;
    if (nLen === 0) {
      this.energy = 0;
      return;
    }

    const alpha =
      alphaOverride !== null ? alphaOverride : Math.min(1, Math.max(0.015, this.energy));

    if (nLen <= 150) {
      const repulsionStrength = 16000;
      const gravityX = 0.008;
      const gravityY = 0.012;
      const clusterPull = 0.0018;
      const damping = 0.65;
      const minDist = 82;

      for (let i = 0; i < nLen; i++) {
        const node = nodes[i];
        if (node === this.draggedNode) continue;
        if (this.clusterMode && this.communityAnchors.size > 0) {
          const anchor = this.communityAnchors.get(node.groupKey);
          if (anchor) {
            node.vx += (anchor.x - node.x) * gravityX * 1.45 * alpha;
            node.vy += (anchor.y - node.y) * gravityY * 1.45 * alpha;
          }
          node.vx -= node.x * gravityX * 0.16 * alpha;
          node.vy -= node.y * gravityY * 0.16 * alpha;
        } else {
          node.vx -= node.x * gravityX * alpha;
          node.vy -= node.y * gravityY * alpha;
        }
      }

      for (let i = 0; i < nLen; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < nLen; j++) {
          const b = nodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq < 1) {
            dx = 0.6;
            dy = 0.6;
            distSq = 0.72;
          }

          const dist = Math.sqrt(distSq);
          const nx = dx / dist;
          const ny = dy / dist;

          let force = (repulsionStrength / (distSq + 144)) * alpha;
          if (dist < minDist) {
            force += Math.min(6, (minDist - dist) * 0.08) * alpha;
          }
          if (a.groupKey === b.groupKey && a.groupKey !== "__ghost__" && dist > 140) {
            force -= Math.min(1.5, (dist - 140) * clusterPull) * alpha;
          }

          const fx = nx * force;
          const fy = ny * force;
          if (a !== this.draggedNode) {
            a.vx -= fx;
            a.vy -= fy;
          }
          if (b !== this.draggedNode) {
            b.vx += fx;
            b.vy += fy;
          }
        }
      }

      this.applySpringAndIntegrate(alpha, damping, nLen, alphaOverride);
      return;
    }

    const repulsionStrength = nLen > 2000 ? 1800 : nLen > 600 ? 3500 : 8000;
    const targetR = Math.max(380, Math.sqrt(nLen) * 20);
    const baseGravity = Math.min(
      0.014,
      Math.max(0.0022, (repulsionStrength * nLen) / (targetR * targetR * targetR))
    );
    const gravityX = baseGravity;
    const gravityY = baseGravity * 1.08;
    const clusterPull = nLen > 1500 ? 0.0004 : 0.0012;
    const damping = 0.60;
    const minDist = 48;
    const applyOverlap = nLen <= 1000;
    const thetaSq = nLen > 1000 ? 0.81 : 0.5625;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const folderCentroids = new Map();

    for (let i = 0; i < nLen; i++) {
      const node = nodes[i];
      if (node !== this.draggedNode) {
        if (this.clusterMode && this.communityAnchors.size > 0) {
          const anchor = this.communityAnchors.get(node.groupKey);
          if (anchor) {
            node.vx += (anchor.x - node.x) * gravityX * 1.5 * alpha;
            node.vy += (anchor.y - node.y) * gravityY * 1.5 * alpha;
          }
          node.vx -= node.x * gravityX * 0.12 * alpha;
          node.vy -= node.y * gravityY * 0.12 * alpha;
        } else {
          node.vx -= node.x * gravityX * alpha;
          node.vy -= node.y * gravityY * alpha;
        }
      }
      if (node.x < minX) minX = node.x;
      if (node.x > maxX) maxX = node.x;
      if (node.y < minY) minY = node.y;
      if (node.y > maxY) maxY = node.y;
      if (node.groupKey && node.groupKey !== "__ghost__") {
        let c = folderCentroids.get(node.groupKey);
        if (!c) {
          c = { sx: 0, sy: 0, n: 0 };
          folderCentroids.set(node.groupKey, c);
        }
        c.sx += node.x;
        c.sy += node.y;
        c.n += 1;
      }
    }

    if (nLen > 8000) {
      // Initial phyllotaxis spiral already spaced nodes; run O(N + E) cluster attraction + springs
      const gravityX = 0.004;
      const gravityY = 0.0042;
      for (let i = 0; i < nLen; i++) {
        const node = nodes[i];
        if (node === this.draggedNode) continue;
        if (this.clusterMode && this.communityAnchors.size > 0) {
          const anchor = this.communityAnchors.get(node.groupKey);
          if (anchor) {
            node.vx += (anchor.x - node.x) * gravityX * 1.6 * alpha;
            node.vy += (anchor.y - node.y) * gravityY * 1.6 * alpha;
          }
        } else {
          node.vx -= node.x * gravityX * alpha;
          node.vy -= node.y * gravityY * alpha;
        }
      }
      this.applySpringAndIntegrate(alpha, 0.58, nLen, alphaOverride);
      return;
    }

    const span = Math.max(64, maxX - minX, maxY - minY) + 16;
    const maxDistSq = Math.max(1400000, span * span * 0.6);
    const qt = new QuadTreeNode(minX - 8, minY - 8, span);
    for (let i = 0; i < nLen; i++) {
      qt.insert(nodes[i]);
    }

    for (let i = 0; i < nLen; i++) {
      const a = nodes[i];
      if (a === this.draggedNode) continue;
      qt.applyRepulsion(a, repulsionStrength, minDist, alpha, thetaSq, maxDistSq, applyOverlap);
      const c = a.groupKey !== "__ghost__" ? folderCentroids.get(a.groupKey) : null;
      if (c && c.n > 1) {
        const dx = c.sx / c.n - a.x;
        const dy = c.sy / c.n - a.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 140) {
          const pull = Math.min(1.2, (dist - 140) * clusterPull * 4.0) * alpha;
          a.vx += (dx / dist) * pull;
          a.vy += (dy / dist) * pull;
        }
      }
    }

    this.applySpringAndIntegrate(alpha, damping, nLen, alphaOverride);
  }

  clearDisplayEdges() {
    this.edgeCount = 0;
    this.edgeSrc = new Int32Array(0);
    this.edgeDst = new Int32Array(0);
    this.edgeFwdW = new Uint16Array(0);
    this.edgeBwdW = new Uint16Array(0);
    this.edgeSpringK = new Float32Array(0);
    this.edgeTargetLen = new Float32Array(0);
    this.edgeBias = new Float32Array(0);
    this.edgeFlags = new Uint8Array(0);
  }

  ensureEdgeCapacity(needed) {
    const cap = this.edgeSrc.length;
    if (needed <= cap) return;
    let next = cap > 0 ? cap : 1024;
    while (next < needed) next *= 2;
    const grow = (prev, Ctor) => {
      const arr = new Ctor(next);
      if (prev.length) arr.set(prev);
      return arr;
    };
    this.edgeSrc = grow(this.edgeSrc, Int32Array);
    this.edgeDst = grow(this.edgeDst, Int32Array);
    this.edgeFwdW = grow(this.edgeFwdW, Uint16Array);
    this.edgeBwdW = grow(this.edgeBwdW, Uint16Array);
    this.edgeSpringK = grow(this.edgeSpringK, Float32Array);
    this.edgeTargetLen = grow(this.edgeTargetLen, Float32Array);
    this.edgeBias = grow(this.edgeBias, Float32Array);
    this.edgeFlags = grow(this.edgeFlags, Uint8Array);
  }

  applySpringAndIntegrate(alpha, damping, nLen, alphaOverride) {
    const nodes = this.nodes;
    const n = this.edgeCount;
    const edgeSrc = this.edgeSrc;
    const edgeDst = this.edgeDst;
    const edgeSpringK = this.edgeSpringK;
    const edgeTargetLen = this.edgeTargetLen;
    const edgeBias = this.edgeBias;
    const dragged = this.draggedNode;
    for (let i = 0; i < n; i++) {
      const src = nodes[edgeSrc[i]];
      const dst = nodes[edgeDst[i]];
      if (!src || !dst) continue;

      const dx = dst.x - src.x;
      const dy = dst.y - src.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const k = ((dist - edgeTargetLen[i]) / dist) * edgeSpringK[i] * alpha;
      const fx = dx * k;
      const fy = dy * k;
      const bias = edgeBias[i];

      if (src !== dragged) {
        src.vx += fx * (1 - bias);
        src.vy += fy * (1 - bias);
      }
      if (dst !== dragged) {
        dst.vx -= fx * bias;
        dst.vy -= fy * bias;
      }
    }

    const maxSpeed = Math.max(1.2, 28 * alpha);
    for (let i = 0; i < nLen; i++) {
      const node = nodes[i];
      if (node === this.draggedNode) {
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      node.vx *= damping;
      node.vy *= damping;

      const speedSq = node.vx * node.vx + node.vy * node.vy;
      if (speedSq > maxSpeed * maxSpeed) {
        const scale = maxSpeed / Math.sqrt(speedSq);
        node.vx *= scale;
        node.vy *= scale;
      }
      node.x += node.vx;
      node.y += node.vy;
    }
    this._glPosDirty = true;
    this._spatialGridDirty = true;

    // Strict monotonic cooling prevents jitter from re-energizing the simulation forever
    if (alphaOverride === null) {
      if (this.draggedNode) {
        this.energy = Math.max(this.energy * 0.96, nLen > 1500 ? 0.10 : 0.22);
      } else {
        const decay = nLen > 6000 ? 0.87 : nLen > 1500 ? 0.935 : nLen > 300 ? 0.945 : 0.955;
        this.energy *= decay;
        if (this.energy < 0.015) {
          this.energy = 0;
        }
      }
    }
  }

  getThemeColors() {
    const themeAttr = document.documentElement.getAttribute("data-theme") || "dark";
    if (this._cachedThemeKey === themeAttr && this._cachedThemeColors) {
      return this._cachedThemeColors;
    }
    const cs = getComputedStyle(document.documentElement);
    const isLight = themeAttr === "light";
    const colors = {
      isLight,
      accent: cs.getPropertyValue("--accent").trim() || "#5b8def",
      incomingEdge: isLight ? "#059669" : "#34d399",
      strongEdge: isLight ? "#059669" : "#34d399",
      mediumEdge: cs.getPropertyValue("--accent").trim() || "#5b8def",
      weakEdge: isLight ? "#64748b" : "#94a3b8",
      skillColor: isLight ? "#7c3aed" : "#a78bfa",
      ghostColor: isLight ? "#e11d48" : "#f87171",
      rootColor: isLight ? "#475569" : "#94a3b8",
      neutralNode: isLight ? "#94a3b8" : "#64748b",
      mutedIncoming: isLight ? "#475569" : "#94a3b8",
      textPrimary: cs.getPropertyValue("--text-primary").trim() || "#e7e8ec",
      textSecondary: cs.getPropertyValue("--text-secondary").trim() || "#a0a6b5",
      textMuted: cs.getPropertyValue("--text-muted").trim() || "#6c7282",
      bgCanvas: cs.getPropertyValue("--bg-canvas").trim() || "#191919",
      edgeBase: isLight ? "rgba(15, 23, 42, 0.22)" : "rgba(255, 255, 255, 0.20)",
      pillBg: isLight ? "rgba(255, 255, 255, 0.88)" : "rgba(24, 25, 28, 0.80)",
      pillBorder: isLight ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.12)",
      folderPalette: isLight ? FOLDER_PALETTE_LIGHT : FOLDER_PALETTE_DARK,
    };
    this._cachedThemeKey = themeAttr;
    this._cachedThemeColors = colors;
    return colors;
  }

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
  }

  nodeColor(node, colors) {
    return this.groupColor(node.groupKey || this.nodeGroupKey(node), colors);
  }

  nodeRadius(node, currentFile = null) {
    let base = node._baseRadius;
    if (base === undefined) {
      const nodeCount = Math.max(1, this.rawNodes.length);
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
  }

  screenToWorld(clientX, clientY) {
    const rect = this.canvasEl.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - this.width / 2) / this.camera.zoom - this.camera.x,
      y: (sy - this.height / 2) / this.camera.zoom - this.camera.y,
    };
  }

  worldToScreen(wx, wy) {
    return {
      x: (wx + this.camera.x) * this.camera.zoom + this.width / 2,
      y: (wy + this.camera.y) * this.camera.zoom + this.height / 2,
    };
  }

  buildSpatialGrid() {
    const grid = new Map();
    const cellSize = Math.max(48, (this.nodes.length > 1000 ? 22 : 58) * 2.5);
    this._spatialCellSize = cellSize;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const cx = Math.floor(n.x / cellSize) + 32768;
      const cy = Math.floor(n.y / cellSize) + 32768;
      const key = cx * 65536 + cy;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }
    this._spatialGrid = grid;
    this._spatialGridDirty = false;
  }

  findNodeAt(worldX, worldY) {
    const currentFile = this.getCurrentFile();
    const pad = 7 / this.camera.zoom;

    if (this.nodes.length <= 120) {
      for (let i = this.nodes.length - 1; i >= 0; i--) {
        const node = this.nodes[i];
        const r = this.nodeRadius(node, currentFile) + pad;
        const dx = worldX - node.x;
        if (dx > r || dx < -r) continue;
        const dy = worldY - node.y;
        if (dy > r || dy < -r) continue;
        if (dx * dx + dy * dy <= r * r) {
          return node;
        }
      }
      return null;
    }

    if (this._spatialGridDirty || !this._spatialGrid) {
      this.buildSpatialGrid();
    }
    const cellSize = this._spatialCellSize;
    const radCells = Math.min(5, Math.max(1, Math.ceil((22 + pad) / cellSize)));
    const cx = Math.floor(worldX / cellSize) + 32768;
    const cy = Math.floor(worldY / cellSize) + 32768;

    let bestNode = null;
    let bestScore = -1;
    for (let ox = -radCells; ox <= radCells; ox++) {
      for (let oy = -radCells; oy <= radCells; oy++) {
        const bucket = this._spatialGrid.get((cx + ox) * 65536 + (cy + oy));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const node = this.nodes[bucket[b]];
          const r = this.nodeRadius(node, currentFile) + pad;
          const dx = worldX - node.x;
          if (dx > r || dx < -r) continue;
          const dy = worldY - node.y;
          if (dy > r || dy < -r) continue;
          if (dx * dx + dy * dy <= r * r) {
            const score = node._idx;
            if (score > bestScore) {
              bestScore = score;
              bestNode = node;
            }
          }
        }
      }
    }
    return bestNode;
  }

  selectNode(nodeId, { panIntoView = false } = {}) {
    this.selectedNodeId = nodeId || null;
    if (panIntoView && this.selectedNodeId) {
      const node = this.findNodeById(this.selectedNodeId);
      if (node) {
        this.animateCameraTo(
          {
            x: -node.x,
            y: -node.y,
            zoom: Math.max(this.camera.zoom, 0.9),
          },
          220
        );
      }
    }
    this.renderInspector();
    this.renderSideFooter();
    this.draw();
  }

  renderLegend() {
    if (!this.legendEl) return;
    const colors = this.getThemeColors();
    const currentFile = this.getCurrentFile();
    const counts = new Map();
    for (const n of this.rawNodes) {
      if (!this.showGhosts && (!n.exists || n.kind === "ghost") && !this.isCurrentNode(n, currentFile)) {
        continue;
      }
      if (!this.showSkills && n.kind === "skill") continue;
      if (!this.showOrphans && n.degree === 0 && !this.isCurrentNode(n, currentFile)) continue;
      const key = this.nodeGroupKey(n);
      counts.set(key, (counts.get(key) || 0) + 1);
    }

    const keys = Array.from(counts.keys()).sort((a, b) => {
      const rank = (k) =>
        k === "__root__"
          ? 0
          : k.startsWith("topic:") || k.startsWith("folder:")
            ? 1
            : k === "__unclustered__"
              ? 2
              : k === "__skill__"
                ? 3
                : 4;
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      if (a.startsWith("topic:") && b.startsWith("topic:")) {
        return Number(a.slice(6)) - Number(b.slice(6));
      }
      return a.localeCompare(b);
    });

    if (keys.length <= 1) {
      this.legendEl.innerHTML = "";
      return;
    }

    this.legendEl.innerHTML = keys
      .map((k) => {
        const dotColor = this.groupColor(k, colors);
        const label = this.nodeGroupLabel(k);
        const count = counts.get(k) || 0;
        const isActive = this.activeFolderGroup === k;
        return `
          <button
            type="button"
            class="graph-legend-item${isActive ? " active" : ""}"
            data-group-key="${escapeHtml(k)}"
            title="${isActive ? "Click to show all groups" : `Filter graph to ${escapeHtml(label)}`}"
          >
            <span class="graph-legend-dot" style="background:${dotColor}"></span>
            <span>${escapeHtml(label)}</span>
            <span class="graph-legend-count">${count}</span>
          </button>
        `;
      })
      .join("");

    this.legendEl.querySelectorAll("[data-group-key]").forEach((btn) => {
      const k = btn.dataset.groupKey;
      btn.addEventListener("mouseenter", () => {
        this.hoveredFolderGroup = k;
        this.scheduleDraw();
      });
      btn.addEventListener("mouseleave", () => {
        this.hoveredFolderGroup = null;
        this.scheduleDraw();
      });
      btn.addEventListener("click", () => {
        this.activeFolderGroup = this.activeFolderGroup === k ? null : k;
        this.hoveredFolderGroup = null;
        this.rebuildActiveGraph(false);
      });
    });
  }

  renderSideFooter() {
    if (!this.sideFooterEl) return;
    if (this.displayMode !== "side") {
      this.sideFooterEl.innerHTML = "";
      return;
    }

    const currentFile = this.getCurrentFile();
    const hovered = this.hoveredNodeId ? this.findNodeById(this.hoveredNodeId) : null;
    const currentNode = currentFile ? this.findNodeById(currentFile) : null;
    const node = hovered || currentNode;

    if (!node) {
      this.sideFooterEl.innerHTML =
        '<span class="graph-side-footer-hint">Click a node to open &middot; Drag to arrange</span>';
      return;
    }

    const colors = this.getThemeColors();
    const isCurrent = this.isCurrentNode(node, currentFile);
    const dotColor = isCurrent ? colors.accent : this.nodeColor(node, colors);
    const nIdx = typeof node._idx === "number" ? node._idx : -1;
    const inCount =
      node.in_degree ?? (nIdx >= 0 ? this.inOffsets[nIdx + 1] - this.inOffsets[nIdx] : 0);
    const outCount =
      node.out_degree ?? (nIdx >= 0 ? this.outOffsets[nIdx + 1] - this.outOffsets[nIdx] : 0);
    const prBadgeText = node.exists ? formatPageRankBadge(node.pagerank, this.rawNodes.length) : "";
    const prBadge = prBadgeText ? ` &middot; ${escapeHtml(prBadgeText)}` : "";
    const metaText = node.exists
      ? `&larr;${inCount} &rarr;${outCount} &middot; ${formatTokens(node.est_tokens)}${prBadge}`
      : `&larr;${inCount} unresolved`;

    this.sideFooterEl.innerHTML = `
      <button type="button" class="graph-side-footer-node" data-side-locate="1" title="Center camera on ${escapeHtml(
        node.label
      )}">
        <span class="graph-side-footer-dot${isCurrent ? " is-current" : ""}" style="background:${dotColor}"></span>
        <span class="graph-side-footer-title">${escapeHtml(node.label)}</span>
      </button>
      <div class="graph-side-footer-right">
        <span class="graph-side-footer-meta">${metaText}</span>
        ${
          node.exists
            ? '<button type="button" class="graph-side-footer-ai" data-side-ai="1" title="Ask AI about this node (replaces Side Graph with AI Chat)">&#10022; AI</button>'
            : ""
        }
      </div>
    `;

    this.sideFooterEl.querySelector("[data-side-locate]")?.addEventListener("click", () => {
      this.activePulseUntil = performance.now() + 900;
      this.animateCameraTo(
        {
          x: -node.x,
          y: -node.y,
          zoom: Math.max(this.camera.zoom, 0.85),
        },
        240
      );
    });
    this.sideFooterEl.querySelector("[data-side-ai]")?.addEventListener("click", () => {
      this.onAskAiNode(node);
    });
  }

  renderInspector() {
    if (!this.inspectorEl) return;
    if (this.displayMode !== "fullscreen") {
      this.inspectorEl.hidden = true;
      this.inspectorEl.innerHTML = "";
      return;
    }

    const node = this.selectedNodeId ? this.findNodeById(this.selectedNodeId) : null;
    if (!node) {
      this.inspectorEl.hidden = true;
      this.inspectorEl.innerHTML = "";
      return;
    }

    const nIdx = typeof node._idx === "number" ? node._idx : -1;
    const outNodes = [];
    if (nIdx >= 0) {
      const seenOut = new Set();
      for (let k = this.outOffsets[nIdx]; k < this.outOffsets[nIdx + 1]; k++) {
        const tIdx = this.outTargets[k];
        if (!seenOut.has(tIdx) && this.nodes[tIdx]) {
          seenOut.add(tIdx);
          outNodes.push(this.nodes[tIdx]);
        }
      }
      outNodes.sort((a, b) => {
        const wa = this.getDirectedWeight(nIdx, a._idx) || 1;
        const wb = this.getDirectedWeight(nIdx, b._idx) || 1;
        return wb - wa || (b.pagerank || 0) - (a.pagerank || 0) || (b.degree || 0) - (a.degree || 0);
      });
    }

    const inNodes = [];
    if (nIdx >= 0) {
      const seenIn = new Set();
      for (let k = this.inOffsets[nIdx]; k < this.inOffsets[nIdx + 1]; k++) {
        const sIdx = this.inTargets[k];
        if (!seenIn.has(sIdx) && this.nodes[sIdx]) {
          seenIn.add(sIdx);
          inNodes.push(this.nodes[sIdx]);
        }
      }
      inNodes.sort((a, b) => {
        const wa = this.getDirectedWeight(a._idx, nIdx) || 1;
        const wb = this.getDirectedWeight(b._idx, nIdx) || 1;
        return wb - wa || (b.pagerank || 0) - (a.pagerank || 0) || (b.degree || 0) - (a.degree || 0);
      });
    }

    const neighborMap = new Map();
    for (const item of [...outNodes, ...inNodes]) {
      if (item.exists && item.id !== node.id) neighborMap.set(item.id, item);
    }
    const nodeCount = Math.max(1, this.rawNodes.length);
    const existingNeighbors = Array.from(neighborMap.values()).sort((a, b) => {
      const scoreNeighbor = (item) => {
        const fwd = nIdx >= 0 ? this.getDirectedWeight(nIdx, item._idx) : 0;
        const rev = nIdx >= 0 ? this.getDirectedWeight(item._idx, nIdx) : 0;
        const edgeWeight = fwd + rev;
        const prRatio =
          typeof item.pagerank === "number" && item.pagerank > 0 ? item.pagerank * nodeCount : 0;
        return edgeWeight + prRatio;
      };
      return scoreNeighbor(b) - scoreNeighbor(a) || (b.degree || 0) - (a.degree || 0);
    });
    const clusterTokens =
      (node.est_tokens || 0) +
      existingNeighbors.reduce((acc, n) => acc + (n.est_tokens || 0), 0);

    let badgeLabel = "Markdown Note";
    let badgeClass = "";
    if (!node.exists || node.kind === "ghost") {
      badgeLabel = "Unresolved Link";
      badgeClass = " is-ghost";
    } else if (node.kind === "skill") {
      badgeLabel = "Skill Bank";
      badgeClass = " is-skill";
    }

    const subPath = node.rel_path || "Click Create Note to initialize this page";
    const isLocalCentered = this.localMode && normalizeNodeId(this.localCenterId) === normalizeNodeId(node.id);

    const renderChips = (list, direction) =>
      list
        .map((item) => {
          const w =
            nIdx < 0
              ? 1
              : direction === "out"
                ? this.getDirectedWeight(nIdx, item._idx) || 1
                : this.getDirectedWeight(item._idx, nIdx) || 1;
          const weightSuffix = w >= 2 ? ` ×${w}` : "";
          const cls =
            item.kind === "skill"
              ? " is-skill"
              : !item.exists || item.kind === "ghost"
                ? " is-ghost"
                : "";
          return `<button type="button" class="graph-inspector-chip${cls}" data-hop-id="${escapeHtml(
            item.id
          )}" title="${escapeHtml(item.rel_path || item.label)}${
            w >= 2 ? ` (${w} citations)` : ""
          }">${escapeHtml(item.label + weightSuffix)}</button>`;
        })
        .join("");

    const prBadgeText = node.exists ? formatPageRankBadge(node.pagerank, this.rawNodes.length) : "";
    const prHtml = prBadgeText ? `<span>&middot;</span><span>${escapeHtml(prBadgeText)}</span>` : "";
    const topicHtml =
      node.exists && node.community_label
        ? `<span>&middot;</span><span title="Citation-weighted Leiden topic">${escapeHtml(node.community_label)}</span>`
        : "";
    const metricsHtml = node.exists
      ? `
        <span>&larr; ${node.in_degree ?? inNodes.length} in</span>
        <span>&middot;</span>
        <span>&rarr; ${node.out_degree ?? outNodes.length} out</span>
        <span>&middot;</span>
        <span>${formatTokens(node.est_tokens)} tok</span>
        ${prHtml}
        ${topicHtml}
        ${
          existingNeighbors.length > 0
            ? `<span>&middot; 1-hop ${formatTokens(clusterTokens)}</span>`
            : ""
        }
      `
      : `<span>&larr; ${inNodes.length} incoming link${inNodes.length === 1 ? "" : "s"}</span>`;

    const aiActionsHtml = node.exists
      ? `
        <button type="button" class="graph-inspector-btn is-ai" data-act="ai-node" title="Attach this node to AI composer">&#10022; Ask AI (Node)</button>
        ${
          existingNeighbors.length > 0
            ? `<button type="button" class="graph-inspector-btn is-ai" data-act="ai-cluster" title="Attach this node + ${existingNeighbors.length} linked neighbors to AI">&#10022; Ask AI (${existingNeighbors.length + 1})</button>`
            : ""
        }
      `
      : "";

    this.inspectorEl.hidden = false;
    this.inspectorEl.innerHTML = `
      <div class="graph-inspector-header">
        <span class="graph-inspector-badge${badgeClass}">${escapeHtml(badgeLabel)}</span>
        <button type="button" class="graph-inspector-close" data-act="close" title="Close Inspector (Esc)" aria-label="Close">&times;</button>
      </div>
      <div>
        <h3 class="graph-inspector-title">${escapeHtml(node.label)}</h3>
        <div class="graph-inspector-path">${escapeHtml(subPath)}</div>
      </div>
      <div class="graph-inspector-metrics">${metricsHtml}</div>
      <div class="graph-inspector-actions">
        <button type="button" class="graph-inspector-btn is-primary" data-act="open">${
          node.exists ? "Open Note" : "Create Note"
        }</button>
        <button type="button" class="graph-inspector-btn" data-act="focus">${
          isLocalCentered ? "Show Full Graph" : "Focus 1-Hop"
        }</button>
        ${aiActionsHtml}
      </div>
      ${
        outNodes.length > 0
          ? `
            <div class="graph-inspector-section">
              <span class="graph-inspector-label">Outgoing &rarr; (${outNodes.length})</span>
              <div class="graph-inspector-links">${renderChips(outNodes, "out")}</div>
            </div>
          `
          : ""
      }
      ${
        inNodes.length > 0
          ? `
            <div class="graph-inspector-section">
              <span class="graph-inspector-label">Incoming &larr; (${inNodes.length})</span>
              <div class="graph-inspector-links">${renderChips(inNodes, "in")}</div>
            </div>
          `
          : ""
      }
    `;

    this.inspectorEl.querySelector('[data-act="close"]')?.addEventListener("click", () => {
      this.selectNode(null);
    });
    this.inspectorEl.querySelector('[data-act="open"]')?.addEventListener("click", () => {
      this.onOpenNode(node);
    });
    this.inspectorEl.querySelector('[data-act="focus"]')?.addEventListener("click", () => {
      this.toggleLocalMode(node.id);
    });
    this.inspectorEl.querySelector('[data-act="ai-node"]')?.addEventListener("click", () => {
      this.onAskAiNode(node);
    });
    this.inspectorEl.querySelector('[data-act="ai-cluster"]')?.addEventListener("click", () => {
      this.onAskAiCluster(node, existingNeighbors);
    });
    this.inspectorEl.querySelectorAll("[data-hop-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const hopId = btn.dataset.hopId;
        if (hopId) this.selectNode(hopId, { panIntoView: true });
      });
    });
  }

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
  }

  draw() {
    if (!this.width || !this.height) return;
    const ctx = this.ctx;
    const colors = this.getThemeColors();
    const currentFile = this.getCurrentFile();
    const currentNode = currentFile ? this.findNodeById(currentFile) : null;
    const activeCurrentId = currentNode ? currentNode.id : null;
    const focusId = this.hoveredNodeId || (this.displayMode === "fullscreen" ? this.selectedNodeId : null);
    const focusNode = focusId ? this.findNodeById(focusId) : null;
    const focusNeighbors = focusNode ? this.getUndirectedNeighborIds(focusNode) : null;
    const folderHover = !focusId ? this.hoveredFolderGroup : null;
    const hasActiveRest = Boolean(activeCurrentId && !focusId && !folderHover && !this.clusterMode);
    const now = performance.now();
    const pulseBoost =
      this.activePulseUntil > now
        ? Math.sin(((this.activePulseUntil - now) / 900) * Math.PI * 3) * 0.5 + 0.5
        : 0;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    // Subtle radial depth glow in center
    const glow = ctx.createRadialGradient(
      this.width / 2,
      this.height / 2,
      10,
      this.width / 2,
      this.height / 2,
      Math.max(this.width, this.height) * 0.58
    );
    glow.addColorStop(0, colors.isLight ? "rgba(46, 107, 230, 0.035)" : "rgba(91, 141, 239, 0.05)");
    glow.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, this.width, this.height);

    // Dot grid
    const gridSpacing = 38 * this.camera.zoom;
    if (gridSpacing >= 12) {
      const ox =
        ((this.width / 2 + this.camera.x * this.camera.zoom) % gridSpacing + gridSpacing) %
        gridSpacing;
      const oy =
        ((this.height / 2 + this.camera.y * this.camera.zoom) % gridSpacing + gridSpacing) %
        gridSpacing;
      ctx.fillStyle = colors.isLight ? "rgba(0, 0, 0, 0.05)" : "rgba(255, 255, 255, 0.045)";
      for (let x = ox; x < this.width; x += gridSpacing) {
        for (let y = oy; y < this.height; y += gridSpacing) {
          ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
        }
      }
    }

    if (this.nodes.length === 0) {
      this.glRenderer?.clear();
      ctx.fillStyle = colors.textMuted;
      ctx.font = "13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(
        this._loadInFlight
          ? "Building knowledge graph..."
          : this.rawNodes.length === 0
            ? "Open a folder with Markdown notes to view the graph."
            : "No nodes match the current graph filter.",
        this.width / 2,
        this.height / 2
      );
      ctx.restore();
      return;
    }

    const useWebGL = Boolean(this.nodes.length > 1500 && this.ensureGlRenderer()?.supported);
    if (!useWebGL) {
      this.glRenderer?.clear();
    } else {
      const visualKey = `${colors.isLight ? 1 : 0}|${this.clusterMode ? 1 : 0}|${focusId || ""}|${folderHover || ""}|${activeCurrentId || ""}`;
      if (visualKey !== this._lastGlVisualKey) {
        this._glEdgesDirty = true;
        this._glNodesDirty = true;
        this._lastGlVisualKey = visualKey;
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
        const needed = edgeN * 10; // 2 endpoints * 5 floats (nodeIdx, r, g, b, a)
        if (this._glEdgeBuf.length < needed) {
          this._glEdgeBuf = new Float32Array(needed);
        }
        const buf = this._glEdgeBuf;
        const dimAlpha = focusId ? 0.06 : folderHover ? 0.10 : 0.05;
        const baseRgb = getRgb(colors.edgeBase);
        const strongRgb = getRgb(colors.strongEdge);
        const mediumRgb = getRgb(colors.mediumEdge);
        const nodes = this.nodes;
        const edgeSrc = this.edgeSrc;
        const edgeDst = this.edgeDst;
        const edgeFlags = this.edgeFlags;

        // Pack edges in 3 priority tiers so zoom-adaptive LOD renders backbone edges first.
        const hi = [];
        const med = [];
        const lo = [];

        for (let i = 0; i < edgeN; i++) {
          const sIdx = edgeSrc[i];
          const tIdx = edgeDst[i];
          const src = nodes[sIdx];
          const dst = nodes[tIdx];
          if (!src || !dst) continue;
          const flags = edgeFlags[i];
          const srcId = src.id;
          const dstId = dst.id;
          const touchesFocus = Boolean(focusId && (srcId === focusId || dstId === focusId));
          const touchesCurrent = Boolean(
            activeCurrentId && (srcId === activeCurrentId || dstId === activeCurrentId)
          );
          const isFolderEdge =
            folderHover && (src.groupKey === folderHover || dst.groupKey === folderHover);
          if (touchesFocus || touchesCurrent || isFolderEdge) {
            continue; // Drawn crisply with arrowheads & highlights on 2D overlay
          }

          let rgb = baseRgb;
          let a = 0.24;
          let tier = 2;
          const strength = flags & 3;
          const crossCommunity = (flags & 4) !== 0;
          if (focusId || folderHover || hasActiveRest) {
            a = dimAlpha;
          } else if (this.clusterMode) {
            if (!crossCommunity && src.groupKey?.startsWith("topic:")) {
              rgb = getRgb(this.groupColor(src.groupKey, colors));
              a = 0.30;
              tier = strength >= 1 ? 0 : 1;
            } else {
              a = 0.09;
              tier = 2;
            }
          } else if (strength === 2) {
            rgb = strongRgb;
            a = 0.52;
            tier = 0;
          } else if (strength === 1) {
            rgb = mediumRgb;
            a = 0.40;
            tier = 1;
          }

          const targetArr = tier === 0 ? hi : tier === 1 ? med : lo;
          targetArr.push(sIdx, rgb[0], rgb[1], rgb[2], a, tIdx, rgb[0], rgb[1], rgb[2], a);
        }

        let ptr = 0;
        const tiers = [hi, med, lo];
        for (let t = 0; t < tiers.length; t++) {
          const arr = tiers[t];
          for (let k = 0; k < arr.length; k++) {
            buf[ptr++] = arr[k];
          }
        }
        this.glRenderer.uploadEdges(buf, ptr);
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

          if (hasActiveRest) {
            const rel = this.relevanceMap?.get(node.id);
            const hop = rel?.hop ?? 3;
            const score = rel?.score ?? 0.12;
            if (hop === 1) {
              const colorMix =
                rel.strength === "strong" ? 0.50 : rel.strength === "medium" ? 0.36 : 0.22;
              rgb = getRgb(blendColors(colors.neutralNode, this.nodeColor(node, colors), colorMix));
              a = Math.min(0.84, 0.44 + (score - 0.48) * 0.9);
            } else if (hop === 2) {
              rgb = neutralRgb;
              a = this.displayMode === "side" ? 0.24 : 0.32;
            } else {
              rgb = neutralRgb;
              a = this.displayMode === "side" ? 0.13 : 0.18;
            }
          } else {
            rgb = getRgb(this.nodeColor(node, colors));
            a = isDimmed ? 0.16 : isGhost ? 0.45 : 1.0;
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

      this.glRenderer.render(
        this.camera.x,
        this.camera.y,
        this.camera.zoom,
        this.width,
        this.height,
        maxEdgeVerts,
        edgeAlphaScale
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
    const ultraFastBgEdges = largeGraph && zoom < 0.75;
    const minWorldLenSq = ultraFastBgEdges ? 1.44 / (zoom * zoom) : 0;
    const bgDimBatch = largeGraph ? [] : null;
    const bgWeakBatch = largeGraph ? [] : null;
    const bgMediumBatch = largeGraph ? [] : null;
    const bgStrongBatch = largeGraph ? [] : null;
    const clusterEdgeBatches = largeGraph && this.clusterMode ? new Map() : null;
    const clusterBridgeBatch = largeGraph && this.clusterMode ? [] : null;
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
    for (let i = 0; i < edgeN; i++) {
      const src = nodes[edgeSrc[i]];
      const dst = nodes[edgeDst[i]];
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

      if (useWebGL && !touchesFocus && !touchesCurrent && !isFolderEdge) {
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
          alpha = 0.94;
          lineWidth = baseLineWidth * 1.42 * weightWidthMult;
        } else {
          strokeColor = colors.edgeBase;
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
          strokeColor = colors.edgeBase;
          alpha = strength === 2 ? 0.24 : 0.12;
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
        (alpha >= 0.20 || touchesFocus) &&
        (!largeGraph || touchesFocus || touchesCurrent || zoom >= 0.35);
      const arrowInset = drawArrow ? arrowSize * 0.65 : 0;
      const lineStartX = bidirectional ? startTipX + ux * arrowInset : startTipX;
      const lineStartY = bidirectional ? startTipY + uy * arrowInset : startTipY;
      const lineEndX = endTipX - ux * arrowInset;
      const lineEndY = endTipY - uy * arrowInset;

      if (largeGraph && !touchesFocus && !touchesCurrent && !isFolderEdge && !drawArrow) {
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

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(lineStartX, lineStartY);
      ctx.lineTo(lineEndX, lineEndY);
      ctx.stroke();

      if (drawArrow) {
        ctx.fillStyle = strokeColor;
        this.drawArrowhead(ctx, endTipX, endTipY, angle, arrowSize);
        if (bidirectional) {
          this.drawArrowhead(ctx, startTipX, startTipY, angle + Math.PI, arrowSize);
        }
      }
      ctx.restore();

      if (focusId && touchesFocus && totalWeight >= 2) {
        weightBadges.push({
          x: (src.x + dst.x) * 0.5,
          y: (src.y + dst.y) * 0.5,
          text: `×${totalWeight}`,
          color: strengthColor,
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
      flushEdgeBatch(clusterBridgeBatch, colors.edgeBase, 0.11, baseLineWidth * 0.85);
      for (const [groupKey, batch] of clusterEdgeBatches.entries()) {
        flushEdgeBatch(batch, this.groupColor(groupKey, colors), 0.34, baseLineWidth);
      }
    }
    flushEdgeBatch(bgDimBatch, colors.edgeBase, focusId ? 0.07 : folderHover ? 0.12 : 0.06, baseLineWidth * 0.9);
    flushEdgeBatch(bgWeakBatch, colors.edgeBase, 0.36, baseLineWidth);
    flushEdgeBatch(bgMediumBatch, colors.mediumEdge, 0.44, baseLineWidth * 1.15);
    flushEdgeBatch(bgStrongBatch, colors.strongEdge, 0.58, baseLineWidth * 1.3);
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
        if (hasActiveRest) {
          const rel = this.relevanceMap?.get(node.id);
          const hop = rel?.hop ?? 3;
          const score = rel?.score ?? 0.12;
          if (hop === 1) {
            const colorMix =
              rel.strength === "strong" ? 0.50 : rel.strength === "medium" ? 0.36 : 0.22;
            nodeAlpha = Math.min(0.84, 0.44 + (score - 0.48) * 0.9);
            nodeCol = blendColors(colors.neutralNode, baseGroupCol, colorMix);
          } else if (hop === 2) {
            nodeAlpha =
              this.displayMode === "side"
                ? Math.min(0.30, 0.18 + (score - 0.22) * 0.65)
                : Math.min(0.38, 0.24 + (score - 0.22) * 0.75);
            nodeCol = colors.neutralNode;
          } else {
            nodeAlpha = this.displayMode === "side" ? 0.13 : 0.18;
            nodeCol = colors.neutralNode;
          }
        } else if (isGhost) {
          nodeAlpha = isDimmed ? 0.12 : 0.45;
          nodeCol = baseGroupCol;
        } else {
          nodeAlpha = isDimmed ? 0.16 : 1;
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
      } else if (hasActiveRest) {
        const hop = rel?.hop ?? 3;
        const score = rel?.score ?? 0.12;
        if (hop === 1) {
          const colorMix =
            rel.strength === "strong" ? 0.50 : rel.strength === "medium" ? 0.36 : 0.22;
          nodeAlpha = Math.min(0.84, 0.44 + (score - 0.48) * 0.9);
          nodeCol = blendColors(colors.neutralNode, baseGroupCol, colorMix);
        } else if (hop === 2) {
          nodeAlpha =
            this.displayMode === "side"
              ? Math.min(0.30, 0.18 + (score - 0.22) * 0.65)
              : Math.min(0.38, 0.24 + (score - 0.22) * 0.75);
          nodeCol = blendColors(colors.neutralNode, baseGroupCol, 0.10);
        } else {
          nodeAlpha = this.displayMode === "side" ? 0.13 : 0.18;
          nodeCol = colors.neutralNode;
        }
      } else {
        nodeAlpha = isDimmed ? 0.16 : node.exists ? 1 : 0.78;
        nodeCol = baseGroupCol;
      }

      ctx.save();
      ctx.globalAlpha = nodeAlpha;

      // Luminous radial aura reserved strictly for Current Open Note
      if (isCurrent) {
        const auraR = r + (14 + pulseBoost * 6) / zoomScale;
        const aura = ctx.createRadialGradient(node.x, node.y, r * 0.4, node.x, node.y, auraR);
        aura.addColorStop(0, colorWithAlpha(colors.accent, 0.34));
        aura.addColorStop(0.55, colorWithAlpha(colors.accent, 0.14));
        aura.addColorStop(1, colorWithAlpha(colors.accent, 0));
        ctx.fillStyle = aura;
        ctx.beginPath();
        ctx.arc(node.x, node.y, auraR, 0, Math.PI * 2);
        ctx.fill();
      } else if (!hasActiveRest && (isHovered || isSelected)) {
        const haloR = r + 7 / zoomScale;
        ctx.beginPath();
        ctx.arc(node.x, node.y, haloR, 0, Math.PI * 2);
        ctx.fillStyle = nodeCol;
        ctx.globalAlpha = isDimmed ? 0.08 : 0.22;
        ctx.fill();
        ctx.globalAlpha = nodeAlpha;
      }

      if (!node.exists || node.kind === "ghost") {
        ctx.beginPath();
        ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
        ctx.fillStyle = colorWithAlpha(
          nodeCol,
          hasActiveRest ? 0.12 : colors.isLight ? 0.10 : 0.14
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

    // 2.5 Focused midpoint citation count badges (e.g. ×3)
    if (weightBadges.length > 0) {
      ctx.save();
      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const b of weightBadges) {
        const s = this.worldToScreen(b.x, b.y);
        const w = ctx.measureText(b.text).width + 10;
        const h = 16;
        roundRectPath(ctx, s.x - w / 2, s.y - h / 2, w, h, 8);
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
    const pillHeight = fontSize + 8;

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
      const nodeCount = Math.max(1, this.rawNodes.length);
      labelCandidates = visibleNodes
        .filter((node) => {
          const isPriority =
            node.id === this.hoveredNodeId ||
            node.id === activeCurrentId ||
            (this.displayMode === "fullscreen" && node.id === this.selectedNodeId);
          if (isPriority) return true;
          const isNeighbor = Boolean(focusNeighbors && focusNeighbors.has(node.id));
          if (isNeighbor) return true;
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
      const px = screen.x - pillWidth / 2;
      const py = screen.y + rScreen + (isCurrent ? 9 : 6);

      if (
        px + pillWidth < 0 ||
        px > this.width ||
        py + pillHeight < 0 ||
        py > this.height
      ) {
        continue;
      }

      const candidateRect = { x: px, y: py, w: pillWidth, h: pillHeight };
      if (!isHovered && !isSelected && !isCurrent) {
        let collides = false;
        for (let rIdx = 0; rIdx < placedRects.length; rIdx++) {
          if (rectsOverlap(candidateRect, placedRects[rIdx])) {
            collides = true;
            break;
          }
        }
        if (collides) continue;
      }

      placedRects.push(candidateRect);

      const matchesFolder = folderHover && node.groupKey === folderHover;
      const isDimmed = Boolean(
        (focusId && !isHovered && !isSelected && !isNeighbor) ||
          (folderHover && !matchesFolder)
      );

      let pillAlpha;
      if (isCurrent) {
        pillAlpha = isDimmed ? 0.65 : 1;
      } else if (hasActiveRest) {
        const hop = rel?.hop ?? 3;
        pillAlpha = hop === 1 ? (rel.mutual ? 0.80 : 0.62) : hop === 2 ? 0.34 : 0.22;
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
        ctx.fillStyle = colors.isLight ? "rgba(255, 255, 255, 0.72)" : "rgba(20, 24, 34, 0.55)";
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
        : hasActiveRest
          ? rel?.hop === 1
            ? colors.textSecondary
            : colors.textMuted
          : node.kind === "skill"
            ? colors.skillColor
            : !node.exists || node.kind === "ghost"
              ? colors.ghostColor
              : colors.textSecondary;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(rawLabel, screen.x + leadDotSpace / 2, py + pillHeight / 2);
      ctx.restore();
    }

    ctx.restore();
  }

  zoomBy(factor, clientX = null, clientY = null) {
    this.cameraAnim = null;
    const minZoom = this.nodes.length > 2000 ? 0.04 : 0.12;
    const nextZoom = Math.min(4.2, Math.max(minZoom, this.camera.zoom * factor));
    if (nextZoom === this.camera.zoom) return;

    if (clientX !== null && clientY !== null) {
      const rect = this.canvasEl.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const wx = (sx - this.width / 2) / this.camera.zoom - this.camera.x;
      const wy = (sy - this.height / 2) / this.camera.zoom - this.camera.y;
      this.camera.zoom = nextZoom;
      this.camera.x = (sx - this.width / 2) / nextZoom - wx;
      this.camera.y = (sy - this.height / 2) / nextZoom - wy;
    } else {
      this.camera.zoom = nextZoom;
    }
    this.scheduleDraw();
  }

  fitToView(animate = true) {
    if (this.nodes.length === 0) {
      const target = { x: 0, y: 0, zoom: 1 };
      if (animate) this.animateCameraTo(target);
      else {
        this.camera = target;
        this.scheduleDraw();
      }
      return;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const node of this.nodes) {
      minX = Math.min(minX, node.x);
      maxX = Math.max(maxX, node.x);
      minY = Math.min(minY, node.y);
      maxY = Math.max(maxY, node.y);
    }

    const isSide = this.displayMode === "side";
    const w = this.width || (isSide ? 340 : 900);
    const h = this.height || 600;
    const padX = isSide ? 120 : 180;
    const padY = isSide ? 140 : 180;
    const spanX = Math.max(200, maxX - minX + padX);
    const spanY = Math.max(180, maxY - minY + padY);
    const fillX = isSide ? 0.86 : 0.82;
    const fillY = isSide ? 0.80 : 0.78;
    const minFitZoom = this.nodes.length > 2000 ? 0.05 : 0.14;
    const zoom = Math.min(
      1.35,
      Math.max(minFitZoom, Math.min((w * fillX) / spanX, (h * fillY) / spanY))
    );
    const target = {
      x: -(minX + maxX) / 2,
      y: -(minY + maxY) / 2,
      zoom,
    };

    if (animate) {
      this.animateCameraTo(target, 240);
    } else {
      this.cameraAnim = null;
      this.camera = target;
      this.scheduleDraw();
    }
  }

  handleWheel(e) {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    this.zoomBy(factor, e.clientX, e.clientY);
  }

  handlePointerDown(e) {
    if (!this.isOpen || (e.button !== 0 && e.button !== 1 && e.button !== 2)) return;
    this.canvasEl.focus({ preventScroll: true });
    this.cameraAnim = null;

    this.pointerStart = { x: e.clientX, y: e.clientY };
    this.pointerMoved = false;

    const forcePan = e.button === 2 || e.button === 1 || (e.button === 0 && this.spacePressed);
    if (forcePan) {
      if (e.button === 1) {
        e.preventDefault();
      }
      this.isPanning = true;
      this.panButton = e.button;
      this.panOrigin = { x: this.camera.x, y: this.camera.y };
      this.canvasEl.style.cursor = "grabbing";
      try {
        this.canvasEl.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore capture failure on detached canvas
      }
      return;
    }

    const world = this.screenToWorld(e.clientX, e.clientY);
    const hit = this.findNodeAt(world.x, world.y);

    if (hit) {
      this.draggedNode = hit;
      this.canvasEl.style.cursor = "grabbing";
      this.wakeSimulation(this.nodes.length > 1500 ? 0.12 : 0.25);
    } else {
      this.isPanning = true;
      this.panButton = 0;
      this.panOrigin = { x: this.camera.x, y: this.camera.y };
      this.canvasEl.style.cursor = "grabbing";
      try {
        this.canvasEl.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore capture failure on detached canvas
      }
    }
  }

  handlePointerMove(e) {
    if (!this.isOpen) return;

    if (this.draggedNode) {
      const dist = Math.hypot(e.clientX - this.pointerStart.x, e.clientY - this.pointerStart.y);
      if (dist > 4) this.pointerMoved = true;
      const world = this.screenToWorld(e.clientX, e.clientY);
      this.draggedNode.x = world.x;
      this.draggedNode.y = world.y;
      this.draggedNode.vx = 0;
      this.draggedNode.vy = 0;
      this._glPosDirty = true;
      this._spatialGridDirty = true;
      this.wakeSimulation(this.nodes.length > 1500 ? 0.10 : 0.22);
      return;
    }

    if (this.isPanning) {
      const dx = (e.clientX - this.pointerStart.x) / this.camera.zoom;
      const dy = (e.clientY - this.pointerStart.y) / this.camera.zoom;
      if (Math.hypot(e.clientX - this.pointerStart.x, e.clientY - this.pointerStart.y) > 4) {
        this.pointerMoved = true;
      }
      this.camera.x = this.panOrigin.x + dx;
      this.camera.y = this.panOrigin.y + dy;
      this.scheduleDraw();
      return;
    }

    if (e.target !== this.canvasEl) return;
    if (this.spacePressed) {
      this.canvasEl.style.cursor = "grab";
      return;
    }
    if (this.nodes.length > 1000) {
      const now = performance.now();
      if (now - this._lastHoverHitTime < 24) return;
      this._lastHoverHitTime = now;
    }
    const world = this.screenToWorld(e.clientX, e.clientY);
    const hit = this.findNodeAt(world.x, world.y);
    const nextHoverId = hit ? hit.id : null;
    this.canvasEl.style.cursor = hit ? "pointer" : "grab";
    if (nextHoverId !== this.hoveredNodeId) {
      this.hoveredNodeId = nextHoverId;
      this.renderSideFooter();
      this.scheduleDraw();
    }
  }

  handlePointerUp(e) {
    if (!this.isOpen) return;

    try {
      if (this.canvasEl.hasPointerCapture?.(e.pointerId)) {
        this.canvasEl.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release failure
    }

    if (this.draggedNode) {
      const clickedNode = !this.pointerMoved ? this.draggedNode : null;
      this.draggedNode = null;
      this.canvasEl.style.cursor = this.spacePressed ? "grab" : clickedNode ? "pointer" : "grab";
      if (clickedNode) {
        if (this.displayMode === "side") {
          this.onOpenNode(clickedNode);
        } else {
          const now = performance.now();
          const isDblClick =
            this.lastClickNodeId === clickedNode.id && now - this.lastClickTime < 360;
          this.lastClickNodeId = clickedNode.id;
          this.lastClickTime = now;
          if (isDblClick) {
            this.lastClickNodeId = null;
            this.onOpenNode(clickedNode);
          } else {
            this.selectNode(clickedNode.id);
          }
        }
      } else {
        this.wakeSimulation(this.nodes.length > 1500 ? 0.09 : 0.18);
      }
      return;
    }

    if (this.isPanning) {
      const wasClick = !this.pointerMoved;
      const panBtn = this.panButton;
      this.panButton = -1;
      this.isPanning = false;
      if (
        wasClick &&
        panBtn === 0 &&
        !this.spacePressed &&
        this.displayMode === "fullscreen" &&
        this.selectedNodeId
      ) {
        this.selectNode(null);
      }
      if (this.spacePressed) {
        this.canvasEl.style.cursor = "grab";
      } else {
        const world = this.screenToWorld(e.clientX, e.clientY);
        const hit = this.findNodeAt(world.x, world.y);
        this.canvasEl.style.cursor = hit ? "pointer" : "grab";
      }
    }
  }
}
