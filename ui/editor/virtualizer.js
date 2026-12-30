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

export const VIRTUALIZE_THRESHOLD = 150;
export const HEIGHT_SCALE = 16;
export const DEFAULT_ROW_HEIGHT = 34;
export const OVERSCAN_PX = 600;
export const HYSTERESIS_MARGIN_PX = 450;
const INT32_PROMOTE_LIMIT = 1500000000;

export function estimateBlockHeight(block, containerWidth = 760) {
  if (!block) return DEFAULT_ROW_HEIGHT;
  const usableW = Math.max(180, (Number(containerWidth) || 760) - 64);
  const charsPerLine = Math.max(18, Math.floor(usableW / 7.8));
  switch (block.type) {
    case "heading": {
      const len = block.content?.length || 0;
      const lines = Math.max(1, Math.ceil(len / Math.max(14, Math.floor(charsPerLine * 0.72))));
      const base = 52 - Math.min(4, Number(block.level) || 1) * 4;
      return base + Math.max(0, lines - 1) * 28;
    }
    case "divider":
      return 28;
    case "image":
      return 248;
    case "code": {
      const lines = (block.content || "").split("\n").length;
      return Math.min(440, 68 + Math.min(16, lines) * 21);
    }
    case "math": {
      const lines = (block.content || "").split("\n").length;
      return Math.min(440, 56 + Math.min(16, lines) * 16);
    }
    case "table":
      return Math.min(660, 48 + (block.rows?.length || 2) * 35);
    case "frontmatter":
    case "raw_markdown":
      return 128;
    default: {
      const len = block.content?.length || 0;
      if (len <= charsPerLine) return DEFAULT_ROW_HEIGHT;
      const lines = Math.ceil(len / charsPerLine);
      return DEFAULT_ROW_HEIGHT + Math.min(30, lines - 1) * 23;
    }
  }
}

/**
 * Fixed-point Fenwick tree (SCALE=16 => 1/16 px resolution) for O(log N) prefix offsets and row lookups.
 * Uses 90,004 bytes across heights(4B), bit(4B) and flags(1B) at N=10,000, promoting bit to Float64 on overflow.
 */
export class HeightFenwick {
  constructor(n) {
    const count = Math.max(0, n | 0);
    this.n = count;
    this.heights = new Int32Array(count);
    this.bit = new Int32Array(count + 1);
    this.flags = new Uint8Array(count);
    this._totalScaled = 0;
  }

  get byteLength() {
    return this.heights.byteLength + this.bit.byteLength + this.flags.byteLength;
  }

  _promoteBitIfNeeded(delta) {
    if (
      this.bit instanceof Int32Array &&
      Math.abs(this._totalScaled + delta) > INT32_PROMOTE_LIMIT
    ) {
      this.bit = new Float64Array(this.bit);
    }
  }

  _bitAdd(idx1, delta) {
    if (!delta) return;
    this._promoteBitIfNeeded(delta);
    const n = this.n;
    const bit = this.bit;
    for (let i = idx1; i <= n; i += i & -i) {
      bit[i] += delta;
    }
  }

  build(heightsPx, visibleFlags = null) {
    const n = this.n;
    this.bit.fill(0);
    this._totalScaled = 0;
    let total = 0;
    for (let i = 0; i < n; i++) {
      const h = Math.max(HEIGHT_SCALE, Math.round((heightsPx[i] || DEFAULT_ROW_HEIGHT) * HEIGHT_SCALE));
      const vis = !visibleFlags || visibleFlags[i] ? 1 : 0;
      this.heights[i] = h;
      this.flags[i] = vis;
      if (vis) {
        total += h;
        this._promoteBitIfNeeded(total - this._totalScaled);
        this.bit[i + 1] = h;
      }
    }
    this._totalScaled = total;
    for (let i = 1; i <= n; i++) {
      const parent = i + (i & -i);
      if (parent <= n) {
        if (this.bit instanceof Int32Array && Math.abs(this.bit[parent] + this.bit[i]) > INT32_PROMOTE_LIMIT) {
          this.bit = new Float64Array(this.bit);
        }
        this.bit[parent] += this.bit[i];
      }
    }
  }

  getHeight(i) {
    if (i < 0 || i >= this.n || !(this.flags[i] & 1)) return 0;
    return this.heights[i] / HEIGHT_SCALE;
  }

