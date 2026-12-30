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

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8.0;
const ZOOM_STEP_FACTOR = 1.25;
const PAN_KEY_STEP = 48;
const PAN_KEY_FAST_STEP = 120;
const DRAG_THRESHOLD_PX = 4;
const MIN_VISIBLE_PX = 64;

let viewerSvgSeq = 0;

/**
 * Compute initial Fit scale for an image or vector diagram.
 * Raster images never upscale above 100% on initial open.
 * SVG and Mermaid diagrams may scale up to fill the available viewport.
 */
export function computeFitScale({
  naturalWidth,
  naturalHeight,
  viewportWidth,
  viewportHeight,
  allowUpscale = false,
  paddingX = 48,
  paddingTop = 76,
  paddingBottom = 40,
}) {
  const nw = Math.max(1, Number(naturalWidth) || 1);
  const nh = Math.max(1, Number(naturalHeight) || 1);
  const availW = Math.max(1, (Number(viewportWidth) || 1) - paddingX * 2);
  const availH = Math.max(1, (Number(viewportHeight) || 1) - paddingTop - paddingBottom);
  const rawFit = Math.min(availW / nw, availH / nh);
  if (!Number.isFinite(rawFit) || rawFit <= 0) return 1;
  return allowUpscale ? rawFit : Math.min(1, rawFit);
}

/**
 * Clamp zoom within 10% to 800%, always permitting the computed Fit scale.
 */
export function clampZoom(scale, fitScale = 1) {
  const fit = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  const minAllowed = Math.min(MIN_ZOOM, fit);
  const maxAllowed = Math.max(MAX_ZOOM, fit);
  const val = Number(scale);
  if (!Number.isFinite(val) || val <= 0) return fit;
  return Math.max(minAllowed, Math.min(maxAllowed, val));
}

/**
 * Keep the media coordinate directly under (pointerX, pointerY) fixed while zooming.
 */
export function computeZoomAroundPoint({
  scale,
  nextScale,
  panX,
  panY,
  pointerX,
  pointerY,
  viewportWidth,
  viewportHeight,
}) {
  const curScale = Number(scale) > 0 ? Number(scale) : 1;
  const targetScale = Number(nextScale) > 0 ? Number(nextScale) : curScale;
  const ratio = targetScale / curScale;
  const cx = (Number(viewportWidth) || 0) / 2;
  const cy = (Number(viewportHeight) || 0) / 2;
  const px = Number(pointerX) || cx;
  const py = Number(pointerY) || cy;
  const dx = px - (cx + (Number(panX) || 0));
  const dy = py - (cy + (Number(panY) || 0));
  return {
    panX: px - cx - dx * ratio,
    panY: py - cy - dy * ratio,
  };
}

/**
 * Clamp pan offsets so the picture can never be dragged completely out of view.
 */
export function clampPan({
  panX,
  panY,
  mediaWidth,
  mediaHeight,
  viewportWidth,
  viewportHeight,
  minVisiblePx = MIN_VISIBLE_PX,
}) {
  const vw = Math.max(1, Number(viewportWidth) || 1);
  const vh = Math.max(1, Number(viewportHeight) || 1);
  const mw = Math.max(1, Number(mediaWidth) || 1);
  const mh = Math.max(1, Number(mediaHeight) || 1);
  const keepX = Math.min(minVisiblePx, mw * 0.5, vw * 0.5);
  const keepY = Math.min(minVisiblePx, mh * 0.5, vh * 0.5);
  const limitX = Math.max(0, (vw + mw) / 2 - keepX);
  const limitY = Math.max(0, (vh + mh) / 2 - keepY);
  const rawX = Number(panX) || 0;
  const rawY = Number(panY) || 0;
  return {
    panX: Math.max(-limitX, Math.min(limitX, rawX)),
    panY: Math.max(-limitY, Math.min(limitY, rawY)),
  };
}

/**
 * Check whether an image URL or source represents an SVG graphic.
 */
