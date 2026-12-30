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
import { FrobblyFabController, PondFrogController } from "../../ui/app/frobbly-fab.js";

function createFakeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    contains: (name) => set.has(name),
  };
}

function createFakeEnv() {
  const listeners = new Map();
  const makeTarget = () => ({
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, evt = {}) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn(evt);
      }
    },
  });

  const doc = makeTarget();
  doc.hidden = false;
  doc.hasFocus = () => true;

  const win = makeTarget();
  win.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });

  const scheduled = [];
  let nextId = 1;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  const origRandom = Math.random;
  const origNow = Date.now;

  let nowMs = 1000;
  Date.now = () => nowMs;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.setTimeout = (fn, delay) => {
    const id = nextId++;
    scheduled.push({ id, fn, delay, at: nowMs + delay, cancelled: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const entry = scheduled.find((t) => t.id === id);
    if (entry) entry.cancelled = true;
  };

  function advanceBy(ms) {
    const target = nowMs + ms;
    while (true) {
      const pending = scheduled
        .filter((t) => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      if (!pending.length) break;
      const next = pending[0];
      next.cancelled = true;
      nowMs = next.at;
      next.fn();
    }
    nowMs = target;
  }

  function restore() {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.document = origDocument;
    globalThis.window = origWindow;
    Math.random = origRandom;
    Date.now = origNow;
  }

  return { doc, win, advanceBy, restore, pendingCount: () => scheduled.filter((t) => !t.cancelled).length };
}

test("FrobblyFabController completes both closures on double-blink and pauses on blur/idle/hidden", () => {
  const env = createFakeEnv();
  try {
    Math.random = () => 0;
    const transitions = [];
    const frogSvgEl = {
      classList: {
        ...createFakeClassList(),
        add(name) {
          transitions.push(`+${name}`);
        },
        remove(name) {
          transitions.push(`-${name}`);
        },
      },
    };
    const wrapEl = { hidden: false };
    const btnEl = { addEventListener() {} };

    const ctrl = new FrobblyFabController({ wrapEl, btnEl, frogSvgEl });
    // Constructor must not eagerly start blink timers before startup renders the vault.
    assert.equal(env.pendingCount(), 0);

    ctrl.updateVisibility();
    assert.equal(env.pendingCount(), 1);

    // First blink (at 2600ms, open at 2725ms) + second blink (at 2855ms, open at 2965ms)
    env.advanceBy(3100);
    assert.deepEqual(transitions, [
      "+is-blinking",
      "-is-blinking",
      "+is-blinking",
      "-is-blinking",
    ]);

    // Blur must cancel all pending timers immediately.
    env.win.emit("blur");
    assert.equal(env.pendingCount(), 0);

    // Refocus resumes once.
    env.win.emit("focus");
    assert.equal(env.pendingCount(), 1);

    // Inactivity past 4s pauses timers once the next scheduled check sees >4s elapsed.
    env.advanceBy(6000);
    assert.equal(env.pendingCount(), 0);
  } finally {
    env.restore();
  }
});

test("FrobblyFabController pauses blinking before 6.5s idle settle and resumes on wake input", () => {
  const env = createFakeEnv();
  try {
    Math.random = () => 0;
    const ctrl = new FrobblyFabController({
      wrapEl: { hidden: false },
      btnEl: { addEventListener() {} },
      frogSvgEl: { classList: createFakeClassList() },
    });
    ctrl.updateVisibility();
    assert.equal(env.pendingCount(), 1);

    // By 6,000ms idle (before a 6.5s settle), no blink timer remains armed.
    env.advanceBy(6000);
    assert.equal(env.pendingCount(), 0);

    // Wake input re-arms blinking once.
    env.doc.emit("pointermove");
    assert.equal(env.pendingCount(), 1);

    // Stays paused again before 6.5s of renewed inactivity.
    env.advanceBy(6000);
    assert.equal(env.pendingCount(), 0);
  } finally {
    env.restore();
  }
});

test("FrobblyFabController stops blinking immediately in Performance mode and resumes after", () => {
  const env = createFakeEnv();
  try {
    let perfMode = false;
    const ctrl = new FrobblyFabController(
      {
        wrapEl: { hidden: false },
        btnEl: { addEventListener() {} },
        frogSvgEl: { classList: createFakeClassList() },
      },
      { isPerformanceMode: () => perfMode }
    );
    ctrl.updateVisibility();
    assert.equal(env.pendingCount(), 1);

    perfMode = true;
    ctrl.updateVisibility();
    assert.equal(env.pendingCount(), 0);

    perfMode = false;
    ctrl.updateVisibility();
    assert.equal(env.pendingCount(), 1);
  } finally {
    env.restore();
  }
});

test("PondFrogController has zero idle timers, hops on click, and respects Performance mode", () => {
  const env = createFakeEnv();
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  let rafQueue = [];
  let rafId = 1;
  globalThis.requestAnimationFrame = (fn) => {
    const id = rafId++;
    rafQueue.push({ id, fn });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue = rafQueue.filter((item) => item.id !== id);
  };

  try {
    let perfMode = false;
    let transform = "translate(22 39)";
    const attrs = new Map([["transform", transform]]);
    const frogEl = {
      addEventListener() {},
      setAttribute(k, v) {
        attrs.set(k, v);
        if (k === "transform") transform = v;
      },
    };
    const bodyEl = { style: { transform: "" } };
    const rippleEl = { style: { opacity: "0" }, setAttribute() {} };
    const speechEl = { hidden: true, textContent: "", style: {} };

    const pond = new PondFrogController(
      { frogEl, bodyEl, rippleEl, speechEl },
      { isPerformanceMode: () => perfMode }
    );
    assert.equal(env.pendingCount(), 0);
    assert.equal(rafQueue.length, 0);

    // Click triggers hop animation via rAF.
    pond.hop();
    assert.equal(rafQueue.length, 1);

    // Turning on Performance mode immediately cancels animation and hides speech.
    perfMode = true;
    pond.syncMode();
    assert.equal(rafQueue.length, 0);
    assert.equal(speechEl.hidden, true);
    assert.equal(env.pendingCount(), 0);

    // Clicking while Performance mode is on is a complete no-op.
    const posBefore = transform;
    pond.hop();
    assert.equal(rafQueue.length, 0);
    assert.equal(transform, posBefore);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
    env.restore();
  }
});
