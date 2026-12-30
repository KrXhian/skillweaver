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

const TAIL_HALF_PX = 5;
const FAB_GAP_PX = 12;
const PANEL_GAP_PX = 12;
const DOCKED_EDGE_GAP_PX = 16;
const VIEWPORT_MARGIN_PX = 16;

/**
 * Coordinates the shared #toast element as a speech bubble anchored above Frobbly
 * whenever the button is visible and uncovered, or placed cleanly clear of docked
 * panels, overlay drawers, and fullscreen graph controls when Frobbly is hidden.
 * Arms observers and listeners only while a message is visible.
 */
export function createToastController({
  toastEl,
  frobblyWrapEl = null,
  frobblyBtnEl = null,
  workspaceBodyEl = null,
  workspaceEl = null,
  statusBarEl = null,
  aiPanelEl = null,
  graphSideHostEl = null,
  graphViewEl = null,
  isCoveredByDialog = null,
} = {}) {
  let timerId = null;
  let posRafId = null;
  let tracking = false;
  let resizeObserver = null;
  let mutationObserver = null;

  const onResize = () => syncPosition();

  function q(elRef, id) {
    if (elRef) return elRef;
    if (typeof document !== "undefined" && typeof document.getElementById === "function") {
      return document.getElementById(id);
    }
    return null;
  }

  function qs(elRef, selector) {
    if (elRef) return elRef;
    if (typeof document !== "undefined" && typeof document.querySelector === "function") {
      return document.querySelector(selector);
    }
    return null;
  }

  function getVisibleRect(el) {
    if (!el || el.hidden) return null;
    if (typeof getComputedStyle === "function") {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return null;
    }
    if (typeof el.getBoundingClientRect !== "function") return null;
    const rect = el.getBoundingClientRect();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return null;
    return rect;
  }

  function defaultIsCoveredByDialog() {
    if (typeof document === "undefined" || typeof document.querySelector !== "function") {
      return false;
    }
    return Boolean(document.querySelector(".modal-backdrop:not([hidden])"));
  }

  function isFrobblyAnchored() {
    if (!frobblyWrapEl || !frobblyBtnEl) return false;
    if (frobblyWrapEl.hidden) return false;
    if (typeof getComputedStyle === "function") {
      const ws = getComputedStyle(frobblyWrapEl);
      if (ws.display === "none" || ws.visibility === "hidden") return false;
    }
    const covered = isCoveredByDialog ? isCoveredByDialog() : defaultIsCoveredByDialog();
    if (covered) return false;
    if (typeof frobblyBtnEl.getBoundingClientRect !== "function") return false;
    const rect = frobblyBtnEl.getBoundingClientRect();
    if (!rect || !(rect.width > 0 && rect.height > 0)) return false;
    const vw = typeof window !== "undefined" ? window.innerWidth : 0;
    const vh = typeof window !== "undefined" ? window.innerHeight : 0;
    if (vw > 0 && vh > 0) {
      if (rect.top < 0 || rect.bottom > vh || rect.left < 0 || rect.right > vw) {
        return false;
      }
    }
    return true;
  }

  function clearInlinePosition() {
    if (!toastEl?.style) return;
    toastEl.style.right = "";
    toastEl.style.bottom = "";
    toastEl.style.maxWidth = "";
    if (typeof toastEl.style.removeProperty === "function") {
      toastEl.style.removeProperty("--toast-tail-right");
    }
  }

  let syncingPosition = false;

  function setClass(el, name, enabled) {
    if (!el?.classList) return;
    if (enabled) {
      if (!el.classList.contains(name)) el.classList.add(name);
    } else if (el.classList.contains(name)) {
      el.classList.remove(name);
    }
  }

  function setStyle(prop, value) {
    if (!toastEl?.style) return;
    if (toastEl.style[prop] !== value) {
      toastEl.style[prop] = value;
    }
  }

  function setCustomStyle(prop, value) {
    if (!toastEl?.style || typeof toastEl.style.setProperty !== "function") return;
    const prev =
      typeof toastEl.style.getPropertyValue === "function"
        ? toastEl.style.getPropertyValue(prop)
        : undefined;
    if (prev !== value) {
      toastEl.style.setProperty(prop, value);
    }
  }

  function removeCustomStyle(prop) {
    if (!toastEl?.style || typeof toastEl.style.removeProperty !== "function") return;
    const prev =
      typeof toastEl.style.getPropertyValue === "function"
        ? toastEl.style.getPropertyValue(prop)
        : "";
    if (prev) {
      toastEl.style.removeProperty(prop);
    }
  }

  function applyDockedNoteAreaPosition(panelRect, vw, vh) {
    const statusBar = q(statusBarEl, "status-bar");
    const statusRect = getVisibleRect(statusBar);
    const workspace = qs(workspaceEl, ".workspace");
    const wsRect = getVisibleRect(workspace);
    const rightPx = Math.max(VIEWPORT_MARGIN_PX, Math.round(vw - panelRect.left + DOCKED_EDGE_GAP_PX));
    const bottomPx = statusRect
      ? Math.max(PANEL_GAP_PX, Math.round(vh - statusRect.top + PANEL_GAP_PX))
      : 40;
    const noteLeft = wsRect ? Math.max(VIEWPORT_MARGIN_PX, wsRect.left + VIEWPORT_MARGIN_PX) : VIEWPORT_MARGIN_PX;
    const maxWidthPx = Math.min(360, Math.max(120, Math.floor(panelRect.left - DOCKED_EDGE_GAP_PX - noteLeft)));
    setStyle("right", `${rightPx}px`);
    setStyle("bottom", `${bottomPx}px`);
    setStyle("maxWidth", `${maxWidthPx}px`);
    removeCustomStyle("--toast-tail-right");
    return true;
  }

  function applyLeftOfOverlayPosition(panelRect, vw, vh) {
    const statusBar = q(statusBarEl, "status-bar");
    const statusRect = getVisibleRect(statusBar);
    const sidebarFooter =
      qs(null, ".tod-slider-section") ||
      qs(null, ".sidebar-settings-row") ||
      q(null, "btn-open-settings");
    const footerRect = getVisibleRect(sidebarFooter);
    const footerTops = [];
    if (statusRect) footerTops.push(statusRect.top);
    if (footerRect) footerTops.push(footerRect.top);
    const bottomPx =
      footerTops.length > 0
        ? Math.max(48, Math.round(vh - Math.min(...footerTops) + PANEL_GAP_PX))
        : 48;
    const rightPx = Math.max(VIEWPORT_MARGIN_PX, Math.round(vw - panelRect.left + DOCKED_EDGE_GAP_PX));
    const maxWidthPx = Math.min(
      360,
      Math.max(140, Math.floor(panelRect.left - DOCKED_EDGE_GAP_PX - VIEWPORT_MARGIN_PX))
    );
    setStyle("right", `${rightPx}px`);
    setStyle("bottom", `${bottomPx}px`);
    setStyle("maxWidth", `${maxWidthPx}px`);
    removeCustomStyle("--toast-tail-right");
    return true;
  }

  function applyAboveTopPosition(highestTop, vh) {
    const maxBottom = Math.max(20, Math.round(vh - 80));
    const bottomPx = Math.min(maxBottom, Math.max(20, Math.round(vh - highestTop + PANEL_GAP_PX)));
    setStyle("right", "20px");
    setStyle("bottom", `${bottomPx}px`);
    setStyle("maxWidth", "");
    removeCustomStyle("--toast-tail-right");
    return true;
  }

  function positionWithoutFrobbly() {
    const covered = isCoveredByDialog ? isCoveredByDialog() : defaultIsCoveredByDialog();
    if (covered) {
      clearInlinePosition();
      return false;
    }

    const vw = typeof window !== "undefined" ? window.innerWidth : 1180;
    const vh = typeof window !== "undefined" ? window.innerHeight : 780;

    // 1. Fullscreen graph: sit 12px above whichever is higher, legend or zoom controls
    const gView = q(graphViewEl, "graph-view");
    if (gView && !gView.hidden && gView.getAttribute?.("data-mode") === "fullscreen") {
      const tops = [];
      const legend = gView.querySelector?.("#graph-legend");
      if (legend && (legend.childElementCount > 0 || (legend.children && legend.children.length > 0))) {
        const lr = getVisibleRect(legend);
        if (lr) tops.push(lr.top);
      }
      const zoom = gView.querySelector?.(".graph-zoom-controls");
      const zr = getVisibleRect(zoom);
      if (zr) tops.push(zr.top);
      if (tops.length > 0) {
        return applyAboveTopPosition(Math.min(...tops), vh);
      }
    }

    // 2. AI panel visible (overlay or docked beside note)
    const aiPanel = q(aiPanelEl, "ai-panel");
    const aiRect = getVisibleRect(aiPanel);
    if (aiRect) {
      if (aiPanel.classList?.contains("is-overlay")) {
        if (aiRect.left >= 200) {
          return applyLeftOfOverlayPosition(aiRect, vw, vh);
        }
        const composer =
          aiPanel.querySelector?.(".ai-composer") || aiPanel.querySelector?.(".ai-send-row");
        const cr = getVisibleRect(composer);
        if (cr) {
          return applyAboveTopPosition(cr.top, vh);
        }
      } else {
        return applyDockedNoteAreaPosition(aiRect, vw, vh);
      }
    }

    // 3. Side graph visible (overlay or docked beside note)
    const gSide = q(graphSideHostEl, "graph-side-host");
    const gSideRect = getVisibleRect(gSide);
    if (gSideRect) {
      if (gSide.classList?.contains("is-overlay")) {
        if (gSideRect.left >= 200) {
          return applyLeftOfOverlayPosition(gSideRect, vw, vh);
        }
        const tops = [];
        const zoom = gSide.querySelector?.(".graph-zoom-controls");
        const zr = getVisibleRect(zoom);
        if (zr) tops.push(zr.top);
        const footer = gSide.querySelector?.("#graph-side-footer");
        const fr = getVisibleRect(footer);
        if (fr) tops.push(fr.top);
        if (tops.length > 0) {
          return applyAboveTopPosition(Math.min(...tops), vh);
        }
      } else {
        return applyDockedNoteAreaPosition(gSideRect, vw, vh);
      }
    }

    clearInlinePosition();
    return false;
  }

  function syncPosition() {
    if (syncingPosition) return false;
    syncingPosition = true;
    try {
      if (!toastEl || toastEl.hidden) {
        setClass(frobblyWrapEl, "is-talking", false);
        setClass(toastEl, "has-tail", false);
        clearInlinePosition();
        return false;
      }

      if (isFrobblyAnchored()) {
        const rect = frobblyBtnEl.getBoundingClientRect();
        const vw = typeof window !== "undefined" ? window.innerWidth : rect.right + 20;
        const vh = typeof window !== "undefined" ? window.innerHeight : rect.bottom + 20;
        const rightPx = Math.max(VIEWPORT_MARGIN_PX, Math.round(vw - rect.right));
        const bottomPx = Math.round(vh - rect.top + FAB_GAP_PX);
        const fabCenterX = rect.left + rect.width / 2;
        const bubbleRightX = vw - rightPx;
        const rawTailRight = Math.round(bubbleRightX - fabCenterX - TAIL_HALF_PX);
        const bubbleWidth = toastEl.offsetWidth || (typeof toastEl.getBoundingClientRect === "function" ? toastEl.getBoundingClientRect().width : 0) || 72;
        const maxTailRight = Math.max(12, Math.round(bubbleWidth) - 22);
        const tailRight = Math.max(12, Math.min(rawTailRight, maxTailRight));

        setStyle("right", `${rightPx}px`);
        setStyle("bottom", `${bottomPx}px`);
        setStyle("maxWidth", "");
        setCustomStyle("--toast-tail-right", `${tailRight}px`);
        setClass(toastEl, "has-tail", true);
        setClass(frobblyWrapEl, "is-talking", true);
        return true;
      }

      setClass(toastEl, "has-tail", false);
      setClass(frobblyWrapEl, "is-talking", false);
      positionWithoutFrobbly();
      return false;
    } finally {
      syncingPosition = false;
    }
  }

  function attachTracking() {
    if (tracking) return;
    tracking = true;
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", onResize, { passive: true });
    }
    if (typeof ResizeObserver === "function") {
      const roTargets = [
        workspaceBodyEl,
        q(aiPanelEl, "ai-panel"),
        q(graphSideHostEl, "graph-side-host"),
        q(graphViewEl, "graph-view"),
        q(null, "graph-legend"),
        q(statusBarEl, "status-bar"),
      ].filter(Boolean);
      if (roTargets.length > 0) {
        resizeObserver = new ResizeObserver(() => syncPosition());
        for (const t of roTargets) resizeObserver.observe(t);
      }
    }
    if (typeof MutationObserver === "function" && typeof document !== "undefined" && document.body) {
      mutationObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          const target = m.target;
          const attr = m.attributeName;
          if (
            (target === frobblyWrapEl && m.type === "attributes" && attr === "hidden") ||
            ((target?.id === "ai-panel" || target?.id === "graph-side-host") &&
              m.type === "attributes" &&
              (attr === "hidden" || attr === "class")) ||
            (target?.id === "graph-view" &&
              m.type === "attributes" &&
              (attr === "hidden" || attr === "data-mode")) ||
            target?.id === "graph-legend" ||
            (target?.classList?.contains?.("modal-backdrop") &&
              m.type === "attributes" &&
              attr === "hidden") ||
            (m.type === "childList" &&
              (Array.from(m.addedNodes || []).some((n) => n?.classList?.contains?.("modal-backdrop")) ||
                Array.from(m.removedNodes || []).some((n) => n?.classList?.contains?.("modal-backdrop"))))
          ) {
            syncPosition();
            return;
          }
        }
      });
      mutationObserver.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["hidden", "class", "data-mode"],
      });
    }
  }

  function detachTracking() {
    if (!tracking) return;
    tracking = false;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", onResize);
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  }

  function hide() {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (posRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(posRafId);
      posRafId = null;
    }
    if (toastEl) {
      toastEl.hidden = true;
      toastEl.classList?.remove("has-tail", "error", "toast-warning");
    }
    frobblyWrapEl?.classList?.remove("is-talking");
    clearInlinePosition();
    detachTracking();
  }

  function show(message, isError = false, opts = null) {
    if (!toastEl) return;
    const errFlag = Boolean(isError);
    const isWarning = !errFlag && opts?.tone === "warning";
    toastEl.classList?.toggle("error", errFlag);
    toastEl.classList?.toggle("toast-warning", isWarning);

    toastEl.textContent = "";
    const msgSpan = document.createElement("span");
    msgSpan.className = "toast-msg";
    msgSpan.textContent = String(message ?? "");
    toastEl.appendChild(msgSpan);

    if (opts && opts.actionLabel && typeof opts.onAction === "function") {
      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "toast-action-btn";
      actionBtn.textContent = opts.actionLabel;
      actionBtn.addEventListener("click", async () => {
        hide();
        try {
          await opts.onAction();
        } catch (err) {
          show(String(err), true);
        }
      });
      toastEl.appendChild(actionBtn);
    }

    toastEl.hidden = false;
    attachTracking();
    syncPosition();

    if (posRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(posRafId);
      posRafId = null;
    }
    if (typeof requestAnimationFrame === "function") {
      posRafId = requestAnimationFrame(() => {
        posRafId = null;
        if (!toastEl.hidden) syncPosition();
      });
    }

    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    const timeoutMs = opts?.durationMs || (opts?.actionLabel ? 6500 : errFlag ? 6000 : 2600);
    timerId = setTimeout(() => {
      timerId = null;
      hide();
    }, timeoutMs);
  }

  return {
    show,
    hide,
    syncPosition,
    isVisible: () => Boolean(toastEl && !toastEl.hidden),
  };
}
