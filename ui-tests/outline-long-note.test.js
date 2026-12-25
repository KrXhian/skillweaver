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

import assert from "node:assert/strict";
import test from "node:test";
import { DocOutline } from "../ui/outline.js";

test("F24: 1000-heading note samples minimap evenly and highlights top, middle, and end headings", () => {
  const blocks = Array.from({ length: 1000 }, (_, i) => ({
    id: `h-${i + 1}`,
    type: "heading",
    level: 2,
    content: `Section ${i + 1}`,
  }));

  const ticks = [];
  const ticksEl = {
    _html: "",
    set innerHTML(val) {
      this._html = val;
      ticks.length = 0;
      const re = /data-bucket-idx="(\d+)"/g;
      let m;
      while ((m = re.exec(val)) !== null) {
        const idx = m[1];
        const cls = {
          active: false,
          toggle(name, f) { if (name === "active") this.active = Boolean(f); },
        };
        ticks.push({ dataset: { bucketIdx: idx }, classList: cls });
      }
    },
    get innerHTML() { return this._html; },
    addEventListener() {},
    querySelectorAll(sel) {
      return sel === "[data-bucket-idx]" ? ticks : [];
    },
  };

  const ctrl = Object.create(DocOutline.prototype);
  ctrl.visible = true;
  ctrl.ticksEl = ticksEl;
  ctrl.panelEl = null;
  ctrl.popoverEl = null;
  ctrl.minimapEl = null;
  ctrl.scrollEl = null;
  ctrl.blocksContainerEl = null;
  ctrl.getBlocks = () => blocks;
  ctrl.getCollapsedIds = () => new Set();
  ctrl.getCachedMetrics = () => ({ words: 1000, tokens: 0, readMins: 5 });
  ctrl.syncVisibility = () => {};
  ctrl.updateActiveSection = () => {};

  ctrl.refresh();
  assert.equal(ticks.length, 42);

  // Heading 1 lights up first tick
  ctrl.activeHeadingId = "h-1";
  ctrl.syncActiveClasses();
  assert.equal(ticks[0].classList.active, true);
  assert.equal(ticks[41].classList.active, false);

  // Heading 506 lights up a middle tick
  ctrl.activeHeadingId = "h-506";
  ctrl.syncActiveClasses();
  const midIdx = ticks.findIndex((t) => t.classList.active);
  assert.ok(midIdx > 15 && midIdx < 28, `expected middle tick, got ${midIdx}`);

  // Heading 1000 lights up last tick
  ctrl.activeHeadingId = "h-1000";
  ctrl.syncActiveClasses();
  assert.equal(ticks[41].classList.active, true);
});