export function isSvgImageSource(url = "", rawSrc = "") {
  const candidates = [String(url || ""), String(rawSrc || "")];
  for (const s of candidates) {
    const trimmed = s.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed.startsWith("data:image/svg+xml")) return true;
    const clean = trimmed.split(/[?#]/)[0];
    if (clean.endsWith(".svg") || clean.endsWith(".svgz")) return true;
  }
  return false;
}

/**
 * Extract intrinsic width and height from an SVG element.
 */
export function extractSvgIntrinsicSize(svgEl) {
  if (!svgEl) return { width: 400, height: 300 };
  const vbAttr = svgEl.getAttribute?.("viewBox") || "";
  if (vbAttr) {
    const parts = vbAttr
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number(n));
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const baseVal = svgEl.viewBox?.baseVal;
  if (baseVal && baseVal.width > 0 && baseVal.height > 0) {
    return { width: baseVal.width, height: baseVal.height };
  }
  const wAttr = parseFloat(svgEl.getAttribute?.("width") || "");
  const hAttr = parseFloat(svgEl.getAttribute?.("height") || "");
  if (wAttr > 0 && hAttr > 0 && Number.isFinite(wAttr) && Number.isFinite(hAttr)) {
    return { width: wAttr, height: hAttr };
  }
  const rect = svgEl.getBoundingClientRect?.();
  if (rect && rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  return { width: 400, height: 300 };
}

const SVG_ID_URL_ATTRS = [
  "clip-path",
  "mask",
  "filter",
  "fill",
  "stroke",
  "marker-start",
  "marker-mid",
  "marker-end",
  "style",
];

const SVG_ID_REF_ATTRS = ["aria-labelledby", "aria-describedby"];

function rewriteStyleIds(cssText, idMap, sortedOldIds) {
  if (!cssText) return cssText;
  let out = cssText.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g, (full, q, id) => {
    const mapped = idMap.get(id);
    return mapped ? `url(${q}#${mapped}${q})` : full;
  });
  for (const oldId of sortedOldIds) {
    const mapped = idMap.get(oldId);
    const escaped = oldId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`#${escaped}(?![A-Za-z0-9_-])`, "g"), `#${mapped}`);
  }
  return out;
}

/**
 * Prefix every element id inside a cloned SVG and update internal references
 * so cloned Mermaid diagrams never collide with live DOM ids in the note.
 */
export function prefixSvgIds(svgEl, prefix) {
  if (!svgEl || !prefix || typeof svgEl.querySelectorAll !== "function") return svgEl;
  const idNodes = Array.from(svgEl.querySelectorAll("[id]"));
  if (svgEl.getAttribute?.("id")) idNodes.unshift(svgEl);

  const idMap = new Map();
  for (const node of idNodes) {
    const oldId = node.getAttribute?.("id");
    if (!oldId || idMap.has(oldId)) continue;
    const nextId = `${prefix}${oldId}`;
    idMap.set(oldId, nextId);
    node.setAttribute("id", nextId);
  }
  if (idMap.size === 0) return svgEl;

  const sortedOldIds = Array.from(idMap.keys()).sort((a, b) => b.length - a.length);
  const allNodes = [svgEl, ...Array.from(svgEl.querySelectorAll("*"))];

  for (const node of allNodes) {
    for (const attr of ["href", "xlink:href"]) {
      const val = node.getAttribute?.(attr);
      if (val && val.startsWith("#")) {
        const mapped = idMap.get(val.slice(1));
        if (mapped) node.setAttribute(attr, `#${mapped}`);
      }
    }
    for (const attr of SVG_ID_URL_ATTRS) {
      const val = node.getAttribute?.(attr);
      if (val && val.includes("url(")) {
        const nextVal = val.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g, (full, q, id) => {
          const mapped = idMap.get(id);
          return mapped ? `url(${q}#${mapped}${q})` : full;
        });
        if (nextVal !== val) node.setAttribute(attr, nextVal);
      }
    }
    for (const attr of SVG_ID_REF_ATTRS) {
      const val = node.getAttribute?.(attr);
      if (val) {
        const nextVal = val
          .split(/\s+/)
          .map((tok) => idMap.get(tok) || tok)
          .join(" ");
        if (nextVal !== val) node.setAttribute(attr, nextVal);
      }
    }
    if (String(node.tagName || "").toLowerCase() === "style" && node.textContent) {
      const nextCss = rewriteStyleIds(node.textContent, idMap, sortedOldIds);
      if (nextCss !== node.textContent) node.textContent = nextCss;
    }
  }
  return svgEl;
}

