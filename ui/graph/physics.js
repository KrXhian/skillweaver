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


import { QuadTreeNode, normalizeNodeId } from "./utils.js";

/**
 * Graph build, Barnes-Hut / spring physics simulation, spatial grid, and idle warmup methods for GraphView.
 */
export const graphPhysicsMethods = {
  cancelIdleWarmup() {
    this._idleWarmupRemaining = 0;
    if (!this._idleWarmupHandle) return;
    if (this._idleWarmupHandle.type === "idle" && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(this._idleWarmupHandle.id);
    } else {
      clearTimeout(this._idleWarmupHandle.id);
    }
    this._idleWarmupHandle = null;
  },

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
  },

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
  },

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
    const outWeights = new Uint16Array(activeEdgeCount);
    const inTargets = new Int32Array(activeEdgeCount);
    const inWeights = new Uint16Array(activeEdgeCount);
    const outCursor = new Int32Array(outOffsets.subarray(0, count));
    const inCursor = new Int32Array(inOffsets.subarray(0, count));

    for (let k = 0; k < triples.length; k += 3) {
      const sIdx = rawToActive[triples[k]];
      const tIdx = rawToActive[triples[k + 1]];
      if (sIdx < 0 || tIdx < 0 || sIdx === tIdx) continue;
      const w = Math.max(1, triples[k + 2] | 0);
      const storedW = w > 65535 ? 65535 : w;
      const oPos = outCursor[sIdx]++;
      outTargets[oPos] = tIdx;
      outWeights[oPos] = storedW;
      const iPos = inCursor[tIdx]++;
      inTargets[iPos] = sIdx;
      inWeights[iPos] = storedW;
    }

    const nodeCountAll = Math.max(1, this.vaultNodeCount || rawCount);
    const spacing = count > 1000 ? 22 : count > 200 ? 34 : 58;
    const prevNodeCount = this.nodes.length;
    const prevEdgeCount = this.edgeCount;
    const unplaced = [];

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

      n._idx = i;
      n.groupKey = groupKey;
      n.visDegree = visDegree;
      n._baseRadius = baseRadius;
      n._labelScore = labelScore;

      const prev = prevPositions.get(n.id);
      const rawIdx = candidateRawIdx[i];
      if (prev) {
        n.x = prev.x;
        n.y = prev.y;
        n.vx = prev.vx;
        n.vy = prev.vy;
      } else if (localFocusNorm && normalizeNodeId(n.id) === localFocusNorm) {
        n.x = 0;
        n.y = 0;
        n.vx = 0;
        n.vy = 0;
      } else if (!localFocusNorm && this._rawPositions.length >= rawIdx * 2 + 2) {
        n.x = this._rawPositions[rawIdx * 2];
        n.y = this._rawPositions[rawIdx * 2 + 1];
        n.vx = 0;
        n.vy = 0;
      } else {
        n.x = 0;
        n.y = 0;
        n.vx = 0;
        n.vy = 0;
        unplaced.push(n);
      }
    }

    if (this.clusterMode) {
      this.computeCommunityAnchors(candidateNodes, spacing);
    } else {
      this.communityAnchors.clear();
    }

    // Place newly added nodes along a compact phyllotaxis spiral (per galaxy in Clusters mode)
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
          const angle = idx * 2.399963229728653;
          const r = spacing * Math.sqrt(idx + 0.5);
          node.x = Math.cos(angle) * r;
          node.y = Math.sin(angle) * r;
        }
      }
    }

    this.nodes = candidateNodes;
    this.nodesByPriority = candidateNodes.slice().sort((a, b) => b._labelScore - a._labelScore);
    this.rawToActiveIdx = rawToActive;
    this.outOffsets = outOffsets;
    this.outTargets = outTargets;
    this.outWeights = outWeights;
    this.inOffsets = inOffsets;
    this.inTargets = inTargets;
    this.inWeights = inWeights;

    this.nodeMap = new Map();
    for (let i = 0; i < count; i++) {
      this.nodeMap.set(candidateNodes[i].id, candidateNodes[i]);
    }

    // 2-pass CSR edge deduplication without allocating a multi-hundred-thousand entry JS Map.
    const seenStamp = new Int32Array(count);
    const seenEdgeIdx = new Int32Array(count);
    let stamp = 0;
    let uniqueEdgeCount = 0;
    for (let u = 0; u < count; u++) {
      stamp++;
      for (let k = outOffsets[u]; k < outOffsets[u + 1]; k++) {
        const v = outTargets[k];
        if (v > u && seenStamp[v] !== stamp) {
          seenStamp[v] = stamp;
          uniqueEdgeCount++;
        }
      }
      for (let k = inOffsets[u]; k < inOffsets[u + 1]; k++) {
        const v = inTargets[k];
        if (v > u && seenStamp[v] !== stamp) {
          seenStamp[v] = stamp;
          uniqueEdgeCount++;
        }
      }
    }

    const edgeSrc = new Int32Array(uniqueEdgeCount);
    const edgeDst = new Int32Array(uniqueEdgeCount);
    const edgeFwdW = new Uint16Array(uniqueEdgeCount);
    const edgeBwdW = new Uint16Array(uniqueEdgeCount);
    const edgeFlags = new Uint8Array(uniqueEdgeCount);

    seenStamp.fill(0);
    stamp = 0;
    let deIdx = 0;
    for (let u = 0; u < count; u++) {
      stamp++;
      for (let k = outOffsets[u]; k < outOffsets[u + 1]; k++) {
        const v = outTargets[k];
        if (v <= u) continue;
        const storedW = outWeights[k];
        if (seenStamp[v] !== stamp) {
          seenStamp[v] = stamp;
          seenEdgeIdx[v] = deIdx;
          edgeSrc[deIdx] = u;
          edgeDst[deIdx] = v;
          edgeFwdW[deIdx] = storedW;
          deIdx++;
        } else {
          const eIdx = seenEdgeIdx[v];
          const sum = edgeFwdW[eIdx] + storedW;
          edgeFwdW[eIdx] = sum > 65535 ? 65535 : sum;
        }
      }
      for (let k = inOffsets[u]; k < inOffsets[u + 1]; k++) {
        const v = inTargets[k];
        if (v <= u) continue;
        const storedW = inWeights[k];
        if (seenStamp[v] !== stamp) {
          seenStamp[v] = stamp;
          seenEdgeIdx[v] = deIdx;
          edgeSrc[deIdx] = v;
          edgeDst[deIdx] = u;
          edgeFwdW[deIdx] = storedW;
          deIdx++;
        } else {
          const eIdx = seenEdgeIdx[v];
          if (edgeSrc[eIdx] === v) {
            const sum = edgeFwdW[eIdx] + storedW;
            edgeFwdW[eIdx] = sum > 65535 ? 65535 : sum;
          } else {
            const sum = edgeBwdW[eIdx] + storedW;
            edgeBwdW[eIdx] = sum > 65535 ? 65535 : sum;
            edgeFlags[eIdx] |= 8;
          }
        }
      }
    }

    this.edgeSrc = edgeSrc;
    this.edgeDst = edgeDst;
    this.edgeFwdW = edgeFwdW;
    this.edgeBwdW = edgeBwdW;
    this.edgeFlags = edgeFlags;
    this.edgeCount = uniqueEdgeCount;
    this.edgeSpringK = null;
    this.edgeTargetLen = null;
    this.edgeBias = null;
    this._physicsEdgesReady = false;

    const skipSharedAnalysis = activeEdgeCount > 4000;
    const neighborScratch = skipSharedAnalysis ? null : new Set();
    const seenDst = skipSharedAnalysis ? null : new Set();

    const edgeN = this.edgeCount;
    for (let i = 0; i < edgeN; i++) {
      const sIdx = edgeSrc[i];
      const tIdx = edgeDst[i];
      const srcNode = candidateNodes[sIdx];
      const dstNode = candidateNodes[tIdx];
      const degS = Math.max(1, srcNode.visDegree || 1);
      const degT = Math.max(1, dstNode.visDegree || 1);
      const bidirectional = (edgeFlags[i] & 8) !== 0;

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
        seenDst.clear();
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

      const totalWeight = edgeFwdW[i] + edgeBwdW[i];
      const tieScore = totalWeight + (bidirectional ? 1.5 : 0) + Math.min(2, shared * 0.45);
      const sameTopicCluster =
        this.clusterMode &&
        srcNode.groupKey === dstNode.groupKey &&
        srcNode.groupKey.startsWith("topic:");
      const crossCommunity = this.clusterMode && !sameTopicCluster;
      let flags = bidirectional ? 8 : 0;
      if (crossCommunity) flags |= 4;
      if (tieScore >= 4.0) flags |= 2;
      else if (tieScore >= 2.5) flags |= 1;
      edgeFlags[i] = flags;
    }

    this._glEdgesDirty = true;
    this._glNodesDirty = true;
    this._glPosDirty = true;
    this._spatialGridDirty = true;

    if (this.selectedNodeId && !this.findNodeById(this.selectedNodeId)) {
      this.selectedNodeId = null;
    }

    this.computeCurrentRelevance();

    const truncSuffix =
      this.localMode && this.localTruncated
        ? ` (Showing ${this.localShownNeighbors} of ${this.localTotalNeighbors.toLocaleString()})`
        : "";
    const statsText = `${this.nodes.length} ${this.nodes.length === 1 ? "note" : "notes"} · ${this.edgeCount} ${this.edgeCount === 1 ? "link" : "links"}${truncSuffix}`;
    if (this.statsEl) this.statsEl.textContent = statsText;
    if (typeof this.updateSideStats === "function") {
      this.updateSideStats(this.nodes.length, statsText);
    } else if (this.sideStatsEl) {
      this.sideStatsEl.textContent = `${this.nodes.length} ${this.nodes.length === 1 ? "note" : "notes"}`;
      this.sideStatsEl.title = statsText;
    }
    this.renderLegend();
    this.renderInspector();
    this.renderSideFooter();

    const usedRustLayout =
      !localFocusNorm &&
      this._rawPositions.length >= rawCount * 2 &&
      (resetPositions || prevPositions.size === 0);
    if (usedRustLayout && count > 1500) {
      this.energy = 0;
      if (this.isOpen) {
        this.fitToView(false);
        this._hasFramedView = true;
        this.scheduleDraw();
      } else {
        this._hasFramedView = false;
      }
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
        const maxWarmupSteps = count <= 60 ? 80 : 40;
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
    if (topologyChanged && this.nodes.length <= 1500) {
      this.wakeSimulation(0.10);
    } else {
      this.scheduleDraw();
    }
  },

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
      // Initial phyllotaxis spiral already spaced nodes; run O(N + E) springs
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
  },

  clearDisplayEdges() {
    this.edgeCount = 0;
    this.edgeSrc = new Int32Array(0);
    this.edgeDst = new Int32Array(0);
    this.edgeFwdW = new Uint16Array(0);
    this.edgeBwdW = new Uint16Array(0);
    this.edgeSpringK = null;
    this.edgeTargetLen = null;
    this.edgeBias = null;
    this.edgeFlags = new Uint8Array(0);
    this._physicsEdgesReady = false;
  },

  ensurePhysicsEdgeParams() {
    const edgeN = this.edgeCount;
    if (this._physicsEdgesReady && this.edgeSpringK && this.edgeSpringK.length >= edgeN) {
      return;
    }
    const count = this.nodes.length;
    const baseSpringRate = count > 500 ? 0.35 : 0.28;
    const edgeSpringK = new Float32Array(edgeN);
    const edgeTargetLen = new Float32Array(edgeN);
    const edgeBias = new Float32Array(edgeN);

    for (let i = 0; i < edgeN; i++) {
      const srcNode = this.nodes[this.edgeSrc[i]];
      const dstNode = this.nodes[this.edgeDst[i]];
      const degS = Math.max(1, srcNode?.visDegree || 1);
      const degT = Math.max(1, dstNode?.visDegree || 1);
      const flags = this.edgeFlags[i];
      const bidirectional = (flags & 8) !== 0;
      const crossCommunity = (flags & 4) !== 0;
      const totalWeight = this.edgeFwdW[i] + this.edgeBwdW[i];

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
      const baseTargetLen =
        count > 1000
          ? Math.max(36, 62 - Math.min(20, Math.log2(Math.max(1, totalWeight)) * 10))
          : Math.max(96, 155 + Math.min(60, (degS + degT) * 2.5) - weightPull);

      edgeBias[i] = bias;
      edgeTargetLen[i] = crossCommunity ? baseTargetLen * 1.65 : baseTargetLen;
      edgeSpringK[i] = Math.min(
        0.45,
        baseSpringRate * degNorm * wMult * (crossCommunity ? 0.28 : 1.0)
      );
    }

    this.edgeSpringK = edgeSpringK;
    this.edgeTargetLen = edgeTargetLen;
    this.edgeBias = edgeBias;
    this._physicsEdgesReady = true;
  },

  applySpringAndIntegrate(alpha, damping, nLen, alphaOverride) {
    const nodes = this.nodes;
    const n = this.edgeCount;
    if (n > 0) {
      this.ensurePhysicsEdgeParams();
    }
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
  },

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
  },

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
  },
};
