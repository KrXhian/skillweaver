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


export const FOLDER_PALETTE_MORNING = [
  "#2474a6", // Pond Blue
  "#4f9142", // Lily Leaf
  "#e06187", // Lotus Pink
  "#b38214", // Sun Gold
  "#3d8fa3", // Shallow Teal
  "#7b6bb8", // Iris
  "#cb6a35", // Terracotta
  "#2f8f78", // Reed Green
  "#b85c8f", // Dusk Rose
  "#4c7ecf", // Sky
  "#738529", // Moss
  "#c9646b", // Coral
];

export const FOLDER_PALETTE_AFTERNOON = [
  "#c95b32", // Sunlit Terracotta
  "#3d7d8a", // Cool Teal
  "#639a4b", // Meadow Green
  "#b37a12", // Apricot Gold
  "#b8526a", // Lotus Coral
  "#546e8f", // Slate Blue
  "#8c7a3e", // Warm Reed
  "#3d8b7d", // Deep Pond
  "#c7764b", // Peach Clay
  "#6d5f94", // Dusk Plum
  "#4e8f65", // Sage
  "#b54842", // Brick
];

export const FOLDER_PALETTE_NIGHT = [
  "#68bbe3", // Moonlit Blue
  "#58b8a4", // Pond Teal
  "#d9a7c7", // Moon Lotus
  "#f2cf7e", // Firefly Gold
  "#7ea8e8", // Starlight
  "#7dc48d", // Night Moss
  "#d9918b", // Soft Coral
  "#a995de", // Twilight Violet
  "#68c7d4", // Mist Cyan
  "#e6b67c", // Amber Lantern
  "#8ca3b8", // Silver Slate
  "#c98ab0", // Orchid
];

export const FOLDER_PALETTE_DARK = FOLDER_PALETTE_NIGHT;

export const FOLDER_PALETTE_LIGHT = FOLDER_PALETTE_MORNING;

export function topLevelFolder(folder) {
  const trimmed = String(folder || "").trim();
  if (!trimmed) return "";
  return trimmed.split("/")[0] || "";
}

export function normalizeNodeId(id) {
  return String(id || "")
    .replace(/\\/g, "/")
    .trim()
    .toLowerCase();
}

export function orderedPairKey(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

export function roundRectPath(ctx, x, y, w, h, r) {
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

export function rectsOverlap(a, b, padX = 5, padY = 4) {
  return !(
    a.x + a.w + padX < b.x ||
    b.x + b.w + padX < a.x ||
    a.y + a.h + padY < b.y ||
    b.y + b.h + padY < a.y
  );
}

export function rectHitsCircle(rect, cx, cy, r) {
  const nearX = cx < rect.x ? rect.x : cx > rect.x + rect.w ? rect.x + rect.w : cx;
  const nearY = cy < rect.y ? rect.y : cy > rect.y + rect.h ? rect.y + rect.h : cy;
  const dx = cx - nearX;
  const dy = cy - nearY;
  return dx * dx + dy * dy < r * r;
}

export function formatTokens(n) {
  const val = Number(n) || 0;
  if (val >= 1000) return `~${(val / 1000).toFixed(1)}k`;
  return `~${val}`;
}

export function formatPageRankBadge(pagerank, totalNodes) {
  if (typeof pagerank !== "number" || pagerank <= 0) return "";
  if ((totalNodes || 0) >= 100) {
    const mult = pagerank * totalNodes;
    return `PR ${mult >= 10 ? mult.toFixed(0) : mult.toFixed(1)}×`;
  }
  return `PR ${(pagerank * 100).toFixed(1)}%`;
}

export function parseColorRgb(color) {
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

export function colorWithAlpha(color, alpha) {
  const { r, g, b } = parseColorRgb(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function blendColors(baseColor, tintColor, weight) {
  const t = Math.min(1, Math.max(0, Number(weight) || 0));
  const a = parseColorRgb(baseColor);
  const b = parseColorRgb(tintColor);
  const r = Math.round(a.r + (b.r - a.r) * t);
  const g = Math.round(a.g + (b.g - a.g) * t);
  const bl = Math.round(a.b + (b.b - a.b) * t);
  return `rgb(${r}, ${g}, ${bl})`;
}

export const MAX_QT_DEPTH = 24;

/**
 * Spatial quadtree for O(N log N) Barnes-Hut force-directed repulsion on large vaults.
 */
export class QuadTreeNode {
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

export function parseSwg1Buffer(buf) {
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

  header.edge_triples = new Int32Array(buf.slice(off, off + edgeBytes));
  header.positions = new Float32Array(buf.slice(off + edgeBytes, off + edgeBytes + posBytes));
  return header;
}