  setHeight(i, px, measured = true) {
    if (i < 0 || i >= this.n) return false;
    const nextScaled = Math.max(HEIGHT_SCALE, Math.round(px * HEIGHT_SCALE));
    const vis = Boolean(this.flags[i] & 1);
    const prevScaled = this.heights[i];
    if (measured) this.flags[i] |= 2;
    if (nextScaled === prevScaled) return false;
    this.heights[i] = nextScaled;
    if (!vis) return false;
    const delta = nextScaled - prevScaled;
    this._bitAdd(i + 1, delta);
    this._totalScaled += delta;
    return true;
  }

  setVisible(i, isVisible) {
    if (i < 0 || i >= this.n) return false;
    const want = Boolean(isVisible);
    const cur = Boolean(this.flags[i] & 1);
    if (want === cur) return false;
    if (want) this.flags[i] |= 1;
    else this.flags[i] &= ~1;
    const delta = want ? this.heights[i] : -this.heights[i];
    this._bitAdd(i + 1, delta);
    this._totalScaled += delta;
    return true;
  }

  prefixSum(count) {
    let i = Math.max(0, Math.min(this.n, count | 0));
    let sum = 0;
    const bit = this.bit;
    while (i > 0) {
      sum += bit[i];
      i -= i & -i;
    }
    return sum / HEIGHT_SCALE;
  }

  totalHeight() {
    return this._totalScaled / HEIGHT_SCALE;
  }

  findRowAtOffset(yPx) {
    const n = this.n;
    if (n === 0 || this._totalScaled <= 0) return -1;
    const raw = Math.max(0, yPx) * HEIGHT_SCALE;
    if (raw >= this._totalScaled) return -1;
    let pos = 0;
    let acc = 0;
    let step = 1;
    while ((step << 1) <= n) step <<= 1;
    const bit = this.bit;
    while (step > 0) {
      const next = pos + step;
      if (next <= n && acc + bit[next] <= raw) {
        pos = next;
        acc += bit[next];
      }
      step >>= 1;
    }
    return pos < n ? pos : -1;
  }

  computeWindow(scrollTop, viewportHeight, overscanPx = OVERSCAN_PX, pinnedIndices = []) {
    const totalPx = this.totalHeight();
    if (this.n === 0 || this._totalScaled <= 0) {
      return {
        startIdx: 0,
        endIdx: -1,
        mountedIndices: [],
        topSpacerPx: 0,
        bottomSpacerPx: 0,
        gaps: [],
        totalPx: 0,
      };
    }
    const topY = Math.max(0, scrollTop - overscanPx);
    const botY = Math.max(topY + 1, scrollTop + Math.max(1, viewportHeight) + overscanPx);
    let startIdx = this.findRowAtOffset(topY);
    if (startIdx === -1) {
      startIdx = this.n - 1;
      while (startIdx > 0 && !(this.flags[startIdx] & 1)) startIdx -= 1;
    }
    let endIdx = this.findRowAtOffset(botY);
    if (endIdx === -1) endIdx = this.n - 1;

    const mounted = [];
    const seen = new Set();
    const pushVisible = (idx) => {
      if (idx >= 0 && idx < this.n && (this.flags[idx] & 1) && !seen.has(idx)) {
        seen.add(idx);
        mounted.push(idx);
      }
    };
    for (let i = startIdx; i <= endIdx; i++) pushVisible(i);
    for (const p of pinnedIndices) pushVisible(p);
    mounted.sort((a, b) => a - b);

    if (!mounted.length) {
      return {
        startIdx: 0,
        endIdx: -1,
        mountedIndices: [],
        topSpacerPx: 0,
        bottomSpacerPx: totalPx,
        gaps: [],
        totalPx,
      };
    }
    const topSpacerPx = this.prefixSum(mounted[0]);
    const bottomSpacerPx = Math.max(0, totalPx - this.prefixSum(mounted[mounted.length - 1] + 1));
    const gaps = [];
    for (let k = 1; k < mounted.length; k++) {
      const gapPx = this.prefixSum(mounted[k]) - this.prefixSum(mounted[k - 1] + 1);
      if (gapPx > 0.01) gaps.push({ beforeMountedPos: k, heightPx: gapPx });
    }
    return {
      startIdx,
      endIdx,
      mountedIndices: mounted,
      topSpacerPx,
      bottomSpacerPx,
      gaps,
      totalPx,
    };
  }
}
