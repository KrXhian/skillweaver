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
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampPan,
  clampZoom,
  computeFitScale,
  computeZoomAroundPoint,
  createImageViewer,
  isSvgImageSource,
  prefixSvgIds,
} from "../../ui/app/image-viewer.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function makeFakeElement(tag = "div", id = "") {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    isConnected: true,
    style: {},
    dataset: {},
    children,
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        const next = force === undefined ? !classes.has(c) : Boolean(force);
        if (next) classes.add(c);
        else classes.delete(c);
        return next;
      },
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    appendChild: (child) => {
      children.push(child);
      child.parentNode = el;
      return child;
    },
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 700 }),
    addEventListener: (type, fn, opts) => {
      const key = `${type}:${Boolean(typeof opts === "object" ? opts?.capture : opts)}`;
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(fn);
    },
    removeEventListener: (type, fn, opts) => {
      const key = `${type}:${Boolean(typeof opts === "object" ? opts?.capture : opts)}`;
      const list = listeners.get(key);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatch: (type, ev = {}, capture = false) => {
      const key = `${type}:${Boolean(capture)}`;
      const list = [...(listeners.get(key) || [])];
      for (const fn of list) fn(ev);
    },
    listenerCount: () => {
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
    focus: () => {
      if (globalThis.document) globalThis.document.activeElement = el;
    },
    cloneNode: () => makeFakeElement(tag, id),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  Object.defineProperty(el, "innerHTML", {
    get: () => el._html || "",
    set: (v) => {
      el._html = v;
      if (v === "") children.length = 0;
    },
  });
  return el;
}

test("computeFitScale: raster never upscales; SVG/Mermaid scales up for wide, tall, and small", () => {
  // Small raster stays at 100%
  assert.equal(
    computeFitScale({ naturalWidth: 300, naturalHeight: 200, viewportWidth: 1000, viewportHeight: 700, allowUpscale: false }),
    1
  );
  // Wide raster scales down to fit width (1000 - 96 = 904)
  const wideRaster = computeFitScale({
    naturalWidth: 1808,
    naturalHeight: 400,
    viewportWidth: 1000,
    viewportHeight: 700,
    allowUpscale: false,
  });
  assert.ok(Math.abs(wideRaster - 0.5) < 0.001);
  // Tall raster scales down to fit height (700 - 116 = 584)
  const tallRaster = computeFitScale({
    naturalWidth: 400,
    naturalHeight: 1168,
    viewportWidth: 1000,
    viewportHeight: 700,
    allowUpscale: false,
  });
  assert.ok(Math.abs(tallRaster - 0.5) < 0.001);
  // Small SVG/Mermaid upscales to fill window
  const smallSvg = computeFitScale({
    naturalWidth: 200,
    naturalHeight: 100,
    viewportWidth: 1000,
    viewportHeight: 700,
    allowUpscale: true,
  });
  assert.ok(Math.abs(smallSvg - 904 / 200) < 0.001);
});

test("clampZoom enforces 10% to 800% while always permitting Fit", () => {
  assert.equal(clampZoom(0.01, 1), MIN_ZOOM);
  assert.equal(clampZoom(20, 1), MAX_ZOOM);
  assert.equal(clampZoom(0.05, 0.05), 0.05);
  assert.equal(clampZoom(12, 12), 12);
});

test("computeZoomAroundPoint keeps world point under pointer stationary", () => {
  const viewportWidth = 1000;
  const viewportHeight = 800;
  const scale = 1.2;
  const nextScale = 2.4;
  const panX = 35;
  const panY = -20;
  const pointerX = 720;
  const pointerY = 260;

  const worldXBefore = (pointerX - (viewportWidth / 2 + panX)) / scale;
  const worldYBefore = (pointerY - (viewportHeight / 2 + panY)) / scale;

  const next = computeZoomAroundPoint({
    scale,
    nextScale,
    panX,
    panY,
    pointerX,
    pointerY,
    viewportWidth,
    viewportHeight,
  });

  const worldXAfter = (pointerX - (viewportWidth / 2 + next.panX)) / nextScale;
  const worldYAfter = (pointerY - (viewportHeight / 2 + next.panY)) / nextScale;

  assert.ok(Math.abs(worldXBefore - worldXAfter) < 1e-9);
  assert.ok(Math.abs(worldYBefore - worldYAfter) < 1e-9);
});

test("clampPan keeps picture partially visible and prevents dragging offscreen", () => {
  const res = clampPan({
    panX: 5000,
    panY: -5000,
    mediaWidth: 400,
    mediaHeight: 300,
    viewportWidth: 1000,
    viewportHeight: 700,
    minVisiblePx: 64,
  });
  // Right edge keeps at least 64px in view: (1000 + 400)/2 - 64 = 636
  assert.equal(res.panX, 636);
  // Top edge keeps at least 64px in view: -((700 + 300)/2 - 64) = -436
  assert.equal(res.panY, -436);
});

test("prefixSvgIds rewrites colliding ids, href, url(#...), aria refs, and style selectors", () => {
  const styleNode = makeFakeElement("style");
  styleNode.textContent = "#g1 path { fill: url(#grad); }";
  const grad = makeFakeElement("linearGradient", "grad");
  grad.setAttribute("id", "grad");
  const g1 = makeFakeElement("g", "g1");
  g1.setAttribute("id", "g1");
  g1.setAttribute("fill", "url(#grad)");
  const useNode = makeFakeElement("use");
  useNode.setAttribute("href", "#g1");
  const svg = makeFakeElement("svg");
  svg.setAttribute("aria-labelledby", "g1");
  svg.querySelectorAll = (sel) => {
    if (sel === "[id]") return [grad, g1];
    if (sel === "*") return [styleNode, grad, g1, useNode];
    return [];
  };

  prefixSvgIds(svg, "sw-iv-7-");
  assert.equal(grad.getAttribute("id"), "sw-iv-7-grad");
  assert.equal(g1.getAttribute("id"), "sw-iv-7-g1");
  assert.equal(g1.getAttribute("fill"), "url(#sw-iv-7-grad)");
  assert.equal(useNode.getAttribute("href"), "#sw-iv-7-g1");
  assert.equal(svg.getAttribute("aria-labelledby"), "sw-iv-7-g1");
  assert.equal(styleNode.textContent, "#sw-iv-7-g1 path { fill: url(#sw-iv-7-grad); }");
});

test("Image viewer lifecycle: close methods, drag-release guard, focus trap, scroll restore, and zero leaked listeners", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const winObj = makeFakeElement("window");
  winObj.innerWidth = 1000;
  winObj.innerHeight = 700;
  const triggerBtn = makeFakeElement("button", "trigger");
  const scrollEl = { scrollTop: 342 };

  const stageEl = makeFakeElement("div");
  const zoomOutBtn = makeFakeElement("button", "image-viewer-zoom-out");
  const percentEl = makeFakeElement("span", "image-viewer-percent");
  const zoomInBtn = makeFakeElement("button", "image-viewer-zoom-in");
  const fitBtn = makeFakeElement("button", "image-viewer-fit");
  const closeBtn = makeFakeElement("button", "image-viewer-close");
  const overlayEl = makeFakeElement("div", "image-viewer-overlay");
  overlayEl.hidden = true;
  const map = {
    ".image-viewer-stage": stageEl,
    "#image-viewer-zoom-out": zoomOutBtn,
    "#image-viewer-percent": percentEl,
    "#image-viewer-zoom-in": zoomInBtn,
    "#image-viewer-fit": fitBtn,
    "#image-viewer-close": closeBtn,
  };
  overlayEl.querySelector = (sel) => map[sel] || null;

  globalThis.window = winObj;
  globalThis.document = {
    activeElement: triggerBtn,
    createElement: (tag) => makeFakeElement(tag),
  };
  const rafQueue = [];
  globalThis.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {
    rafQueue.length = 0;
  };
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const fn = rafQueue.shift();
      fn();
    }
  };

  try {
    const viewer = createImageViewer({ overlayEl, scrollContainerEl: scrollEl });
    assert.equal(viewer.isOpen(), false);
    assert.equal(winObj.listenerCount(), 0);

    // Open raster image
    assert.equal(
      viewer.open({
        kind: "image",
        src: "data:image/png;base64,AAA",
        alt: "Photo",
        naturalWidth: 1600,
        naturalHeight: 900,
        isSvg: false,
        triggerEl: triggerBtn,
      }),
      true
    );
    assert.equal(viewer.isOpen(), true);
    assert.equal(overlayEl.hidden, false);
    assert.equal(globalThis.document.activeElement, closeBtn);
    assert.ok(winObj.listenerCount() > 0);

    // Tab traps inside viewer buttons
    let prevented = false;
    winObj.dispatch(
      "keydown",
      { key: "Tab", shiftKey: false, preventDefault: () => (prevented = true), stopPropagation: () => {}, stopImmediatePropagation: () => {} },
      true
    );
    assert.equal(prevented, true);
    assert.equal(globalThis.document.activeElement, zoomOutBtn);

    // Shift+Tab cycles backward
    winObj.dispatch(
      "keydown",
      { key: "Tab", shiftKey: true, preventDefault: () => {}, stopPropagation: () => {}, stopImmediatePropagation: () => {} },
      true
    );
    assert.equal(globalThis.document.activeElement, closeBtn);

    // Ctrl+wheel zooms viewer and prevents page/note zoom
    const beforeScale = viewer.getState().scale;
    let wheelPrevented = false;
    let wheelStopped = false;
    winObj.dispatch(
      "wheel",
      {
        ctrlKey: true,
        deltaY: -120,
        clientX: 500,
        clientY: 350,
        preventDefault: () => (wheelPrevented = true),
        stopPropagation: () => (wheelStopped = true),
      },
      true
    );
    assert.equal(wheelPrevented, true);
    assert.equal(wheelStopped, true);
    assert.ok(viewer.getState().scale > beforeScale);

    // Dragging starting on backdrop and releasing on backdrop must NOT close
    stageEl.dispatch("pointerdown", { button: 0, pointerId: 1, clientX: 100, clientY: 100, target: stageEl });
    stageEl.dispatch("pointermove", { pointerId: 1, clientX: 180, clientY: 150, target: stageEl });
    stageEl.dispatch("pointerup", { pointerId: 1, clientX: 180, clientY: 150, target: stageEl });
    assert.equal(viewer.isOpen(), true);

    // Plain backdrop click (no drag) closes and restores focus + scroll + removes all listeners
    scrollEl.scrollTop = 999; // Simulate stray scroll change
    stageEl.dispatch("pointerdown", { button: 0, pointerId: 2, clientX: 50, clientY: 50, target: stageEl });
    stageEl.dispatch("pointerup", { pointerId: 2, clientX: 50, clientY: 50, target: stageEl });
    assert.equal(viewer.isOpen(), false);
    assert.equal(overlayEl.hidden, true);
    assert.equal(globalThis.document.activeElement, triggerBtn);
    assert.equal(scrollEl.scrollTop, 342);
    assert.equal(winObj.listenerCount(), 0);
    assert.equal(stageEl.listenerCount(), 0);

    // Escape closes
    viewer.open({ kind: "image", src: "blob:abc", naturalWidth: 200, naturalHeight: 200, triggerEl: triggerBtn });
    winObj.dispatch("keydown", { key: "Escape", preventDefault: () => {}, stopPropagation: () => {}, stopImmediatePropagation: () => {} }, true);
    assert.equal(viewer.isOpen(), false);
    assert.equal(winObj.listenerCount(), 0);

    // Close button closes
    viewer.open({ kind: "image", src: "blob:abc", naturalWidth: 200, naturalHeight: 200, triggerEl: triggerBtn });
    closeBtn.dispatch("click", { stopPropagation: () => {} });
    assert.equal(viewer.isOpen(), false);
    assert.equal(winObj.listenerCount(), 0);

    // External close (note/folder/disk change) clears everything without errors
    viewer.open({ kind: "image", src: "blob:abc", naturalWidth: 200, naturalHeight: 200, triggerEl: triggerBtn });
    viewer.close({ restoreFocus: false, restoreScroll: false });
    assert.equal(viewer.isOpen(), false);
    assert.equal(winObj.listenerCount(), 0);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test("Image and Mermaid zoom triggers, Read Mode CSS, and SVG detection", () => {
  assert.equal(isSvgImageSource("", "assets/diagram.svg"), true);
  assert.equal(isSvgImageSource("data:image/svg+xml;base64,abc", ""), true);
  assert.equal(isSvgImageSource("blob:http://local/123", "photo.png"), false);

  const cardsJs = read("ui/editor/cards.js");
  const mermaidJs = read("ui/mermaid.js");
  const editorCss = read("ui/styles/editor.css");
  const appJs = read("ui/app.js");

  // Picture zoom button is added before Caption; Mermaid zoom button before Copy
  assert.ok(cardsJs.indexOf("actionsBar.appendChild(zoomBtn);") < cardsJs.indexOf("actionsBar.appendChild(captionBtn);"));
  assert.ok(cardsJs.indexOf("actions.appendChild(zoomBtn);") < cardsJs.indexOf("actions.appendChild(copyBtn);"));
  // Mermaid hydration syncs zoom button visibility
  assert.match(mermaidJs, /cardZoomBtn\.hidden\s*=\s*!\(res\.ok\s*&&\s*slot\.querySelector\("svg"\)\)/);
  // Read Mode hides only caption and delete, never wholesale .image-actions-bar
  assert.doesNotMatch(editorCss, /\.blocks-container\.is-read-mode\s+\.image-actions-bar/);
  assert.match(editorCss, /\.blocks-container\.is-read-mode\s+\.image-caption-btn/);
  assert.match(editorCss, /\.blocks-container\.is-read-mode\s+\.image-delete-btn/);
  assert.match(editorCss, /\.blocks-container\.is-read-mode\s+\.image-zoom-btn/);
  assert.match(editorCss, /\.blocks-container\.is-read-mode\s+\.mermaid-zoom-btn/);
  // Auto-close wired into note/folder/vault switches and conflict/reload
  assert.match(appJs, /applyOpenedNotePayload\(payload\)\s*\{\s*imageViewer\.close/);
  assert.match(appJs, /closeImageViewer:\s*\(\)\s*=>\s*imageViewer\.close/);
});

test("P2-1, P2-2, and P3 regressions: deferred pointer capture, stage dblclick toggle, Read Mode Mermaid buttons, and 375px topbar", () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const winObj = makeFakeElement("window");
  winObj.innerWidth = 1000;
  winObj.innerHeight = 700;
  const captured = [];
  const released = [];
  const stageEl = makeFakeElement("div");
  stageEl.setPointerCapture = (id) => captured.push(id);
  stageEl.releasePointerCapture = (id) => released.push(id);
  const zoomOutBtn = makeFakeElement("button", "image-viewer-zoom-out");
  const percentEl = makeFakeElement("span", "image-viewer-percent");
  const zoomInBtn = makeFakeElement("button", "image-viewer-zoom-in");
  const fitBtn = makeFakeElement("button", "image-viewer-fit");
  const closeBtn = makeFakeElement("button", "image-viewer-close");
  const overlayEl = makeFakeElement("div", "image-viewer-overlay");
  overlayEl.hidden = true;
  const map = {
    ".image-viewer-stage": stageEl,
    "#image-viewer-zoom-out": zoomOutBtn,
    "#image-viewer-percent": percentEl,
    "#image-viewer-zoom-in": zoomInBtn,
    "#image-viewer-fit": fitBtn,
    "#image-viewer-close": closeBtn,
  };
  overlayEl.querySelector = (sel) => map[sel] || null;

  globalThis.window = winObj;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => {
      const el = makeFakeElement(tag);
      el.getBoundingClientRect = () => {
        const w = parseFloat(el.style.width) || 0;
        const h = parseFloat(el.style.height) || 0;
        const l = parseFloat(el.style.left) || 0;
        const t = parseFloat(el.style.top) || 0;
        return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h };
      };
      return el;
    },
  };
  const rafQueue = [];
  globalThis.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {
    rafQueue.length = 0;
  };
  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const fn = rafQueue.shift();
      fn();
    }
  };

  try {
    const viewer = createImageViewer({ overlayEl });
    const makeSvg = (w, h) => {
      const s = makeFakeElement("svg");
      s.setAttribute("viewBox", `0 0 ${w} ${h}`);
      s.cloneNode = () => makeFakeElement("svg");
      return s;
    };

    const cases = [
      { label: "PNG", open: { kind: "image", src: "blob:p", naturalWidth: 1024, naturalHeight: 664, isSvg: false }, expectFitPct: "88%" },
      { label: "SVG", open: { kind: "image", src: "blob:s", naturalWidth: 384, naturalHeight: 164, isSvg: true }, expectFitPct: "235%" },
      { label: "Mermaid", open: { kind: "mermaid", svgEl: makeSvg(208, 52), title: "Flow" }, expectFitPct: "435%" },
    ];

    for (const c of cases) {
      captured.length = 0;
      released.length = 0;
      assert.equal(viewer.open(c.open), true, c.label);
      assert.equal(percentEl.textContent, c.expectFitPct, `${c.label} fit`);

      // Stationary pointerdown/pointerup must NOT capture pointer
      stageEl.dispatch("pointerdown", { button: 0, pointerId: 7, clientX: 500, clientY: 350, target: stageEl.children[0] });
      stageEl.dispatch("pointerup", { button: 0, pointerId: 7, clientX: 500, clientY: 350, target: stageEl.children[0] });
      assert.deepEqual(captured, [], `${c.label} should not capture on click`);

      // Double-click targeted at stageEl inside media bounds toggles Fit -> 100% -> Fit
      stageEl.dispatch("dblclick", { clientX: 500, clientY: 350, target: stageEl, preventDefault: () => {}, stopPropagation: () => {} });
      flushRaf();
      assert.equal(percentEl.textContent, "100%", `${c.label} dblclick to 100%`);
      stageEl.dispatch("dblclick", { clientX: 500, clientY: 350, target: stageEl, preventDefault: () => {}, stopPropagation: () => {} });
      flushRaf();
      assert.equal(percentEl.textContent, c.expectFitPct, `${c.label} dblclick back to Fit`);

      // Double-click outside media bounds does NOT toggle zoom
      stageEl.dispatch("dblclick", { clientX: 5, clientY: 5, target: stageEl, preventDefault: () => {}, stopPropagation: () => {} });
      flushRaf();
      assert.equal(percentEl.textContent, c.expectFitPct, `${c.label} backdrop dblclick ignored`);

      // Dragging beyond threshold DOES capture and release pointer
      stageEl.dispatch("pointerdown", { button: 0, pointerId: 9, clientX: 500, clientY: 350, target: stageEl });
      stageEl.dispatch("pointermove", { pointerId: 9, clientX: 540, clientY: 370, target: stageEl });
      assert.deepEqual(captured, [9], `${c.label} captures during drag`);
      stageEl.dispatch("pointerup", { pointerId: 9, clientX: 540, clientY: 370, target: stageEl });
      assert.deepEqual(released, [9], `${c.label} releases after drag`);

      viewer.close();
    }
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }

  // P2-2: Read Mode hides math edit/done buttons and Mermaid edit button, NOT Mermaid zoom or copy
  const editorCss = read("ui/styles/editor.css");
  assert.match(
    editorCss,
    /\.blocks-container\.is-read-mode\s+\.math-card-btn:not\(\.math-copy-btn\):not\(\.mermaid-zoom-btn\):not\(\.mermaid-copy-btn\)/
  );
  assert.match(editorCss, /\.blocks-container\.is-read-mode\s+\.mermaid-edit-btn/);

  // P3: Narrow desktop website topbar media query prevents overflow at 360px client width
  const docsCss = read("docs/styles.css");
  assert.match(docsCss, /@media\s*\(max-width:\s*480px\)\s*\{[\s\S]*?\.topbar-inner[\s\S]*?\.nav-right/);
});
