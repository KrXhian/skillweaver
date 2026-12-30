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

const SCROLL_HIDE_DELAY_MS = 850;
const EDGE_HOVER_PX = 14;
const SCROLLABLE_SELECTOR = [
  ".file-tree",
  ".editor-scroll",
  ".raw-textarea",
  ".ai-messages",
  ".doc-outline-list",
  ".settings-body",
  ".popover",
  ".page-menu-popover",
  ".block-table-scroll",
  ".folder-view",
  ".welcome-view",
  ".terminal-scroll",
  ".history-rev-list",
  ".history-preview-body",
].join(", ");

/**
 * Delegated auto-hiding overlay scrollbar controller.
 * Shows thin ~6px rounded thumbs during active scroll or when hovering near a scrollable edge,
 * and fades them back out cleanly after 850ms with zero timers when idle.
 */
export function initAutoScrollbars() {
  if (typeof document === "undefined") return () => {};

  const timers = new WeakMap();
  let hoveredEl = null;

  const clearHovered = () => {
    if (hoveredEl) {
      hoveredEl.classList.remove("is-scroll-hover");
      hoveredEl = null;
    }
  };

  const onScroll = (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (!target.classList.contains("is-scrolling")) {
      target.classList.add("is-scrolling");
    }
    const prev = timers.get(target);
    if (prev !== undefined) clearTimeout(prev);
    const id = setTimeout(() => {
      timers.delete(target);
      target.classList.remove("is-scrolling");
    }, SCROLL_HIDE_DELAY_MS);
    timers.set(target, id);
  };

  const isScrollableEdgeHit = (el, clientX, clientY) => {
    const rect = el.getBoundingClientRect();
    const nearRight = clientX >= rect.right - EDGE_HOVER_PX && clientX <= rect.right + 2 && clientY >= rect.top && clientY <= rect.bottom;
    const nearBottom = clientY >= rect.bottom - EDGE_HOVER_PX && clientY <= rect.bottom + 2 && clientX >= rect.left && clientX <= rect.right;
    if (!nearRight && !nearBottom) return false;
    if (nearRight && el.scrollHeight > el.clientHeight + 1) return true;
    if (nearBottom && el.scrollWidth > el.clientWidth + 1) return true;
    return false;
  };

  let moveRaf = null;
  let lastMoveEvent = null;

  const processPointerMove = () => {
    moveRaf = null;
    const e = lastMoveEvent;
    lastMoveEvent = null;
    if (!e || e.buttons !== 0) return;
    const target = e.target instanceof Element ? e.target : null;
    const candidate = target?.closest?.(SCROLLABLE_SELECTOR) || null;
    const found = candidate && isScrollableEdgeHit(candidate, e.clientX, e.clientY) ? candidate : null;
    if (found !== hoveredEl) {
      clearHovered();
      if (found) {
        found.classList.add("is-scroll-hover");
        hoveredEl = found;
      }
    }
  };

  const onPointerMove = (e) => {
    if (e.buttons !== 0) return;
    lastMoveEvent = e;
    if (moveRaf === null) {
      moveRaf = requestAnimationFrame(processPointerMove);
    }
  };

  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  document.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("pointerleave", clearHovered, { passive: true });

  return () => {
    if (moveRaf !== null) {
      cancelAnimationFrame(moveRaf);
      moveRaf = null;
    }
    lastMoveEvent = null;
    document.removeEventListener("scroll", onScroll, { capture: true });
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerleave", clearHovered);
    clearHovered();
  };
}
