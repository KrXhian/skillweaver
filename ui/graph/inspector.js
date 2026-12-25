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


import { escapeHtml } from "../inline.js";
import { formatPageRankBadge, formatTokens, normalizeNodeId } from "./utils.js";

/**
 * Graph neighborhood relevance, legend, footer, and node inspector panel methods for GraphView.
 */
export const graphInspectorMethods = {
  getDirectedWeight(srcIdx, dstIdx) {
    if (srcIdx < 0 || srcIdx >= this.nodes.length) return 0;
    const start = this.outOffsets[srcIdx];
    const end = this.outOffsets[srcIdx + 1];
    for (let k = start; k < end; k++) {
      if (this.outTargets[k] === dstIdx) return this.outWeights[k];
    }
    return 0;
  },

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
  },

  getUndirectedNeighborIds(node) {
    const set = new Set();
    if (!node || typeof node._idx !== "number") return set;
    for (const idx of this.getUndirectedNeighborIndices(node._idx)) {
      const nb = this.nodes[idx];
      if (nb) set.add(nb.id);
    }
    return set;
  },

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
  },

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
      }
    }

    this.relevanceMap = map;
  },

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
  },

  renderLegend() {
    if (!this.legendEl) return;
    const colors = this.getThemeColors();
    const currentFile = this.getCurrentFile();
    const counts = new Map();
    const sourceNodes = this.localMode ? this.nodes : this.rawNodes;
    for (const n of sourceNodes) {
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
            <span class="graph-legend-dot"></span>
            <span>${escapeHtml(label)}</span>
            <span class="graph-legend-count">${count}</span>
          </button>
        `;
      })
      .join("");

    this.legendEl.querySelectorAll("[data-group-key]").forEach((btn) => {
      const k = btn.dataset.groupKey;
      const dotEl = btn.querySelector(".graph-legend-dot");
      if (dotEl) dotEl.style.backgroundColor = this.groupColor(k, colors);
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
  },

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
    const showRank = !this.localMode && this.viewEl?.dataset?.mode !== "side";
    const totalCount = Math.max(1, this.vaultNodeCount || this.rawNodes.length);
    const prBadgeText =
      showRank && node.exists ? formatPageRankBadge(node.pagerank, totalCount) : "";
    const prBadge = prBadgeText ? ` &middot; ${escapeHtml(prBadgeText)}` : "";
    const metaText = node.exists
      ? `&larr;${inCount} &rarr;${outCount} &middot; ${formatTokens(node.est_tokens)}${prBadge}`
      : `&larr;${inCount} unresolved`;

    this.sideFooterEl.innerHTML = `
      <button type="button" class="graph-side-footer-node" data-side-locate="1" title="Center camera on ${escapeHtml(
        node.label
      )}">
        <span class="graph-side-footer-dot${isCurrent ? " is-current" : ""}"></span>
        <span class="graph-side-footer-title">${escapeHtml(node.label)}</span>
      </button>
      <div class="graph-side-footer-right">
        <span class="graph-side-footer-meta">${metaText}</span>
        ${
          node.exists
            ? '<button type="button" class="graph-side-footer-ai" data-side-ai="1" title="Ask Frobbly about this node (replaces Side Graph with Frobbly)">&#10022; Frobbly</button>'
            : ""
        }
      </div>
    `;

    const sideDotEl = this.sideFooterEl.querySelector(".graph-side-footer-dot");
    if (sideDotEl) sideDotEl.style.backgroundColor = dotColor;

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
  },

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
    const nodeCount = Math.max(1, this.vaultNodeCount || this.rawNodes.length);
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

    const showRank = !this.localMode && this.viewEl?.dataset?.mode !== "side";
    const totalCount = Math.max(1, this.vaultNodeCount || this.rawNodes.length);
    const prBadgeText =
      showRank && node.exists ? formatPageRankBadge(node.pagerank, totalCount) : "";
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
        <button type="button" class="graph-inspector-btn is-ai" data-act="ai-node" title="Attach this node to Frobbly composer">&#10022; Ask Frobbly (Node)</button>
        ${
          existingNeighbors.length > 0
            ? `<button type="button" class="graph-inspector-btn is-ai" data-act="ai-cluster" title="Attach this node + ${existingNeighbors.length} linked neighbors to Frobbly">&#10022; Ask Frobbly (${existingNeighbors.length + 1})</button>`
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
  },
};