/**
 * Full-window zoom & pan viewer for loaded images and rendered Mermaid SVG diagrams.
 * Attaches zero window/document listeners while closed and leaves no note edits behind.
 */
export function createImageViewer({
  overlayEl,
  scrollContainerEl = null,
  onOpenChange = null,
} = {}) {
  if (!overlayEl) {
    return {
      open: () => false,
      close: () => false,
      isOpen: () => false,
      getState: () => null,
      zoomIn: () => {},
      zoomOut: () => {},
      fit: () => {},
      zoomAt: () => {},
      panBy: () => {},
    };
  }

  const stageEl = overlayEl.querySelector(".image-viewer-stage");
  const zoomOutBtn = overlayEl.querySelector("#image-viewer-zoom-out");
  const percentEl = overlayEl.querySelector("#image-viewer-percent");
  const zoomInBtn = overlayEl.querySelector("#image-viewer-zoom-in");
  const fitBtn = overlayEl.querySelector("#image-viewer-fit");
  const closeBtn = overlayEl.querySelector("#image-viewer-close");
  const focusableButtons = [zoomOutBtn, zoomInBtn, fitBtn, closeBtn].filter(Boolean);

  let opened = false;
  let mediaEl = null;
  let mediaKind = "image";
  let allowUpscale = false;
  let baseWidth = 1;
  let baseHeight = 1;
  let fitScale = 1;
  let scale = 1;
  let panX = 0;
  let panY = 0;
  let isFitted = true;
  let previousFocus = null;
  let savedScrollTop = null;
  let rafId = 0;
  let activePointerId = null;
  let capturedPointerId = null;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartPanX = 0;
  let dragStartPanY = 0;
  let pressedOnBackdrop = false;
  let didDrag = false;
  let resizePending = false;

  function viewportSize() {
    const rect = stageEl?.getBoundingClientRect?.();
    const w = rect && rect.width > 0 ? rect.width : typeof window !== "undefined" ? window.innerWidth : 1024;
    const h = rect && rect.height > 0 ? rect.height : typeof window !== "undefined" ? window.innerHeight : 768;
    return { width: Math.max(1, w), height: Math.max(1, h) };
  }

  function applyRenderNow() {
    rafId = 0;
    if (!opened || !mediaEl) return;
    const vp = viewportSize();
    if (resizePending) {
      resizePending = false;
      fitScale = computeFitScale({
        naturalWidth: baseWidth,
        naturalHeight: baseHeight,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        allowUpscale,
      });
      if (isFitted) {
        scale = fitScale;
        panX = 0;
        panY = 0;
      } else {
        scale = clampZoom(scale, fitScale);
      }
    }

    const drawnW = Math.max(1, Math.round(baseWidth * scale * 100) / 100);
    const drawnH = Math.max(1, Math.round(baseHeight * scale * 100) / 100);
    const clamped = clampPan({
      panX,
      panY,
      mediaWidth: drawnW,
      mediaHeight: drawnH,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    panX = clamped.panX;
    panY = clamped.panY;

    mediaEl.style.width = `${drawnW}px`;
    mediaEl.style.height = `${drawnH}px`;
    mediaEl.style.left = `${Math.round((vp.width / 2 + panX - drawnW / 2) * 100) / 100}px`;
    mediaEl.style.top = `${Math.round((vp.height / 2 + panY - drawnH / 2) * 100) / 100}px`;

    if (percentEl) {
      percentEl.textContent = `${Math.round(scale * 100)}%`;
    }
    if (fitBtn) {
      fitBtn.setAttribute("aria-pressed", String(isFitted));
    }
    if (zoomOutBtn) {
      zoomOutBtn.disabled = scale <= Math.min(MIN_ZOOM, fitScale) + 0.0001;
    }
    if (zoomInBtn) {
      zoomInBtn.disabled = scale >= Math.max(MAX_ZOOM, fitScale) - 0.0001;
    }
  }

  function scheduleRender() {
    if (!opened) return;
    if (typeof requestAnimationFrame !== "function") {
      applyRenderNow();
      return;
    }
    if (rafId) return;
    rafId = requestAnimationFrame(applyRenderNow);
  }

  function zoomAt(targetScale, pointerX, pointerY) {
    if (!opened) return;
    const vp = viewportSize();
    const clamped = clampZoom(targetScale, fitScale);
    const px = Number.isFinite(pointerX) ? pointerX : vp.width / 2;
    const py = Number.isFinite(pointerY) ? pointerY : vp.height / 2;
    const nextPan = computeZoomAroundPoint({
      scale,
      nextScale: clamped,
      panX,
      panY,
      pointerX: px,
      pointerY: py,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    scale = clamped;
    panX = nextPan.panX;
    panY = nextPan.panY;
    isFitted = Math.abs(scale - fitScale) < 0.001 && Math.abs(panX) < 1 && Math.abs(panY) < 1;
    scheduleRender();
  }

  function zoomIn() {
    if (!opened) return;
    const vp = viewportSize();
    zoomAt(scale * ZOOM_STEP_FACTOR, vp.width / 2, vp.height / 2);
  }

  function zoomOut() {
    if (!opened) return;
    const vp = viewportSize();
    zoomAt(scale / ZOOM_STEP_FACTOR, vp.width / 2, vp.height / 2);
  }

  function fit() {
    if (!opened) return;
    const vp = viewportSize();
    fitScale = computeFitScale({
      naturalWidth: baseWidth,
      naturalHeight: baseHeight,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      allowUpscale,
    });
    scale = fitScale;
    panX = 0;
    panY = 0;
    isFitted = true;
    scheduleRender();
  }

  function panBy(dx, dy) {
    if (!opened) return;
    const vp = viewportSize();
    const clamped = clampPan({
      panX: panX + dx,
      panY: panY + dy,
      mediaWidth: baseWidth * scale,
      mediaHeight: baseHeight * scale,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    panX = clamped.panX;
    panY = clamped.panY;
    isFitted = false;
    scheduleRender();
  }

  function onWheel(e) {
    if (!opened) return;
    e.preventDefault();
    e.stopPropagation();
    const delta = Number(e.deltaY) || 0;
    if (delta === 0) return;
    const rect = stageEl?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const pointerX = (Number(e.clientX) || 0) - rect.left;
    const pointerY = (Number(e.clientY) || 0) - rect.top;
    const factor = delta < 0 ? 1.15 : 1 / 1.15;
    zoomAt(scale * factor, pointerX, pointerY);
  }

  function onPointerDown(e) {
    if (!opened) return;
    if (typeof e.button === "number" && e.button !== 0) return;
    if (e.target?.closest?.(".image-viewer-toolbar")) return;
    activePointerId = e.pointerId ?? 1;
    capturedPointerId = null;
    dragStartX = Number(e.clientX) || 0;
    dragStartY = Number(e.clientY) || 0;
    dragStartPanX = panX;
    dragStartPanY = panY;
    pressedOnBackdrop = e.target === stageEl || e.target === overlayEl;
    didDrag = false;
  }

  function onPointerMove(e) {
    if (!opened || activePointerId === null) return;
    if (e.pointerId != null && e.pointerId !== activePointerId) return;
    const dx = (Number(e.clientX) || 0) - dragStartX;
    const dy = (Number(e.clientY) || 0) - dragStartY;
    if (!didDrag && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
      didDrag = true;
      stageEl?.classList?.add?.("is-dragging");
      if (typeof stageEl?.setPointerCapture === "function" && e.pointerId != null) {
        try {
          stageEl.setPointerCapture(e.pointerId);
          capturedPointerId = e.pointerId;
        } catch {
          // Ignore pointer capture errors
        }
      }
    }
    if (!didDrag) return;
    const vp = viewportSize();
    const clamped = clampPan({
      panX: dragStartPanX + dx,
      panY: dragStartPanY + dy,
      mediaWidth: baseWidth * scale,
      mediaHeight: baseHeight * scale,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    panX = clamped.panX;
    panY = clamped.panY;
    isFitted = false;
    scheduleRender();
  }

  function onPointerUp(e) {
    if (!opened || activePointerId === null) return;
    if (e.pointerId != null && e.pointerId !== activePointerId) return;
    const wasBackdropClick =
      !didDrag &&
      pressedOnBackdrop &&
      (e.target === stageEl || e.target === overlayEl);
    const releaseId = capturedPointerId;
    activePointerId = null;
    capturedPointerId = null;
    pressedOnBackdrop = false;
    didDrag = false;
    stageEl?.classList?.remove?.("is-dragging");
    if (releaseId !== null && typeof stageEl?.releasePointerCapture === "function") {
      try {
        stageEl.releasePointerCapture(releaseId);
      } catch {
        // Ignore release errors
      }
    }
    if (wasBackdropClick) {
      close();
    }
  }

  function isEventOnMedia(e) {
    if (!mediaEl) return false;
    if (e.target === mediaEl || mediaEl.contains?.(e.target)) return true;
    if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      const mRect = mediaEl.getBoundingClientRect?.();
      if (
        mRect &&
        mRect.width > 0 &&
        mRect.height > 0 &&
        e.clientX >= mRect.left &&
        e.clientX <= mRect.right &&
        e.clientY >= mRect.top &&
        e.clientY <= mRect.bottom
      ) {
        return true;
      }
    }
    return false;
  }

  function onStageDoubleClick(e) {
    if (!opened || !isEventOnMedia(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = stageEl?.getBoundingClientRect?.() || { left: 0, top: 0 };
    const px = (Number(e.clientX) || 0) - rect.left;
    const py = (Number(e.clientY) || 0) - rect.top;
    if (Math.abs(scale - fitScale) < 0.01 && Math.abs(fitScale - 1) >= 0.01) {
      zoomAt(1, px, py);
    } else if (Math.abs(scale - 1) < 0.01 && Math.abs(fitScale - 1) < 0.01) {
      zoomAt(2, px, py);
    } else {
      fit();
    }
  }

  function onKeyDown(e) {
    if (!opened) return;
    const key = e.key;
    const code = e.code;

    if (key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      close();
      return;
    }

    if (key === "Tab") {
      if (focusableButtons.length === 0) return;
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      const activeIdx = focusableButtons.indexOf(document.activeElement);
      let nextIdx;
      if (e.shiftKey) {
        nextIdx = activeIdx <= 0 ? focusableButtons.length - 1 : activeIdx - 1;
      } else {
        nextIdx = activeIdx === -1 || activeIdx >= focusableButtons.length - 1 ? 0 : activeIdx + 1;
      }
      const nextBtn = focusableButtons[nextIdx];
      // Skip disabled buttons when cycling
      if (nextBtn?.disabled) {
        const dir = e.shiftKey ? -1 : 1;
        for (let step = 1; step < focusableButtons.length; step++) {
          const cand = focusableButtons[(nextIdx + dir * step + focusableButtons.length) % focusableButtons.length];
          if (cand && !cand.disabled) {
            cand.focus({ preventScroll: true });
            return;
          }
        }
      }
      nextBtn?.focus?.({ preventScroll: true });
      return;
    }

    if ((key === "Enter" || key === " ") && focusableButtons.includes(document.activeElement)) {
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    if (key === "+" || key === "=" || code === "NumpadAdd" || (mod && code === "Equal")) {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      zoomIn();
      return;
    }
    if (key === "-" || key === "_" || code === "NumpadSubtract" || (mod && code === "Minus")) {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      zoomOut();
      return;
    }
    if (key === "0" || code === "Numpad0") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      fit();
      return;
    }

    const step = e.shiftKey ? PAN_KEY_FAST_STEP : PAN_KEY_STEP;
    if (key === "ArrowLeft") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      panBy(step, 0);
      return;
    }
    if (key === "ArrowRight") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      panBy(-step, 0);
      return;
    }
    if (key === "ArrowUp") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      panBy(0, step);
      return;
    }
    if (key === "ArrowDown") {
      e.preventDefault();
      e.stopImmediatePropagation?.();
      e.stopPropagation();
      panBy(0, -step);
      return;
    }

    // Swallow all other keys while viewer is open so nothing reaches the note or app shortcuts.
    e.preventDefault();
    e.stopImmediatePropagation?.();
    e.stopPropagation();
  }

  function onResize() {
    if (!opened) return;
    resizePending = true;
    scheduleRender();
  }

  function onZoomOutClick(e) {
    e.stopPropagation();
    zoomOut();
  }
  function onZoomInClick(e) {
    e.stopPropagation();
    zoomIn();
  }
  function onFitClick(e) {
    e.stopPropagation();
    fit();
  }
  function onCloseClick(e) {
    e.stopPropagation();
    close();
  }

  function attachListeners() {
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("wheel", onWheel, { passive: false, capture: true });
      window.addEventListener("resize", onResize);
    }
    stageEl?.addEventListener?.("pointerdown", onPointerDown);
    stageEl?.addEventListener?.("pointermove", onPointerMove);
    stageEl?.addEventListener?.("pointerup", onPointerUp);
    stageEl?.addEventListener?.("pointercancel", onPointerUp);
    stageEl?.addEventListener?.("dblclick", onStageDoubleClick);
    zoomOutBtn?.addEventListener?.("click", onZoomOutClick);
    zoomInBtn?.addEventListener?.("click", onZoomInClick);
    fitBtn?.addEventListener?.("click", onFitClick);
    closeBtn?.addEventListener?.("click", onCloseClick);
  }

  function detachListeners() {
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("resize", onResize);
    }
    stageEl?.removeEventListener?.("pointerdown", onPointerDown);
    stageEl?.removeEventListener?.("pointermove", onPointerMove);
    stageEl?.removeEventListener?.("pointerup", onPointerUp);
    stageEl?.removeEventListener?.("pointercancel", onPointerUp);
    stageEl?.removeEventListener?.("dblclick", onStageDoubleClick);
    zoomOutBtn?.removeEventListener?.("click", onZoomOutClick);
    zoomInBtn?.removeEventListener?.("click", onZoomInClick);
    fitBtn?.removeEventListener?.("click", onFitClick);
    closeBtn?.removeEventListener?.("click", onCloseClick);
  }

  function open(opts = {}) {
    if (!stageEl) return false;
    const kind = opts.kind === "mermaid" ? "mermaid" : "image";
    let nextEl = null;
    let natW = 0;
    let natH = 0;
    let upscale = false;

    if (kind === "mermaid") {
      const srcSvg = opts.svgEl;
      if (!srcSvg || typeof srcSvg.cloneNode !== "function") return false;
      const cloned = srcSvg.cloneNode(true);
      prefixSvgIds(cloned, `sw-iv-${++viewerSvgSeq}-`);
      const size = extractSvgIntrinsicSize(srcSvg);
      natW = size.width;
      natH = size.height;
      upscale = true;
      if (!cloned.getAttribute?.("viewBox")) {
        cloned.setAttribute?.("viewBox", `0 0 ${natW} ${natH}`);
      }
      if (cloned.style) {
        cloned.style.maxWidth = "none";
        cloned.style.maxHeight = "none";
        cloned.style.width = "100%";
        cloned.style.height = "100%";
        cloned.style.display = "block";
      }
      cloned.setAttribute?.("role", "img");
      cloned.setAttribute?.("aria-label", opts.title || "Mermaid diagram");
      const wrap = document.createElement("div");
      wrap.className = "image-viewer-media is-mermaid";
      wrap.appendChild(cloned);
      nextEl = wrap;
    } else {
      const src = String(opts.src || "").trim();
      if (!src) return false;
      natW = Number(opts.naturalWidth) || 0;
      natH = Number(opts.naturalHeight) || 0;
      if (natW <= 0 || natH <= 0) return false;
      upscale = Boolean(opts.isSvg);
      const img = document.createElement("img");
      img.className = "image-viewer-media is-image";
      img.src = src;
      img.alt = String(opts.alt || "");
      img.draggable = false;
      nextEl = img;
    }

    if (opened) {
      detachListeners();
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      stageEl.innerHTML = "";
    } else {
      previousFocus = opts.triggerEl || (typeof document !== "undefined" ? document.activeElement : null);
      savedScrollTop = scrollContainerEl ? scrollContainerEl.scrollTop : null;
    }

    mediaEl = nextEl;
    mediaKind = kind;
    allowUpscale = upscale;
    baseWidth = natW;
    baseHeight = natH;
    activePointerId = null;
    capturedPointerId = null;
    pressedOnBackdrop = false;
    didDrag = false;
    resizePending = false;

    stageEl.innerHTML = "";
    stageEl.appendChild(mediaEl);
    overlayEl.hidden = false;
    opened = true;

    const vp = viewportSize();
    fitScale = computeFitScale({
      naturalWidth: baseWidth,
      naturalHeight: baseHeight,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
      allowUpscale,
    });
    scale = fitScale;
    panX = 0;
    panY = 0;
    isFitted = true;

    attachListeners();
    applyRenderNow();
    closeBtn?.focus?.({ preventScroll: true });
    onOpenChange?.(true);
    return true;
  }

  function close({ restoreFocus = true, restoreScroll = true } = {}) {
    if (!opened) return false;
    opened = false;
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    detachListeners();
    const releaseId = capturedPointerId;
    activePointerId = null;
    capturedPointerId = null;
    pressedOnBackdrop = false;
    didDrag = false;
    if (releaseId !== null && typeof stageEl?.releasePointerCapture === "function") {
      try {
        stageEl.releasePointerCapture(releaseId);
      } catch {
        // Ignore release errors
      }
    }
    stageEl?.classList?.remove?.("is-dragging");
    if (stageEl) stageEl.innerHTML = "";
    mediaEl = null;
    overlayEl.hidden = true;

    const prevFocus = previousFocus;
    const prevScroll = savedScrollTop;
    previousFocus = null;
    savedScrollTop = null;

    if (restoreScroll && scrollContainerEl && prevScroll !== null) {
      scrollContainerEl.scrollTop = prevScroll;
    }
    if (restoreFocus && prevFocus && prevFocus.isConnected !== false && typeof prevFocus.focus === "function") {
      prevFocus.focus({ preventScroll: true });
    }
    onOpenChange?.(false);
    return true;
  }

  return {
    open,
    close,
    isOpen: () => opened,
    getState: () =>
      opened
        ? {
            kind: mediaKind,
            baseWidth,
            baseHeight,
            fitScale,
            scale,
            panX,
            panY,
            isFitted,
            allowUpscale,
          }
        : null,
    zoomIn,
    zoomOut,
    fit,
    zoomAt,
    panBy,
  };
}
