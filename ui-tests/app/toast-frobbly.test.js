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
import { createToastController } from "../../ui/app/toast.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

function makeFakeClassList() {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); },
    remove(...names) { for (const n of names) set.delete(n); },
    toggle(name, force) {
      const next = force === undefined ? !set.has(name) : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      return next;
    },
    contains(name) { return set.has(name); },
  };
}

function makeFakeEl(tag = "div") {
  const props = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    classList: makeFakeClassList(),
    hidden: false,
    textContent: "",
    offsetWidth: 220,
    children: [],
    style: {
      right: "",
      bottom: "",
      setProperty(k, v) { props.set(k, v); },
      getPropertyValue(k) { return props.get(k) || ""; },
      removeProperty(k) { props.delete(k); },
    },
    rect: { left: 1112, top: 712, right: 1160, bottom: 760, width: 48, height: 48 },
    getBoundingClientRect() { return this.rect; },
    appendChild(child) { this.children.push(child); },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    async trigger(ev) {
      for (const fn of listeners.get(ev) || []) await fn();
    },
    focus() { throw new Error("Toast must never steal focus"); },
  };
  return el;
}

function withFakeEnv(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevGcs = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;

  let nextTimerId = 1;
  const timers = new Map();
  const listeners = new Map();

  globalThis.document = {
    body: {},
    createElement: (tag) => makeFakeEl(tag),
    querySelector: () => null,
  };
  globalThis.window = {
    innerWidth: 1180,
    innerHeight: 780,
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    removeEventListener(ev) { listeners.delete(ev); },
  };
  globalThis.getComputedStyle = () => ({ display: "flex", visibility: "visible" });
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.setTimeout = (cb, ms) => {
    const id = nextTimerId++;
    timers.set(id, { cb, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  try {
    return fn({
      timers,
      flushLastTimer() {
        const entries = Array.from(timers.entries());
        if (!entries.length) return;
        const [id, entry] = entries[entries.length - 1];
        timers.delete(id);
        entry.cb();
      },
      listeners,
    });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.getComputedStyle = prevGcs;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
}

test("Frobbly toast supports normal, warning, and error styles and keeps error text legible", () => {
  const overlaysCss = read("ui/styles/overlays.css");
  const warnBlock = overlaysCss.match(/\.toast\.toast-warning\s*\{[^}]*\}/)?.[0] || "";
  const errBlock = overlaysCss.match(/\.toast\.error\s*\{[^}]*\}/)?.[0] || "";
  assert.match(warnBlock, /color-mix\(in srgb,\s*var\(--danger\) 12%,\s*var\(--bg-popover\)\)/);
  assert.match(warnBlock, /color-mix\(in srgb,\s*var\(--danger\) 45%,\s*var\(--bg-popover\)\)/);
  assert.match(warnBlock, /color:\s*var\(--text-primary\)/);
  assert.match(errBlock, /color-mix\(in srgb,\s*var\(--danger\) 12%,\s*var\(--bg-popover\)\)/);
  assert.match(errBlock, /--toast-border:\s*var\(--danger\)/);
  assert.match(errBlock, /color:\s*var\(--text-primary\)/);
  assert.doesNotMatch(errBlock, /color:\s*var\(--danger\)/);

  withFakeEnv(({ flushLastTimer }) => {
    const toastEl = makeFakeEl("div");
    toastEl.hidden = true;
    const wrapEl = makeFakeEl("div");
    const btnEl = makeFakeEl("button");
    const ctrl = createToastController({ toastEl, frobblyWrapEl: wrapEl, frobblyBtnEl: btnEl });

    ctrl.show("Saved!");
    assert.equal(toastEl.classList.contains("error"), false);
    assert.equal(toastEl.classList.contains("toast-warning"), false);
    assert.equal(toastEl.classList.contains("has-tail"), true);
    assert.equal(wrapEl.classList.contains("is-talking"), true);
    assert.equal(toastEl.style.right, "20px");
    assert.equal(toastEl.style.bottom, "80px"); // 780 - 712 + 12 = 80
    assert.equal(toastEl.style.getPropertyValue("--toast-tail-right"), "19px"); // (1160 - 1136) - 5

    ctrl.show("Read Mode is on. This note is locked.", false, { tone: "warning" });
    assert.equal(toastEl.classList.contains("error"), false);
    assert.equal(toastEl.classList.contains("toast-warning"), true);

    ctrl.show("Failed to write note", true);
    assert.equal(toastEl.classList.contains("error"), true);
    assert.equal(toastEl.classList.contains("toast-warning"), false);

    flushLastTimer();
    assert.equal(toastEl.hidden, true);
    assert.equal(toastEl.classList.contains("has-tail"), false);
    assert.equal(toastEl.classList.contains("error"), false);
    assert.equal(wrapEl.classList.contains("is-talking"), false);
    assert.equal(toastEl.style.right, "");
    assert.equal(toastEl.style.bottom, "");
  });
});

test("Frobbly toast hides tail and removes is-talking when Frobbly is hidden or covered by dialog", () => {
  withFakeEnv(() => {
    const toastEl = makeFakeEl("div");
    toastEl.hidden = true;
    const wrapEl = makeFakeEl("div");
    const btnEl = makeFakeEl("button");
    let covered = false;
    const ctrl = createToastController({
      toastEl,
      frobblyWrapEl: wrapEl,
      frobblyBtnEl: btnEl,
      isCoveredByDialog: () => covered,
    });

    // Visible and uncovered -> tail + is-talking
    ctrl.show("Hello");
    assert.equal(toastEl.classList.contains("has-tail"), true);
    assert.equal(wrapEl.classList.contains("is-talking"), true);

    // Frobbly hidden while toast is visible -> drops tail and is-talking at once
    wrapEl.hidden = true;
    ctrl.syncPosition();
    assert.equal(toastEl.classList.contains("has-tail"), false);
    assert.equal(wrapEl.classList.contains("is-talking"), false);
    assert.equal(toastEl.style.right, "");
    assert.equal(toastEl.style.bottom, "");

    // Frobbly shown again -> restores tail and is-talking
    wrapEl.hidden = false;
    ctrl.syncPosition();
    assert.equal(toastEl.classList.contains("has-tail"), true);
    assert.equal(wrapEl.classList.contains("is-talking"), true);

    // Covered by dialog (e.g., Settings modal) -> drops tail and is-talking
    covered = true;
    ctrl.syncPosition();
    assert.equal(toastEl.classList.contains("has-tail"), false);
    assert.equal(wrapEl.classList.contains("is-talking"), false);
  });
});

test("Frobbly toast restarts timer on back-to-back messages and action button clears is-talking", async () => {
  await withFakeEnv(async ({ timers, flushLastTimer }) => {
    const toastEl = makeFakeEl("div");
    toastEl.hidden = true;
    const wrapEl = makeFakeEl("div");
    const btnEl = makeFakeEl("button");
    const ctrl = createToastController({ toastEl, frobblyWrapEl: wrapEl, frobblyBtnEl: btnEl });

    ctrl.show("First message", false, { durationMs: 2000 });
    assert.equal(timers.size, 1);
    ctrl.show("Second message", false, { durationMs: 4000 });
    assert.equal(timers.size, 1, "Back-to-back message must replace previous timer");
    assert.equal(wrapEl.classList.contains("is-talking"), true);
    flushLastTimer();
    assert.equal(toastEl.hidden, true);
    assert.equal(wrapEl.classList.contains("is-talking"), false);

    let acted = false;
    ctrl.show("Deleted note", false, {
      actionLabel: "Undo",
      onAction: () => { acted = true; },
    });
    const actionBtn = toastEl.children.find((c) => c.className === "toast-action-btn");
    assert.ok(actionBtn, "Action button should be rendered");
    await actionBtn.trigger("click");
    assert.equal(acted, true);
    assert.equal(toastEl.hidden, true);
    assert.equal(wrapEl.classList.contains("is-talking"), false);
  });
});

test("Read Mode messages and shell CSS talking rules match spec", () => {
  const appJs = read("ui/app.js");
  const shellCss = read("ui/styles/shell.css");
  const overlaysCss = read("ui/styles/overlays.css");
  const html = read("ui/index.html");

  assert.match(html, /<div id="toast" class="toast" hidden role="status"><\/div>/);
  assert.match(overlaysCss, /\.toast\s*\{[^}]*bottom:\s*112px;/);
  assert.match(appJs, /message = "Read Mode is on\. Turn it off to edit\."[\s\S]*tone: "warning"[\s\S]*actionLabel: "Turn off"/);
  assert.match(appJs, /showToast\("Read Mode is on\. This note is locked\.", false, \{ tone: "warning" \}\)/);
  assert.match(appJs, /showToast\("Read Mode is off\. You can edit again\."\)/);
  assert.match(shellCss, /\.frobbly-wrap\.is-talking \.frog-mouth-closed/);
  assert.match(shellCss, /\.frobbly-wrap\.is-talking \.frog-mouth-open/);
  assert.match(shellCss, /\.frobbly-wrap\.is-talking \.frobbly-pill[\s\S]*visibility:\s*hidden;/);
});

test("Error toast without action button or durationMs stays 6 seconds; other defaults unchanged", () => {
  withFakeEnv(({ timers }) => {
    const toastEl = makeFakeEl("div");
    toastEl.hidden = true;
    const ctrl = createToastController({ toastEl });

    const lastDelay = () => Array.from(timers.values()).pop()?.ms;

    ctrl.show("Normal message");
    assert.equal(lastDelay(), 2600);

    ctrl.show("Warning message", false, { tone: "warning" });
    assert.equal(lastDelay(), 2600);

    ctrl.show("Error message", true);
    assert.equal(lastDelay(), 6000);

    ctrl.show("Error with action", true, { actionLabel: "Retry", onAction: () => {} });
    assert.equal(lastDelay(), 6500);

    ctrl.show("Error with custom duration", true, { durationMs: 4200 });
    assert.equal(lastDelay(), 4200);
  });
});

test("Item 4: toast positions cleanly when Frobbly is hidden across docked, overlay, fullscreen graph, and dialog", () => {
  withFakeEnv(() => {
    globalThis.window.innerWidth = 1180;
    globalThis.window.innerHeight = 780;

    const makeBox = (rect, opts = {}) => {
      const el = makeFakeEl("div");
      el.rect = rect;
      el.hidden = Boolean(opts.hidden);
      el.childElementCount = opts.childElementCount ?? 0;
      el.getAttribute = (k) => (k === "data-mode" ? opts.dataMode || "" : null);
      el.querySelector = (sel) => opts.children?.[sel] || null;
      return el;
    };

    const toastEl = makeFakeEl("div");
    toastEl.hidden = true;
    const wrapEl = makeBox({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, { hidden: true });
    const btnEl = makeBox({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }, { hidden: true });
    const workspaceEl = makeBox({ left: 240, top: 40, right: 840, bottom: 752, width: 600, height: 712 });
    const statusBarEl = makeBox({ left: 240, top: 752, right: 840, bottom: 780, width: 600, height: 28 });

    // Docked AI panel at right 340px
    const aiComposer = makeBox({ left: 840, top: 640, right: 1180, bottom: 780, width: 340, height: 140 });
    const aiPanelEl = makeBox(
      { left: 840, top: 40, right: 1180, bottom: 780, width: 340, height: 740 },
      { children: { ".ai-composer": aiComposer } }
    );
    const graphSideHostEl = makeBox({ left: 840, top: 40, right: 1180, bottom: 780, width: 340, height: 740 }, { hidden: true });
    const graphLegend = makeBox({ left: 16, top: 644, right: 500, bottom: 764, width: 484, height: 120 }, { childElementCount: 20 });
    const graphZoom = makeBox({ left: 1030, top: 724, right: 1164, bottom: 764, width: 134, height: 40 });
    const graphViewEl = makeBox(
      { left: 0, top: 40, right: 1180, bottom: 780, width: 1180, height: 740 },
      { hidden: true, dataMode: "fullscreen", children: { "#graph-legend": graphLegend, ".graph-zoom-controls": graphZoom } }
    );

    let covered = false;
    const ctrl = createToastController({
      toastEl,
      frobblyWrapEl: wrapEl,
      frobblyBtnEl: btnEl,
      workspaceEl,
      statusBarEl,
      aiPanelEl,
      graphSideHostEl,
      graphViewEl,
      isCoveredByDialog: () => covered,
    });

    // 1. Docked AI panel: bottom-right of NOTE area (16px left of panel, 12px above status bar)
    ctrl.show("Docked AI note toast");
    assert.equal(toastEl.classList.contains("has-tail"), false);
    assert.equal(toastEl.style.right, `${1180 - 840 + 16}px`);
    assert.equal(toastEl.style.bottom, `${780 - 752 + 12}px`);

    // 2. Overlay AI panel (left >= 200): sits cleanly left of panel, never covering API key/Show
    aiPanelEl.rect = { left: 380, top: 40, right: 720, bottom: 480, width: 340, height: 440 };
    aiPanelEl.classList.add("is-overlay");
    globalThis.window.innerWidth = 720;
    globalThis.window.innerHeight = 480;
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, `${720 - 380 + 16}px`);
    assert.equal(toastEl.style.bottom, "48px");
    assert.equal(toastEl.style.maxWidth, `${380 - 16 - 16}px`);

    // 2b. Overlay AI panel (left < 200): falls back 12px above composer
    aiPanelEl.rect = { left: 100, top: 40, right: 720, bottom: 480, width: 620, height: 440 };
    aiComposer.rect = { left: 100, top: 340, right: 720, bottom: 480, width: 620, height: 140 };
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, "20px");
    assert.equal(toastEl.style.bottom, `${480 - 340 + 12}px`);

    // 3. Overlay side graph (left >= 200): sits cleanly left of panel, never covering unlinked hint
    aiPanelEl.hidden = true;
    aiPanelEl.classList.remove("is-overlay");
    graphSideHostEl.hidden = false;
    graphSideHostEl.classList.add("is-overlay");
    graphSideHostEl.rect = { left: 380, top: 40, right: 720, bottom: 480, width: 340, height: 440 };
    const sideZoom = makeBox({ left: 460, top: 380, right: 700, bottom: 420, width: 240, height: 40 });
    const sideFooter = makeBox({ left: 380, top: 430, right: 720, bottom: 480, width: 340, height: 50 });
    graphSideHostEl.querySelector = (s) => (s === ".graph-zoom-controls" ? sideZoom : sideFooter);
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, `${720 - 380 + 16}px`);
    assert.equal(toastEl.style.bottom, "48px");

    // 3b. Overlay side graph (left < 200): falls back 12px above higher of zoom or footer
    graphSideHostEl.rect = { left: 100, top: 40, right: 720, bottom: 480, width: 620, height: 440 };
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, "20px");
    assert.equal(toastEl.style.bottom, `${480 - 380 + 12}px`);

    // 4. Fullscreen graph: 12px above higher of legend (644) or zoom (724) -> legend wins
    globalThis.window.innerWidth = 1180;
    globalThis.window.innerHeight = 780;
    graphSideHostEl.hidden = true;
    graphViewEl.hidden = false;
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, "20px");
    assert.equal(toastEl.style.bottom, `${780 - 644 + 12}px`);

    // 5. Settings/dialog open: clears inline styles to keep CSS fallback bottom: 112px
    covered = true;
    ctrl.syncPosition();
    assert.equal(toastEl.style.right, "");
    assert.equal(toastEl.style.bottom, "");
  });
});

