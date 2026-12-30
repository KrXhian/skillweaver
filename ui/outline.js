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
import { extractBlocksMetrics } from "./metrics.js";

export function stripMarkdownForOutline(text) {
  return String(text || "")
    .replace(/\u200B/g, "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<span\b[^>]*>([\s\S]*?)<\/span>/gi, "$1")
    .replace(/\s+\^[A-Za-z0-9-]+$/g, "")
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, "$2")
    .replace(/\[\[([^\]\n]+)\]\]/g, (_, inner) => {
      const clean = inner.split("#")[0].split("/").pop() || inner;
      return clean;
    })
    .replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_MINIMAP_TICKS = 42;

/**
 * Extracts visible outline headings synced with Skillweaver's heading fold hierarchy.
 */
export function extractOutlineEntries(blocks = [], collapsedIds = null) {
  const list = Array.isArray(blocks) ? blocks : [];
  const entries = [];
  const stack = []; // { id, level, collapsed }

  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    if (!b || b.type !== "heading") continue;

    const level = Math.min(6, Math.max(1, Number(b.level) || 1));
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }

    const hiddenByParent = stack.some((anc) => anc.collapsed);
    const depth = Math.min(4, stack.length);
    const isCollapsed = Boolean(collapsedIds && collapsedIds.has(b.id));

    let hasChildren = false;
    for (let j = i + 1; j < list.length; j++) {
      const sub = list[j];
      if (!sub) continue;
      if (sub.type === "heading" && (Math.min(6, Math.max(1, Number(sub.level) || 1))) <= level) {
        break;
      }
      hasChildren = true;
      break;
    }

    entries.push({
      idx: i,
      id: b.id,
      level,
      depth,
      text: stripMarkdownForOutline(b.content || "") || "Untitled section",
      collapsed: isCollapsed,
      hasChildren,
      hiddenByParent,
    });

    stack.push({ id: b.id, level, collapsed: isCollapsed });
  }

  return entries;
}

const OUTLINE_TICK_WIDTHS_PX = [22, 18, 14, 10, 7];

export function getTickWidthPx(depth) {
  const idx = Math.min(OUTLINE_TICK_WIDTHS_PX.length - 1, Math.max(0, Number(depth) || 0));
  return OUTLINE_TICK_WIDTHS_PX[idx];
}

/**
 * Left-edge document outline minimap tick rail + hover popover, plus docked outline drawer.
 */
