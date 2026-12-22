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
    target.classList.add("is-scrolling");
    const prev = timers.get(target);
    if (prev !== undefined) clearTimeout(prev);
    const id = setTimeout(() => {
      timers.delete(target);
      target.classList.remove("is-scrolling");
    }, SCROLL_HIDE_DELAY_MS);
    timers.set(target, id);
  };

  const isScrollableEdgeHit = (el, clientX, clientY) => {
    const canScrollY = el.scrollHeight > el.clientHeight + 1;
    const canScrollX = el.scrollWidth > el.clientWidth + 1;
    if (!canScrollY && !canScrollX) return false;
    const rect = el.getBoundingClientRect();
    if (
      canScrollY &&
      clientX >= rect.right - EDGE_HOVER_PX &&
      clientX <= rect.right + 2 &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      return true;
    }
    if (
      canScrollX &&
      clientY >= rect.bottom - EDGE_HOVER_PX &&
      clientY <= rect.bottom + 2 &&
      clientX >= rect.left &&
      clientX <= rect.right
    ) {
      return true;
    }
    return false;
  };

  let moveRaf = null;
  let lastMoveEvent = null;

  const processPointerMove = () => {
    moveRaf = null;
    const e = lastMoveEvent;
    lastMoveEvent = null;
    if (!e || e.buttons !== 0) return;
    let cur = e.target instanceof Element ? e.target : null;
    let found = null;
    let depth = 0;
    while (cur && depth < 12) {
      if (cur === document.body || cur === document.documentElement) break;
      if (isScrollableEdgeHit(cur, e.clientX, e.clientY)) {
        const style = getComputedStyle(cur);
        const oy = style.overflowY;
        const ox = style.overflowX;
        if (
          oy === "auto" ||
          oy === "scroll" ||
          oy === "overlay" ||
          ox === "auto" ||
          ox === "scroll" ||
          ox === "overlay"
        ) {
          found = cur;
          break;
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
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
