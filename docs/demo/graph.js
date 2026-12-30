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


import { GraphWebGLRenderer } from "./graph-webgl.js";
import { graphInspectorMethods } from "./graph/inspector.js";
import { graphPhysicsMethods } from "./graph/physics.js";
import { graphRenderer2dMethods } from "./graph/renderer-2d.js";
import { normalizeNodeId, parseSwg1Buffer, topLevelFolder } from "./graph/utils.js";

const SIDE_SCOPE_GLOBE_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><circle cx="8" cy="8" r="5.5"/><path d="M2.6 8h10.8"/><ellipse cx="8" cy="8" rx="2.6" ry="5.5"/></svg>';
const SIDE_SCOPE_LOCAL_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none"/></svg>';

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
    this.scopeLocalBtn = elements.scopeLocalBtn || null;
    this.scopeWholeBtn = elements.scopeWholeBtn || null;
    this.emptyOverlayEl = elements.emptyOverlayEl || null;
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

    this.localMode = true;
    this.clusterMode = false;
    this.localCenterId = null;
    this.vaultNodeCount = 0;
    this.localTruncated = false;
    this.localTotalNeighbors = 0;
    this.localShownNeighbors = 0;
    this._loadSeq = 0;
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
    this.rawIdxByNormId = new Map();
    this.communities = [];
    this.nodes = [];
    this.nodesByPriority = [];
    this.edgeCount = 0;
    this.edgeSrc = new Int32Array(0);
    this.edgeDst = new Int32Array(0);
    this.edgeFwdW = new Uint16Array(0);
    this.edgeBwdW = new Uint16Array(0);
    this.edgeSpringK = null;
    this.edgeTargetLen = null;
    this.edgeBias = null;
    this._physicsEdgesReady = false;
    this.edgeFlags = new Uint8Array(0);
    this.nodeMap = new Map();
    this.rawToActiveIdx = new Int32Array(0);
    this.outOffsets = new Int32Array(0);
    this.outTargets = new Int32Array(0);
    this.outWeights = new Uint16Array(0);
    this.inOffsets = new Int32Array(0);
    this.inTargets = new Int32Array(0);
    this.inWeights = new Uint16Array(0);
    this.folderIndexMap = new Map();
    this.communityLabelMap = new Map();
    this.communityAnchors = new Map();
    this.relevanceMap = null;

    this.glRenderer = null;
    this._settledPositions = null;
    this._gpuReleaseTimer = null;
    this._rawPositions = new Float32Array(0);
    this._glNodeBuf = new Float32Array(0);
    this._glPosBuf = new Float32Array(0);
    this._glEdgesDirty = true;
    this._glNodesDirty = true;
    this._glPosDirty = true;
    this._lastGlEdgeVisualKey = "";
    this._lastGlNodeVisualKey = "";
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
    this._loadInFlightMeta = null;
    this._loadError = null;
    this._interactiveLoadWanted = false;
    this._interactiveResetWanted = false;
    this._prewarmTimer = null;
    this._idleWarmupHandle = null;
    this._idleWarmupRemaining = 0;
    this._pointerInsideCanvas = false;
    this._cameraInteracting = false;
    this._interactSettleTimer = null;

    this.ctx = null;
    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    if (this.viewEl) {
      this.viewEl.dataset.mode = this.displayMode;
    }
    this.bindEvents();
  }

  ensure2dContext() {
    if (!this.ctx && this.canvasEl && typeof this.canvasEl.getContext === "function") {
      this.ctx = this.canvasEl.getContext("2d");
    }
    return this.ctx;
  }

  updateSideStats(noteCount, fullStatsText) {
    if (!this.sideStatsEl) return;
    const count = Number.isFinite(noteCount) ? noteCount : 0;
    this.sideStatsEl.textContent = `${count} ${count === 1 ? "note" : "notes"}`;
    this.sideStatsEl.title = fullStatsText;
  }

  _setLoadingStats() {
    if (this.statsEl) this.statsEl.textContent = "Loading graph...";
    if (this.sideStatsEl) {
      this.sideStatsEl.textContent = "Loading...";
      this.sideStatsEl.title = "Loading graph...";
    }
  }

  _setErrorStats() {
    if (this.statsEl) this.statsEl.textContent = "Failed to load graph";
    if (this.sideStatsEl) {
      this.sideStatsEl.textContent = "Load failed";
      this.sideStatsEl.title = this._loadError || "Failed to load graph";
    }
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

    this.scopeLocalBtn?.addEventListener("click", () => {
      this.setGraphScope("local");
    });

    this.scopeWholeBtn?.addEventListener("click", () => {
      this.setGraphScope("whole");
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
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          this.stopSimulation();
        } else if (this.isOpen && (this.energy >= 0.015 || this.cameraAnim || this.activePulseUntil > performance.now())) {
          this.wakeSimulation(this.energy);
        } else if (this.isOpen) {
          this.scheduleDraw();
        }
      });
    }
  }

  syncControlStates() {
    this.localToggleBtn?.classList.toggle("active", this.localMode);
    if (this.sideLocalToggleBtn) {
      this.sideLocalToggleBtn.classList.remove("active");
      const label = this.localMode ? "Show whole vault (L)" : "Show this note only (L)";
      this.sideLocalToggleBtn.title = label;
      this.sideLocalToggleBtn.setAttribute("aria-label", label);
      this.sideLocalToggleBtn.innerHTML = this.localMode
        ? SIDE_SCOPE_GLOBE_SVG
        : SIDE_SCOPE_LOCAL_SVG;
    }
    if (this.scopeLocalBtn) {
      this.scopeLocalBtn.classList.toggle("active", this.localMode);
      this.scopeLocalBtn.setAttribute("aria-pressed", String(this.localMode));
    }
    if (this.scopeWholeBtn) {
      this.scopeWholeBtn.classList.toggle("active", !this.localMode);
      this.scopeWholeBtn.setAttribute("aria-pressed", String(!this.localMode));
    }
    if (this.orphansToggleBtn) {
      this.orphansToggleBtn.hidden = this.localMode;
    }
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
    this.localMode = true;
    this.localCenterId = this.getCurrentFile() || null;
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
      this.outWeights = new Uint16Array(0);
      this.inOffsets = new Int32Array(0);
      this.inTargets = new Int32Array(0);
      this.inWeights = new Uint16Array(0);
      this._spatialGrid = null;
      this._spatialGridDirty = true;
      this._glEdgesDirty = true;
      this._glNodesDirty = true;
      this._glPosDirty = true;
      this._lastGlEdgeVisualKey = "";
      this._lastGlNodeVisualKey = "";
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
    if (changed) {
      this._glNodesDirty = true;
    }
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
    if (this._gpuReleaseTimer) {
      clearTimeout(this._gpuReleaseTimer);
      this._gpuReleaseTimer = null;
    }
    this.cancelIdleWarmup();
    this.glRenderer?.dispose();
    this.glRenderer = null;
    if (this.glCanvasEl && this.glCanvasEl.parentNode) {
      const freshCanvas = this.glCanvasEl.cloneNode(false);
      this.glCanvasEl.replaceWith(freshCanvas);
      this.glCanvasEl = freshCanvas;
    }
    this.loadedGeneration = null;
    this.hasBuiltGraph = false;
    this._hasFramedView = false;
    this._loadInFlight = null;
    this._loadInFlightMeta = null;
    this._loadError = null;
    this._interactiveLoadWanted = false;
    this._interactiveResetWanted = false;
    this._userToggledGhosts = false;
    this.omittedGhostCount = 0;
    this.resetToDefault({ reload: false, relayout: false });
    this.rawNodes = [];
    this.rawEdges = [];
    this.rawEdgeTriples = new Int32Array(0);
    this._rawPositions = new Float32Array(0);
    this._settledPositions = null;
    this._glNodeBuf = new Float32Array(0);
    this._glPosBuf = new Float32Array(0);
    this._lastGlEdgeVisualKey = "";
    this._lastGlNodeVisualKey = "";
    this.rawIdxByNormId.clear();
    this.communities = [];
    this.folderIndexMap.clear();
    this.communityLabelMap.clear();
    this.communityAnchors.clear();
    if (this.statsEl) this.statsEl.textContent = "0 notes · 0 links";
    if (typeof this.updateSideStats === "function") {
      this.updateSideStats(0, "0 notes · 0 links");
    } else if (this.sideStatsEl) {
      this.sideStatsEl.textContent = "0 notes";
      this.sideStatsEl.title = "0 notes · 0 links";
    }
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

  setGraphScope(mode, { keepFilter = false } = {}) {
    const wantLocal = mode === "local";
    if (this.localMode === wantLocal && this.rawNodes.length > 0 && !wantLocal) {
      this.syncControlStates();
      return;
    }
    const prevFilter = keepFilter ? this.filterText : "";
    this.localMode = wantLocal;
    if (wantLocal) {
      this.localCenterId = this.getCurrentFile() || null;
      // Free whole-vault graph buffers immediately when returning to This note.
      this.glRenderer?.dispose();
      this.glRenderer = null;
      this.rawNodes = [];
      this.rawEdges = [];
      this.rawEdgeTriples = new Int32Array(0);
      this._rawPositions = new Float32Array(0);
      this.rawIdxByNormId.clear();
      this.clearDisplayEdges();
      this.nodes = [];
      this.nodesByPriority = [];
      this.nodeMap.clear();
      this.loadedGeneration = null;
      this.hasBuiltGraph = false;
      this._hasFramedView = false;
    } else {
      this.localCenterId = null;
      this.localTruncated = false;
      this.localTotalNeighbors = 0;
      this.localShownNeighbors = 0;
      this._hasFramedView = false;
    }
    if (keepFilter) {
      this.filterText = prevFilter;
      if (this.filterInputEl) this.filterInputEl.value = prevFilter;
    }
    this.syncControlStates();
    if (this.isOpen) {
      this.loadAndRender(true);
    }
  }

  renderEmptyOverlay() {
    if (!this.emptyOverlayEl) return;
    if (this._loadInFlight) {
      this.emptyOverlayEl.hidden = true;
      return;
    }
    if (this._loadError && this.nodes.length === 0) {
      const msgDiv = document.createElement("div");
      msgDiv.textContent = `Could not load graph: ${this._loadError}`;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "primary-btn";
      retryBtn.dataset.graphAction = "retry";
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", () => {
        this.loadAndRender(true);
      });
      this.emptyOverlayEl.innerHTML = "";
      this.emptyOverlayEl.appendChild(msgDiv);
      this.emptyOverlayEl.appendChild(retryBtn);
      this.emptyOverlayEl.hidden = false;
      return;
    }
    if (this.localMode && !this.localCenterId && !this.getCurrentFile()) {
      this.emptyOverlayEl.innerHTML = `<div>Open a note to see its links</div><button type="button" class="primary-btn" data-graph-action="whole">Show whole vault</button>`;
      this.emptyOverlayEl.hidden = false;
      this.emptyOverlayEl.querySelector('[data-graph-action="whole"]')?.addEventListener("click", () => {
        this.setGraphScope("whole");
      });
      return;
    }
    if (this.localMode && this.filterText && this.nodes.length === 0) {
      this.emptyOverlayEl.innerHTML = `<div>No matches in this note's links.</div><button type="button" class="primary-btn" data-graph-action="search-whole">Search whole vault</button>`;
      this.emptyOverlayEl.hidden = false;
      this.emptyOverlayEl.querySelector('[data-graph-action="search-whole"]')?.addEventListener("click", () => {
        this.setGraphScope("whole", { keepFilter: true });
      });
      return;
    }
    this.emptyOverlayEl.hidden = true;
    this.emptyOverlayEl.innerHTML = "";
  }

  toggleLocalMode(explicitCenterId = null) {
    if (explicitCenterId) {
      if (this.localMode && this.localCenterId === explicitCenterId) {
        this.setGraphScope("whole");
      } else {
        this.localMode = true;
        this.localCenterId = explicitCenterId;
        this.syncControlStates();
        if (this.isOpen) this.loadAndRender(true);
      }
      return;
    }
    if (this.localMode) {
      this.setGraphScope("whole");
    } else {
      this.setGraphScope("local");
    }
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
    if (
      !this.hasBuiltGraph &&
      !this.glRenderer &&
      this.nodes.length === 0 &&
      this.rawNodes.length === 0
    ) {
      return;
    }
    if (this._gpuReleaseTimer) clearTimeout(this._gpuReleaseTimer);
    this._gpuReleaseTimer = setTimeout(() => {
      this._gpuReleaseTimer = null;
      if (!this.isOpen) this.releaseClosedGraphMemory();
    }, 15000);
  }

  releaseClosedGraphMemory() {
    if (this.isOpen) return;
    if (this._interactSettleTimer) {
      clearTimeout(this._interactSettleTimer);
      this._interactSettleTimer = null;
    }
    this._cameraInteracting = false;
    if (this.nodes.length <= 1500) {
      const positions = new Map();
      for (const node of this.nodes) {
        if (node?.id) positions.set(node.id, [node.x, node.y]);
      }
      this._settledPositions = positions.size ? positions : this._settledPositions;
    } else {
      this._settledPositions = null;
    }
    this.glRenderer?.dispose();
    this.glRenderer = null;
    if (this.glCanvasEl && this.glCanvasEl.parentNode) {
      const freshCanvas = this.glCanvasEl.cloneNode(false);
      this.glCanvasEl.replaceWith(freshCanvas);
      this.glCanvasEl = freshCanvas;
    }
    if (this.canvasEl) {
      this.canvasEl.width = 1;
      this.canvasEl.height = 1;
    }
    this.rawNodes = [];
    this.rawEdges = [];
    this.rawEdgeTriples = new Int32Array(0);
    this._rawPositions = new Float32Array(0);
    this.rawIdxByNormId = new Map();
    this.clearDisplayEdges();
    this.nodes = [];
    this.nodesByPriority = [];
    this.nodeMap = new Map();
    this.outOffsets = new Int32Array(0);
    this.outTargets = new Int32Array(0);
    this.outWeights = new Uint16Array(0);
    this.inOffsets = new Int32Array(0);
    this.inTargets = new Int32Array(0);
    this.inWeights = new Uint16Array(0);
    this._spatialGrid = null;
    this._spatialGridDirty = true;
    this.relevanceMap = null;
    this._glNodeBuf = new Float32Array(0);
    this._glPosBuf = new Float32Array(0);
    this._lastGlEdgeVisualKey = "";
    this._lastGlNodeVisualKey = "";
    this.hasBuiltGraph = false;
    this._hasFramedView = false;
    this.loadedGeneration = null;
  }

  setVisible(open) {
    const wasOpen = this.isOpen;
    this.isOpen = Boolean(open);
    if (!this.isOpen) {
      if (this._interactSettleTimer) {
        clearTimeout(this._interactSettleTimer);
        this._interactSettleTimer = null;
      }
      this._cameraInteracting = false;
      this.stopSimulation();
      this.cancelIdleWarmup();
      this.scheduleClosedGraphRelease();
      this.localMode = true;
      this.localCenterId = null;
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
    if (background && this.localMode) return;
    if (!background) {
      this._interactiveLoadWanted = true;
      if (resetPositions) this._interactiveResetWanted = true;
    }

    const seq = ++this._loadSeq;
    this._loadError = null;
    if (this.localMode) {
      const center = this.localCenterId || this.getCurrentFile();
      this.localCenterId = center || null;
      if (!center) {
        this.rawNodes = [];
        this.rawEdges = [];
        this.rawEdgeTriples = new Int32Array(0);
        this.rawIdxByNormId.clear();
        this.nodes = [];
        this.nodesByPriority = [];
        this.edgeCount = 0;
        this.localTruncated = false;
        this.localTotalNeighbors = 0;
        this.localShownNeighbors = 0;
        this.hasBuiltGraph = false;
        this._loadInFlight = null;
        this._loadInFlightMeta = null;
        this._loadError = null;
        this.syncControlStates();
        if (this.statsEl) this.statsEl.textContent = "0 notes · 0 links";
        if (typeof this.updateSideStats === "function") {
          this.updateSideStats(0, "0 notes · 0 links");
        } else if (this.sideStatsEl) {
          this.sideStatsEl.textContent = "0 notes";
          this.sideStatsEl.title = "0 notes · 0 links";
        }
        this.renderEmptyOverlay();
        this.scheduleDraw();
        return;
      }

      const localPromise = this.invoke("get_note_local_graph", {
        relPath: center,
        maxNeighbors: 150,
      });
      this._loadInFlight = localPromise;
      this._loadInFlightMeta = { promise: localPromise, scope: "local", centerId: center };
      if (this.isOpen && this.rawNodes.length === 0) {
        this._setLoadingStats();
        this.renderEmptyOverlay();
        this.scheduleDraw();
      }
      try {
        const data = await localPromise;
        if (seq !== this._loadSeq) return;
        this._loadError = null;
        this.loadedGeneration =
          typeof data?.generation === "number" ? data.generation : this.loadedGeneration;
        this.rawNodes = Array.isArray(data?.nodes) ? data.nodes : [];
        this.vaultNodeCount = Number(data?.total_vault_nodes) || this.rawNodes.length;
        this.localTruncated = Boolean(data?.truncated);
        this.localTotalNeighbors = Number(data?.total_neighbor_count) || 0;
        this.localShownNeighbors = Number(data?.shown_neighbor_count) || 0;
        this.omittedGhostCount = 0;
        this.rawIdxByNormId = new Map();
        for (let i = 0; i < this.rawNodes.length; i++) {
          this.rawIdxByNormId.set(normalizeNodeId(this.rawNodes[i].id), i);
        }
        this.rawEdgeTriples = Array.isArray(data?.edge_triples)
          ? Int32Array.from(data.edge_triples)
          : data?.edge_triples instanceof Int32Array
            ? data.edge_triples
            : new Int32Array(0);
        this.rawEdges = [];
        this._rawPositions = new Float32Array(0);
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
        this.syncControlStates();
        this.rebuildActiveGraph(resetPositions || !this.hasBuiltGraph, { deferWarmup: false });
        this.renderEmptyOverlay();
      } catch (err) {
        if (seq === this._loadSeq) {
          this._loadError = String(err || "Failed to load note graph");
          if (this.nodes.length === 0) {
            this._setErrorStats();
            this.renderEmptyOverlay();
            this.scheduleDraw();
          }
          this.onToast(`Failed to load note graph: ${err}`, true);
        }
      } finally {
        if (this._loadInFlight === localPromise) {
          this._loadInFlight = null;
          this._loadInFlightMeta = null;
          this._interactiveLoadWanted = false;
          this._interactiveResetWanted = false;
          if (this.isOpen && this.nodes.length === 0) {
            this.renderEmptyOverlay();
            this.scheduleDraw();
          }
        }
      }
      return;
    }

    if (this._loadInFlight && this._loadInFlightMeta?.scope === "whole") {
      const prevPromise = this._loadInFlight;
      await prevPromise;
      if (seq !== this._loadSeq) return;
      if (this.hasBuiltGraph && this.rawNodes.length > 0) {
        if (this.isOpen && !this._hasFramedView && this.nodes.length > 0) {
          this.resizeCanvas();
          this.fitToView(false);
          this._hasFramedView = true;
          if (this.energy >= 0.015) {
            this.wakeSimulation(this.energy);
          }
        }
        return;
      }
      // Previous whole-vault load failed or left an empty graph; fall through to retry cleanly.
    }

    const reqClusterMode = this.clusterMode;
    const knownGeneration =
      resetPositions || this.rawNodes.length === 0 ? null : this.loadedGeneration;
    const reqPromise = this.invoke("get_vault_graph_binary", {
      knownGeneration,
      clusterMode: reqClusterMode,
    })
      .then((res) => parseSwg1Buffer(res) || this.invoke("get_vault_graph", { knownGeneration }))
      .catch(() => this.invoke("get_vault_graph", { knownGeneration }));
    this._loadInFlight = reqPromise;
    this._loadInFlightMeta = { promise: reqPromise, scope: "whole", clusterMode: reqClusterMode };
    if (this.isOpen && this.rawNodes.length === 0) {
      this._setLoadingStats();
      this.renderEmptyOverlay();
      this.scheduleDraw();
    }

    try {
      const data = await reqPromise;
      if (seq !== this._loadSeq) return;
      this._loadError = null;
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
      this.vaultNodeCount = this.rawNodes.length;
      this.localTruncated = false;
      this.localTotalNeighbors = 0;
      this.localShownNeighbors = 0;
      this.omittedGhostCount = Number(data?.omitted_ghost_count) || 0;
      this.rawIdxByNormId = new Map();
      let ghostCount = 0;
      for (let i = 0; i < this.rawNodes.length; i++) {
        const n = this.rawNodes[i];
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
        const rawIdxById = new Map();
        for (let i = 0; i < this.rawNodes.length; i++) {
          rawIdxById.set(this.rawNodes[i].id, i);
        }
        const tmp = new Int32Array(this.rawEdges.length * 3);
        let write = 0;
        for (let i = 0; i < this.rawEdges.length; i++) {
          const e = this.rawEdges[i];
          const si = rawIdxById.get(e.source);
          const ti = rawIdxById.get(e.target);
          if (si === undefined || ti === undefined || si === ti) continue;
          tmp[write++] = si;
          tmp[write++] = ti;
          tmp[write++] = Math.max(1, Number(e.weight) || 1);
        }
        this.rawEdgeTriples = tmp.subarray(0, write);
      }
      this._rawPositions =
        data?.positions instanceof Float32Array ? data.positions : new Float32Array(0);

      if (reqClusterMode !== this.clusterMode && this.rawNodes.length > 1500) {
        const layoutBuf = await this.invoke("get_graph_layout_binary", {
          clusterMode: this.clusterMode,
        }).catch(() => null);
        if (seq !== this._loadSeq) return;
        if (layoutBuf instanceof ArrayBuffer && layoutBuf.byteLength >= 8) {
          this._rawPositions = new Float32Array(layoutBuf);
        }
      }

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
      this.renderEmptyOverlay();
    } catch (err) {
      if (seq === this._loadSeq) {
        this._loadError = String(err || "Failed to load graph");
        if (this.nodes.length === 0) {
          this._setErrorStats();
          this.renderEmptyOverlay();
          this.scheduleDraw();
        }
      }
      if (!background || this.isOpen) {
        this.onToast(`Failed to load graph: ${err}`, true);
      }
    } finally {
      if (this._loadInFlight === reqPromise) {
        this._loadInFlight = null;
        this._loadInFlightMeta = null;
        this._interactiveLoadWanted = false;
        this._interactiveResetWanted = false;
        if (this.isOpen && this.nodes.length === 0) {
          this.renderEmptyOverlay();
          this.scheduleDraw();
        }
      }
    }
  }

  handleActiveFileChanged(relPath) {
    if (this.localMode) {
      this.localCenterId = relPath || null;
      if (this.isOpen) {
        this.loadAndRender(true);
      }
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
    if (groupKey === "__root__") return "Not in a folder";
    if (groupKey === "__unclustered__") return "Long Tail";
    if (groupKey.startsWith("topic:")) {
      const cid = Number(groupKey.slice(6));
      return this.communityLabelMap.get(cid) || `Topic ${cid + 1}`;
    }
    return groupKey.slice(7);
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
    if (!this.isOpen || (typeof document !== "undefined" && document.hidden) || this.rafId || this._drawRaf) return;
    this._drawRaf = requestAnimationFrame(() => {
      this._drawRaf = null;
      if (this.isOpen && !(typeof document !== "undefined" && document.hidden) && !this.rafId) {
        this.draw();
      }
    });
  }

  wakeSimulation(energy = 0.6) {
    this.energy = Math.max(this.energy, energy);
    if (!this.rafId && this.isOpen && !(typeof document !== "undefined" && document.hidden)) {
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
    if (!this.isOpen || (typeof document !== "undefined" && document.hidden)) {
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

    const isSide = this.displayMode === "side";
    const w = this.width || (isSide ? 340 : 900);
    const h = this.height || 600;
    const edgeMarginX = isSide ? 14 : 24;
    const edgeMarginTop = isSide ? 18 : 28;
    const edgeMarginBot = isSide ? 24 : 36;
    const availW = Math.max(80, w - edgeMarginX * 2);
    const availH = Math.max(80, h - edgeMarginTop - edgeMarginBot);
    const minFitZoom = this.nodes.length > 2000 ? 0.05 : 0.14;
    const currentFile = this.getCurrentFile();
    const currentNode = currentFile ? this.findNodeById(currentFile) : null;
    const activeCurrentId = currentNode ? currentNode.id : null;
    const includeAllLabels = this.nodes.length <= 40;
    const ctx = includeAllLabels || activeCurrentId ? this.ctx : null;
    const pillBotOverhang = 32;

    const estimateHalfLabelWidth = (node, isCur) => {
      const maxLen = isSide && !isCur ? 22 : 34;
      const raw = String(node.label || "");
      const shown = raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
      const lead = isCur ? 10 : 0;
      if (ctx && typeof ctx.measureText === "function") {
        ctx.font = `${isCur ? 600 : 500} 11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
        return (ctx.measureText(shown).width + 12 + lead) / 2;
      }
      return (shown.length * 6.8 + 18 + lead) / 2;
    };

    const extents = this.nodes.map((node) => {
      const r = this.nodeRadius(node, currentFile);
      const isCur = Boolean(activeCurrentId && node.id === activeCurrentId);
      const withLabel = includeAllLabels || isCur;
      return {
        x: node.x,
        y: node.y,
        r,
        hw: withLabel ? estimateHalfLabelWidth(node, isCur) : 0,
        bot: withLabel ? pillBotOverhang : 0,
      };
    });

    let zoom = 1.0;
    let worldMinX = Infinity;
    let worldMaxX = -Infinity;
    let worldMinY = Infinity;
    let worldMaxY = -Infinity;

    if (includeAllLabels) {
      for (let iter = 0; iter < 4; iter++) {
        worldMinX = Infinity;
        worldMaxX = -Infinity;
        worldMinY = Infinity;
        worldMaxY = -Infinity;
        const z = Math.max(minFitZoom, zoom);
        for (let i = 0; i < extents.length; i++) {
          const e = extents[i];
          const hx = Math.max(e.r, e.hw / z);
          const hyBot = e.r + e.bot / z;
          if (e.x - hx < worldMinX) worldMinX = e.x - hx;
          if (e.x + hx > worldMaxX) worldMaxX = e.x + hx;
          if (e.y - e.r < worldMinY) worldMinY = e.y - e.r;
          if (e.y + hyBot > worldMaxY) worldMaxY = e.y + hyBot;
        }
        const spanX = Math.max(120, worldMaxX - worldMinX);
        const spanY = Math.max(120, worldMaxY - worldMinY);
        const nextZoom = Math.min(1.35, Math.max(minFitZoom, Math.min(availW / spanX, availH / spanY)));
        zoom = iter < 3 ? Math.min(zoom, nextZoom) : nextZoom;
      }
      worldMinX = Infinity;
      worldMaxX = -Infinity;
      worldMinY = Infinity;
      worldMaxY = -Infinity;
      for (let i = 0; i < extents.length; i++) {
        const e = extents[i];
        const hx = Math.max(e.r, e.hw / zoom);
        const hyBot = e.r + e.bot / zoom;
        if (e.x - hx < worldMinX) worldMinX = e.x - hx;
        if (e.x + hx > worldMaxX) worldMaxX = e.x + hx;
        if (e.y - e.r < worldMinY) worldMinY = e.y - e.r;
        if (e.y + hyBot > worldMaxY) worldMaxY = e.y + hyBot;
      }
    } else {
      for (let i = 0; i < extents.length; i++) {
        const e = extents[i];
        const hx = Math.max(e.r, e.hw);
        const hyBot = e.r + e.bot;
        if (e.x - hx < worldMinX) worldMinX = e.x - hx;
        if (e.x + hx > worldMaxX) worldMaxX = e.x + hx;
        if (e.y - e.r < worldMinY) worldMinY = e.y - e.r;
        if (e.y + hyBot > worldMaxY) worldMaxY = e.y + hyBot;
      }
      const padX = isSide ? 120 : 180;
      const padY = isSide ? 140 : 180;
      const spanX = Math.max(200, worldMaxX - worldMinX + padX);
      const spanY = Math.max(180, worldMaxY - worldMinY + padY);
      const fillX = isSide ? 0.86 : 0.82;
      const fillY = isSide ? 0.80 : 0.78;
      zoom = Math.min(1.35, Math.max(minFitZoom, Math.min((w * fillX) / spanX, (h * fillY) / spanY)));
    }

    const offsetY = (edgeMarginTop - edgeMarginBot) / (2 * zoom);
    const target = {
      x: -(worldMinX + worldMaxX) / 2,
      y: -(worldMinY + worldMaxY) / 2 + offsetY,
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

  markCameraInteracting() {
    if (this.nodes.length <= 1500) return;
    this._cameraInteracting = true;
    if (this._interactSettleTimer) clearTimeout(this._interactSettleTimer);
    this._interactSettleTimer = setTimeout(() => {
      this._interactSettleTimer = null;
      this._cameraInteracting = false;
      if (this.isOpen) this.scheduleDraw();
    }, 140);
  }

  handleWheel(e) {
    e.preventDefault();
    this.markCameraInteracting();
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
      if (!this.pointerMoved) return;
      const world = this.screenToWorld(e.clientX, e.clientY);
      this.draggedNode.x = world.x;
      this.draggedNode.y = world.y;
      this.draggedNode.vx = 0;
      this.draggedNode.vy = 0;
      this._glPosDirty = true;
      this._spatialGridDirty = true;
      if (this.nodes.length <= 1500) {
        this.wakeSimulation(0.22);
      } else {
        this.scheduleDraw();
      }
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
      this.markCameraInteracting();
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
      } else if (this.nodes.length <= 1500) {
        this.wakeSimulation(0.18);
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

Object.assign(
  GraphView.prototype,
  graphPhysicsMethods,
  graphRenderer2dMethods,
  graphInspectorMethods
);