export class DocOutline {
  constructor(
    { toggleBtn = null, minimapEl = null, ticksEl = null, popoverEl = null, panelEl, resizerEl, scrollEl, blocksContainerEl },
    callbacks = {}
  ) {
    this.toggleBtn = toggleBtn;
    this.minimapEl = minimapEl;
    this.ticksEl = ticksEl;
    this.popoverEl = popoverEl;
    this.panelEl = panelEl;
    this.resizerEl = resizerEl;
    this.scrollEl = scrollEl;
    this.blocksContainerEl = blocksContainerEl;

    this.getBlocks = callbacks.getBlocks || (() => []);
    this.getCollapsedIds = callbacks.getCollapsedIds || (() => new Set());
    this.getCachedMetrics = callbacks.getCachedMetrics || null;
    this.getTopVisibleBlockIndex = callbacks.getTopVisibleBlockIndex || null;
    this.onJumpToBlock = callbacks.onJumpToBlock || (() => {});
    this.onToggleHeadingCollapse = callbacks.onToggleHeadingCollapse || (() => {});
    this.onResizeEnd = callbacks.onResizeEnd || (() => {});
    this.width = 236;

    this.initResizer();

    this.visible = false;
    this.isPanelOpen = false;
    this.popoverOpen = false;
    this._popoverDirty = true;
    this._cachedMetaText = "";
    this.entries = [];
    this.visibleEntries = [];
    this.activeHeadingId = null;
    this._scrollRaf = null;
    this._refreshTimer = null;
    this._closePopoverTimer = null;
    this._headingOffsets = null;
    this._headingOffsetsDirty = true;
    this._resizeObserver = null;
    if (typeof ResizeObserver === "function" && this.blocksContainerEl) {
      this._resizeObserver = new ResizeObserver(() => this.invalidateOffsets());
      this._resizeObserver.observe(this.blocksContainerEl);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", () => this.invalidateOffsets(), { passive: true });
    }

    this.bindOutlineListHandlers(this.ticksEl, { closePopoverOnJump: false });
    this.bindOutlineListHandlers(this.popoverEl, { closePopoverOnJump: false });
    this.bindOutlineListHandlers(this.panelEl, { closePopoverOnJump: false });

    this.toggleBtn?.addEventListener("click", () => this.toggle());
    this.ticksEl?.addEventListener("mouseenter", () => {
      this._ticksHovered = true;
    });
    this.ticksEl?.addEventListener("mouseleave", () => {
      this._ticksHovered = false;
    });
    this.minimapEl?.addEventListener("mouseenter", () => this.openPopover());
    this.minimapEl?.addEventListener("mouseleave", () => this.scheduleClosePopover());
    this.minimapEl?.addEventListener("focusin", () => this.openPopover());
    this.minimapEl?.addEventListener("focusout", (e) => {
      if (!this.minimapEl?.contains(e.relatedTarget)) {
        this.scheduleClosePopover(80);
      }
    });
    this.minimapEl?.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.popoverOpen) {
        e.preventDefault();
        this.closePopoverImmediate();
      }
    });
    this.scrollEl?.addEventListener(
      "scroll",
      () => {
        if (this.visible) {
          this.scheduleActiveUpdate();
        }
      },
      { passive: true }
    );
  }

  openPopover() {
    clearTimeout(this._closePopoverTimer);
    this._closePopoverTimer = null;
    if (!this.visible || this.isPanelOpen || !this.visibleEntries.length || !this.popoverEl) {
      return;
    }
    if (this._popoverDirty) {
      this.renderPopoverContent();
    }
    this.popoverOpen = true;
    this.popoverEl.hidden = false;
  }

  scheduleClosePopover(delayMs = 140) {
    clearTimeout(this._closePopoverTimer);
    this._closePopoverTimer = setTimeout(() => {
      this._closePopoverTimer = null;
      this.closePopoverImmediate();
    }, delayMs);
  }

  closePopoverImmediate() {
    clearTimeout(this._closePopoverTimer);
    this._closePopoverTimer = null;
    this.popoverOpen = false;
    if (this.popoverEl) {
      this.popoverEl.hidden = true;
    }
  }

  toggle(forceState = null) {
    this.isPanelOpen = forceState === null ? !this.isPanelOpen : Boolean(forceState);
    if (!this.isPanelOpen) {
      clearTimeout(this._refreshTimer);
    } else {
      this.closePopoverImmediate();
    }
    this.syncVisibility();
    if (this.visible) {
      this.refresh();
    }
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    if (!this.visible) {
      clearTimeout(this._refreshTimer);
      this.closePopoverImmediate();
    }
    this.syncVisibility();
    if (this.visible) {
      this.refresh();
    }
  }

  setWidth(width) {
    const clamped = Math.min(480, Math.max(180, Math.round(Number(width) || 236)));
    this.width = clamped;
    if (this.panelEl) this.panelEl.style.width = `${clamped}px`;
  }

  initResizer() {
    if (!this.resizerEl || !this.panelEl) return;
    let dragging = false;
    let startX = 0;
    let startWidth = this.width;

    this.resizerEl.addEventListener("mousedown", (e) => {
      if (this.panelEl.hidden) return;
      dragging = true;
      startX = e.clientX;
      startWidth = this.panelEl.getBoundingClientRect().width;
      this.resizerEl.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      this.setWidth(startWidth + (e.clientX - startX));
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      this.resizerEl.classList.remove("dragging");
      document.body.style.cursor = "";
      this.onResizeEnd(this.width);
    });
  }

  syncVisibility() {
    const showPanel = this.visible && this.isPanelOpen;
    const showMinimap = this.visible && !this.isPanelOpen && this.visibleEntries.length > 0;
    if (!this.visible) {
      if (this.toggleBtn) this.toggleBtn.hidden = true;
      if (this.minimapEl) this.minimapEl.hidden = true;
      if (this.popoverEl) this.popoverEl.hidden = true;
      if (this.panelEl) this.panelEl.hidden = true;
      if (this.resizerEl) this.resizerEl.hidden = true;
      return;
    }
    if (this.toggleBtn) this.toggleBtn.hidden = this.isPanelOpen;
    if (this.panelEl) this.panelEl.hidden = !showPanel;
    if (this.resizerEl) this.resizerEl.hidden = !showPanel;
    if (this.minimapEl) this.minimapEl.hidden = !showMinimap;
    if (!showMinimap) {
      this.closePopoverImmediate();
    }
  }

  scheduleRefresh(delayMs = 180, meta = null) {
    if (!this.visible) return;
    if (meta && !meta.structural && !meta.headingChanged) {
      // Ordinary non-heading text edits only update footer metrics when visible, without rebuilding outline DOM.
      return;
    }
    clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this.refresh();
    }, delayMs);
  }

  renderOutlineListHtml(indentStepPx = 14) {
    if (!this.visibleEntries.length) {
      return '<div class="doc-outline-empty">No headings yet. Type <code># Title</code> to add sections.</div>';
    }
    return this.visibleEntries
      .map((h) => {
        const isActive = h.id === this.activeHeadingId;
        const chevHtml = h.hasChildren
          ? `<button type="button" class="doc-outline-chev${h.collapsed ? " collapsed" : ""}" data-outline-fold="${escapeHtml(
              h.id
            )}" title="${h.collapsed ? "Expand section" : "Collapse section"}" aria-label="${
              h.collapsed ? "Expand section" : "Collapse section"
            }"><svg viewBox="0 0 12 12" fill="currentColor"><path d="M2.5 4L6 8L9.5 4z"/></svg></button>`
          : '<span class="doc-outline-chev-spacer" aria-hidden="true"></span>';

        return `
          <div class="doc-outline-row${isActive ? " active" : ""}" data-outline-id="${escapeHtml(
            h.id
          )}" data-depth="${h.depth}" data-indent-step="${indentStepPx}">
            ${chevHtml}
            <button type="button" class="doc-outline-item" data-outline-jump="${h.idx}" title="${escapeHtml(
              h.text
            )}">
              <span class="doc-outline-item-dot" aria-hidden="true"></span>
              <span class="doc-outline-item-text">${escapeHtml(h.text)}</span>
            </button>
          </div>
        `;
      })
      .join("");
  }

  bindOutlineListHandlers(rootEl, { closePopoverOnJump = false } = {}) {
    if (!rootEl) return;

    rootEl.addEventListener("click", (e) => {
      const pinBtn = e.target.closest?.("[data-outline-pin]");
      if (pinBtn) {
        e.stopPropagation();
        this.toggle(true);
        return;
      }
      const closeBtn = e.target.closest?.("[data-outline-close]");
      if (closeBtn) {
        this.toggle(false);
        return;
      }
      const foldBtn = e.target.closest?.("[data-outline-fold]");
      if (foldBtn) {
        e.stopPropagation();
        const blockId = foldBtn.dataset.outlineFold;
        if (blockId) this.onToggleHeadingCollapse(blockId);
        return;
      }
      const jumpBtn = e.target.closest?.("[data-outline-jump]");
      if (jumpBtn) {
        const idx = Number(jumpBtn.dataset.outlineJump);
        const targetEl = jumpBtn.closest?.("[data-outline-id]") || jumpBtn;
        if (targetEl?.dataset?.outlineId) {
          this.activeHeadingId = targetEl.dataset.outlineId;
          this.syncActiveClasses();
        }
        if (Number.isFinite(idx)) {
          this.onJumpToBlock(idx);
        }
        if (closePopoverOnJump) {
          this.closePopoverImmediate();
        }
      }
    });
  }

  renderPopoverContent() {
    if (!this.popoverEl) return;
    const listHtml = this.renderOutlineListHtml(12);
    this.popoverEl.innerHTML = `
      <div class="doc-outline-header">
        <div class="doc-outline-header-left">
          <span class="doc-outline-label">OUTLINE</span>
          <span class="doc-outline-count">${this.entries.length}</span>
        </div>
        <button type="button" class="doc-outline-pin-btn" data-outline-pin="1" title="Pin Outline Panel (Ctrl+Shift+O)" aria-label="Pin Outline Panel">
          <svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35">
            <rect x="2" y="2.5" width="12" height="11" rx="1.5"/>
            <path d="M6 2.5v11"/>
          </svg>
        </button>
      </div>
      <div class="doc-outline-list">${listHtml}</div>
      <div class="doc-outline-footer">${escapeHtml(this._cachedMetaText)}</div>
    `;
    this._popoverDirty = false;
  }

  refresh() {
    if (!this.visible) return;

    const blocks = this.getBlocks();
    const collapsedIds = this.getCollapsedIds();
    this.entries = extractOutlineEntries(blocks, collapsedIds);
    this.visibleEntries = this.entries.filter((e) => !e.hiddenByParent);

    const metrics = this.getCachedMetrics?.() || extractBlocksMetrics(blocks);
    const metaText =
      metrics.tokens > 0
        ? `${metrics.words.toLocaleString()} words · ~${metrics.tokens.toLocaleString()} tok · ${metrics.readMins} min`
        : `${metrics.words.toLocaleString()} words`;
    this._cachedMetaText = metaText;

    this.syncVisibility();

    if (this.ticksEl) {
      this._sampledBuckets = null;
      const total = this.visibleEntries.length;
      if (total > MAX_MINIMAP_TICKS) {
        const buckets = [];
        for (let b = 0; b < MAX_MINIMAP_TICKS; b++) {
          const startIdx = Math.floor((b * total) / MAX_MINIMAP_TICKS);
          const nextStart = Math.floor(((b + 1) * total) / MAX_MINIMAP_TICKS);
          const endIdx = Math.max(startIdx, nextStart - 1);
          const sampleIdx =
            b === MAX_MINIMAP_TICKS - 1
              ? total - 1
              : b === 0
                ? 0
                : Math.floor((startIdx + endIdx) / 2);
          buckets.push({ entry: this.visibleEntries[sampleIdx], startIdx, endIdx });
        }
        this._sampledBuckets = buckets;
        this.ticksEl.innerHTML = buckets
          .map((bucket, bIdx) => {
            const h = bucket.entry;
            return `<button type="button" class="doc-outline-tick" data-bucket-idx="${bIdx}" data-outline-id="${escapeHtml(
              h.id
            )}" data-outline-jump="${h.idx}" data-depth="${h.depth}" title="${escapeHtml(
              h.text
            )}" aria-label="${escapeHtml(h.text)}"><span class="doc-outline-tick-bar"></span></button>`;
          })
          .join("");
      } else {
        this.ticksEl.innerHTML = this.visibleEntries
          .map((h) => {
            const isActive = h.id === this.activeHeadingId;
            return `<button type="button" class="doc-outline-tick${isActive ? " active" : ""}" data-outline-id="${escapeHtml(
              h.id
            )}" data-outline-jump="${h.idx}" data-depth="${h.depth}" title="${escapeHtml(
              h.text
            )}" aria-label="${escapeHtml(h.text)}"><span class="doc-outline-tick-bar"></span></button>`;
          })
          .join("");
      }
    }

    this._popoverDirty = true;
    this.invalidateOffsets();
    if (this.popoverEl && this.popoverOpen) {
      this.renderPopoverContent();
    }

    if (this.panelEl && this.isPanelOpen) {
      const listHtml = this.renderOutlineListHtml(14);
      this.panelEl.innerHTML = `
        <div class="doc-outline-header">
          <div class="doc-outline-header-left">
            <button type="button" class="doc-outline-collapse-btn" data-outline-close="1" title="Collapse Outline to Minimap (Ctrl+Shift+O)" aria-label="Collapse Outline to Minimap">
              <svg class="icon" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
                <circle cx="3.5" cy="5" r="1" fill="currentColor" stroke="none"/>
                <path d="M7 5h8"/>
                <path d="M7 9h7"/>
                <path d="M7 13h5.5"/>
              </svg>
            </button>
            <span class="doc-outline-label">OUTLINE</span>
            <span class="doc-outline-count">${this.entries.length}</span>
          </div>
        </div>
        <div class="doc-outline-list">${listHtml}</div>
        <div class="doc-outline-footer">${escapeHtml(metaText)}</div>
      `;
    }

    this.updateActiveSection();
  }

  scheduleActiveUpdate() {
    if (this._scrollRaf) return;
    this._scrollRaf = requestAnimationFrame(() => {
      this._scrollRaf = null;
      this.updateActiveSection();
    });
  }

  invalidateOffsets() {
    this._headingOffsetsDirty = true;
    this._headingOffsets = null;
  }

  _ensureHeadingOffsets() {
    if (!this._headingOffsetsDirty && Array.isArray(this._headingOffsets)) {
      return this._headingOffsets;
    }
    this._headingOffsetsDirty = false;
    if (!this.scrollEl || !this.blocksContainerEl || !this.visibleEntries.length) {
      this._headingOffsets = [];
      return this._headingOffsets;
    }
    const scrollRect = this.scrollEl.getBoundingClientRect();
    const baseScrollTop = this.scrollEl.scrollTop || 0;
    const offsets = [];
    for (let i = 0; i < this.visibleEntries.length; i++) {
      const entry = this.visibleEntries[i];
      const row = this.blocksContainerEl.querySelector(`.block-row[data-id="${CSS.escape(entry.id)}"]`);
      if (!row) continue;
      const top = row.getBoundingClientRect().top - scrollRect.top + baseScrollTop;
      offsets.push({ id: entry.id, top });
    }
    this._headingOffsets = offsets;
    return offsets;
  }

  updateActiveSection() {
    if (!this.visible || !this.visibleEntries.length) return;
    if (!this.scrollEl || !this.blocksContainerEl) return;

    let bestId = this.visibleEntries[0]?.id || null;
    if (this.getTopVisibleBlockIndex) {
      const topIdx = this.getTopVisibleBlockIndex();
      if (Number.isFinite(topIdx) && topIdx >= 0) {
        let lo = 0;
        let hi = this.visibleEntries.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (this.visibleEntries[mid].idx <= topIdx) {
            bestId = this.visibleEntries[mid].id;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (bestId !== this.activeHeadingId) {
          this.activeHeadingId = bestId;
          this.syncActiveClasses();
        }
        return;
      }
    }

    const offsets = this._ensureHeadingOffsets();
    if (!offsets.length) return;
    const targetTop = (this.scrollEl.scrollTop || 0) + 96;
    bestId = offsets[0].id;
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid].top <= targetTop) {
        bestId = offsets[mid].id;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestId !== this.activeHeadingId) {
      this.activeHeadingId = bestId;
      this.syncActiveClasses();
    }
  }

  syncActiveClasses() {
    for (const root of [this.panelEl, this.popoverEl]) {
      root?.querySelectorAll("[data-outline-id]").forEach((row) => {
        row.classList.toggle("active", row.dataset.outlineId === this.activeHeadingId);
      });
    }
    if (!this.ticksEl) return;
    if (Array.isArray(this._sampledBuckets) && this._sampledBuckets.length > 0) {
      const activeEntryIdx = this.visibleEntries.findIndex((e) => e.id === this.activeHeadingId);
      let activeBucketIdx = -1;
      if (activeEntryIdx >= 0) {
        activeBucketIdx = this._sampledBuckets.findIndex(
          (b) => activeEntryIdx >= b.startIdx && activeEntryIdx <= b.endIdx
        );
      }
      this.ticksEl.querySelectorAll("[data-bucket-idx]").forEach((tick) => {
        tick.classList.toggle("active", Number(tick.dataset.bucketIdx) === activeBucketIdx);
      });
      return;
    }
    let activeTick = null;
    this.ticksEl.querySelectorAll("[data-outline-id]").forEach((tick) => {
      const isAct = tick.dataset.outlineId === this.activeHeadingId;
      tick.classList.toggle("active", isAct);
      if (isAct) activeTick = tick;
    });
    if (activeTick && !this._ticksHovered && typeof activeTick.scrollIntoView === "function") {
      activeTick.scrollIntoView({ block: "nearest" });
    }
  }
}