test("toast MutationObserver ignores class mutations on frobblyWrapEl to prevent microtask loops", () => {
  const prevMO = globalThis.MutationObserver;
  let capturedCb = null;
  globalThis.MutationObserver = class {
    constructor(cb) { capturedCb = cb; }
    observe() {}
    disconnect() {}
  };
  try {
    withFakeEnv(() => {
      const toastEl = makeFakeEl("div");
      toastEl.hidden = true;
      const wrapEl = makeFakeEl("div");
      const btnEl = makeFakeEl("button");
      let addCount = 0;
      const origAdd = wrapEl.classList.add.bind(wrapEl.classList);
      wrapEl.classList.add = (...names) => {
        if (names.includes("is-talking")) addCount++;
        origAdd(...names);
      };
      const ctrl = createToastController({ toastEl, frobblyWrapEl: wrapEl, frobblyBtnEl: btnEl });
      ctrl.show("Hello Frobbly");
      assert.equal(addCount, 1);
      assert.ok(capturedCb, "MutationObserver callback should be installed");

      // Simulate Chromium queuing a class MutationRecord when is-talking is added
      capturedCb([{ type: "attributes", target: wrapEl, attributeName: "class" }]);
      assert.equal(addCount, 1, "class mutation on frobblyWrapEl must not re-enter syncPosition");

      // Real hidden change still updates position cleanly (no repeat add while visible)
      wrapEl.hidden = true;
      capturedCb([{ type: "attributes", target: wrapEl, attributeName: "hidden" }]);
      assert.equal(wrapEl.classList.contains("is-talking"), false);
      assert.equal(toastEl.classList.contains("has-tail"), false);
    });
  } finally {
    globalThis.MutationObserver = prevMO;
  }
});
