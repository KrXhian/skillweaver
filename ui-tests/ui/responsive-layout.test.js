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
import { createStatusHandlers } from "../../ui/app/status.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("Item 1: Frobbly padding is conditional, narrow note uses container queries, side graph supports overlay", () => {
  const editorCss = read("ui/styles/editor.css");
  const workspaceCss = read("ui/styles/workspace.css");
  const graphCss = read("ui/styles/graph.css");
  const fabJs = read("ui/app/frobbly-fab.js");

  // Default padding restored; large padding only when Frobbly button is visible
  // Keep opaque background on .editor-scroll to avoid non-opaque Dawn render-pass stalls while typing (P1-1)
  assert.match(editorCss, /\.editor-scroll\s*\{[^}]*padding:\s*36px 48px 96px 40px;/);
  assert.match(editorCss, /(?:^|\n)\.editor-scroll\s*\{[^}]*background:\s*var\(--bg-canvas\);/);
  assert.doesNotMatch(editorCss, /(?:^|\n)\.document-sheet\s*\{[^}]*(?:background|will-change)\s*:/);
  assert.doesNotMatch(editorCss, /(?:^|\n)\.blocks-container\s*\{[^}]*(?:background|will-change)\s*:/);
  assert.match(editorCss, /\.editor-stage\.wide-surface \.editor-scroll\s*\{[^}]*padding:\s*36px 56px 96px 36px;/);
  assert.match(editorCss, /html\.sw-fab-visible \.editor-scroll\s*\{[^}]*padding-right:\s*84px;\s*padding-bottom:\s*112px;/);
  assert.match(fabJs, /classList\.toggle\("sw-fab-visible",\s*!hide\)/);

  // Container queries scoped to editor pane and status bar
  assert.match(workspaceCss, /\.editor-stage\s*\{[^}]*container-name:\s*editor-pane;/);
  assert.match(editorCss, /@container editor-pane \(max-width:\s*600px\)/);
  assert.match(workspaceCss, /\.status-bar\s*\{[^}]*container-name:\s*status-bar;/);
  assert.match(workspaceCss, /@container status-bar \(max-width:\s*520px\)[\s\S]*#status-readtime/);
  assert.match(workspaceCss, /@container status-bar \(max-width:\s*440px\)[\s\S]*#status-chars/);
  assert.match(workspaceCss, /@container status-bar \(max-width:\s*370px\)[\s\S]*#status-tokens/);

  // Side graph can shrink to 260px and has overlay class
  assert.match(graphCss, /\.graph-side-host\s*\{[^}]*min-width:\s*260px;[^}]*flex:\s*0 1 auto;/);
  assert.match(graphCss, /\.graph-side-host\.is-overlay\s*\{[^}]*position:\s*absolute;/);
});

test("Item 2: top bar drag zone shrinks safely and breadcrumb hides ancestors before note name", () => {
  const shellCss = read("ui/styles/shell.css");
  assert.match(shellCss, /\.topbar-left\s*\{[^}]*flex:\s*0 1 auto;\s*min-width:\s*0;/);
  assert.doesNotMatch(shellCss, /\.topbar-left\s*\{[^}]*max-width:\s*52%;/);
  assert.match(shellCss, /\.topbar-drag-zone\s*\{[^}]*min-width:\s*12px;/);
  assert.match(shellCss, /@container topbar-drag \(max-width:\s*64px\)\s*\{\s*\.topbar-drag-pill\s*\{\s*display:\s*none;/);

  // Simulate DOM breadcrumb overflowing until vault + folder are hidden
  const makeNode = (tag) => {
    const cls = new Set();
    return {
      tag,
      hidden: false,
      textContent: "",
      title: "",
      dataset: {},
      className: "",
      children: [],
      scrollWidth: 0,
      clientWidth: 0,
      listeners: {},
      appendChild(c) { this.children.push(c); },
      addEventListener(ev, fn) { this.listeners[ev] = fn; },
      classList: { contains: (c) => cls.has(c) },
    };
  };

  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => {
      const f = makeNode("#fragment");
      return f;
    },
  };

  try {
    const bc = {
      innerHTML: "",
      title: "",
      clientWidth: 120,
      children: [],
      appendChild(frag) { this.children = frag.children.slice(); },
      querySelectorAll(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.filter((c) => c.className.split(/\s+/).includes(cls));
      },
      querySelector(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.find((c) => c.className.split(/\s+/).includes(cls)) || null;
      },
      get scrollWidth() {
        return this.children
          .filter((c) => !c.hidden)
          .reduce((sum, c) => sum + c.textContent.length * 8, 0);
      },
    };

    const status = createStatusHandlers({
      el: { breadcrumb: bc },
      state: { vault: { root_name: "vault" } },
      openFolderView: () => {},
    });

    status.renderBreadcrumb("00 - Start Here", "Words We Use.md");
    assert.equal(bc.title, "vault / 00 - Start Here / Words We Use.md");
    const ancestors = bc.querySelectorAll(".breadcrumb-ancestor");
    const current = bc.querySelector(".breadcrumb-current");
    assert.equal(ancestors.length, 2);
    assert.equal(ancestors[0].hidden, true);
    assert.equal(ancestors[1].hidden, true);
    assert.equal(current.hidden, false);
    // "Words We Use.md" (15 * 8 = 120) fits cleanly at 120 px
    assert.equal(current.textContent, "Words We Use.md");
    assert.equal(current.title, "vault / 00 - Start Here / Words We Use.md");

    // Tighter width: drops ".md" first so stem fits with zero dots
    bc.clientWidth = 104;
    status.fitBreadcrumb();
    assert.equal(ancestors[0].hidden, true);
    assert.equal(ancestors[1].hidden, true);
    assert.equal(current.textContent, "Words We Use");
    assert.equal(current.title, "vault / 00 - Start Here / Words We Use.md");
    assert.equal(bc.title, "vault / 00 - Start Here / Words We Use.md");

    // Very narrow width: stays at stem (CSS text-overflow: ellipsis adds one single ellipsis, never "....")
    bc.clientWidth = 64;
    status.fitBreadcrumb();
    assert.equal(current.textContent, "Words We Use");

    // Non-.md leaf stays as-is without throwing
    status.renderBreadcrumb("Folder", "Overview");
    assert.equal(bc.querySelector(".breadcrumb-current").textContent, "Overview");

    // Wide enough: restores ".md" and all ancestors
    status.renderBreadcrumb("00 - Start Here", "Words We Use.md");
    bc.clientWidth = 600;
    status.fitBreadcrumb();
    const wideAnc = bc.querySelectorAll(".breadcrumb-ancestor");
    assert.equal(wideAnc[0].hidden, false);
    assert.equal(wideAnc[1].hidden, false);
    assert.equal(bc.querySelector(".breadcrumb-current").textContent, "Words We Use.md");
  } finally {
    globalThis.document = origDoc;
  }
});

test("Item 3: auto-width table cells keep normal words unbroken, fill cell width, wrap long links around 320px, and keep custom widths fixed", () => {
  const editorCss = read("ui/styles/editor.css");
  assert.match(editorCss, /\.table-cell\s*\{[^}]*min-width:\s*84px;/);
  assert.match(editorCss, /\.table-cell-editable\s*\{[^}]*word-break:\s*normal;\s*overflow-wrap:\s*break-word;/);
  assert.match(editorCss, /\.block-table-wrap:not\(\.has-col-widths\) \.block-table-scroll\s*\{[^}]*container-type:\s*inline-size;/);
  assert.match(editorCss, /\.block-table:not\(\.has-col-widths\) \.table-cell-editable\s*\{[^}]*min-width:\s*100%;[^}]*max-width:\s*clamp\(220px,\s*calc\(100cqi - 100px\),\s*100cqi\);/);
  assert.match(editorCss, /\.block-table:not\(\.has-col-widths\):has\(tr > \.table-cell:nth-child\(3\)\):not\(:has\(tr > \.table-cell:nth-child\(4\)\)\) \.table-cell-editable\s*\{[^}]*max-width:\s*min\(320px,\s*max\(84px,\s*calc\(\(100cqi - 8px\) \/ 3\)\)\);/);
  assert.match(editorCss, /\.block-table:not\(\.has-col-widths\):has\(tr > \.table-cell:nth-child\(4\)\) \.table-cell-editable\s*\{[^}]*max-width:\s*min\(320px,\s*100cqi\);/);
  assert.match(editorCss, /\.block-table:not\(\.has-col-widths\) \.table-cell-editable a,[\s\S]*?\.page-link\s*\{[^}]*max-width:\s*min\(320px,\s*100%\);/);
  assert.match(editorCss, /\.block-table\.has-col-widths \.table-cell-editable\s*\{[^}]*overflow-wrap:\s*anywhere;\s*word-break:\s*break-word;/);
});

test("Fullscreen graph stats and legend counts use normal UI font", () => {
  const graphCss = read("ui/styles/graph.css");
  const statsBlock = graphCss.match(/\.graph-stats\s*\{[^}]*\}/)?.[0] || "";
  const countBlock = graphCss.match(/\.graph-legend-count\s*\{[^}]*\}/)?.[0] || "";
  assert.ok(statsBlock, "Missing .graph-stats rule");
  assert.ok(countBlock, "Missing .graph-legend-count rule");
  assert.doesNotMatch(statsBlock, /--font-mono/);
  assert.doesNotMatch(countBlock, /--font-mono/);
});

test("Item 4: side graph footer uses normal UI font, plain words with tooltip, and theme accent button", () => {
  const graphCss = read("ui/styles/graph.css");
  const inspectorJs = read("ui/graph/inspector.js");

  assert.doesNotMatch(graphCss, /\.graph-side-footer-meta\s*\{[^}]*font-mono/);
  const aiBtnBlock = graphCss.match(/\.graph-side-footer-ai\s*\{[^}]*\}/)?.[0] || "";
  assert.ok(aiBtnBlock, "Missing .graph-side-footer-ai rule");
  assert.match(aiBtnBlock, /background:\s*var\(--sw-accent-btn-bg/);
  assert.match(aiBtnBlock, /color:\s*var\(--sw-accent-btn-text/);
  assert.doesNotMatch(aiBtnBlock, /#c4b5fd|#6d28d9|rgba\(139,\s*92,\s*246/);
  assert.match(inspectorJs, /\$\{inCount\} in &middot; \$\{outCount\} out/);
  assert.match(inspectorJs, /link goes|links go/);
});

test("Items 6 & 7: graph controls reserve room for actions, legend caps height, and AI panel supports shrink/overlay/Escape", () => {
  const graphCss = read("ui/styles/graph.css");
  const aiCss = read("ui/styles/ai.css");
  const appJs = read("ui/app.js");
  const panelJs = read("ui/ai/panel.js");

  // Item 6: .graph-controls reserves width for .graph-full-actions and .graph-legend scrolls compactly
  assert.match(graphCss, /\.graph-controls\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*172px\);/);
  assert.match(graphCss, /\.graph-legend\s*\{[^}]*max-height:\s*min\(120px,\s*30%\);[^}]*overflow-y:\s*auto;/);

  // Item 7: .ai-panel can shrink and switch to overlay without overwriting saved ai_panel_width
  assert.match(aiCss, /\.ai-panel\s*\{[^}]*min-width:\s*260px;[^}]*flex:\s*0 1 auto;/);
  assert.match(aiCss, /\.ai-panel\.is-overlay\s*\{[^}]*position:\s*absolute;/);
  assert.match(appJs, /function syncAiPanelLayout\(\)/);
  const syncBody = appJs.match(/function syncAiPanelLayout\(\)\s*\{[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(syncBody, "Missing syncAiPanelLayout");
  assert.doesNotMatch(syncBody, /ai_panel_width\s*=/, "syncAiPanelLayout must never overwrite saved width");
  assert.match(appJs, /if \(aiPanel\.handleEscape\(\)\)/);
  assert.match(panelJs, /handleEscape\(\)\s*\{[\s\S]*?mentionPopoverEl[\s\S]*?modelPicker[\s\S]*?settingsDrawerEl[\s\S]*?historyDrawer[\s\S]*?skillsDrawer/);
});

test("T31 regression: breadcrumb drops .md on 1px or subpixel overflow so Solo.md never becomes Solo....", () => {
  const appJs = read("ui/app.js");
  assert.match(appJs, /syncPageMenuState\(\);\s*status\.updateStatusBarMetrics\(\);\s*status\.fitBreadcrumb\?\.\(\);/);
  assert.match(appJs, /const topbarRight = document\.querySelector\?\.\("\.topbar-right"\);\s*if \(topbarRight\) ro\.observe\(topbarRight\);/);

  const makeNode = (tag) => ({
    tag,
    hidden: false,
    textContent: "",
    title: "",
    dataset: {},
    className: "",
    children: [],
    scrollWidth: 0,
    clientWidth: 0,
    boxW: 0,
    textW: 0,
    get firstChild() { return this.textContent ? { nodeType: 3, data: this.textContent } : null; },
    getBoundingClientRect() { return { width: this.boxW }; },
    appendChild(c) { this.children.push(c); },
    addEventListener() {},
  });

  const origDoc = globalThis.document;
  let activeCurrent = null;
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("#fragment"),
    createRange: () => {
      let target = null;
      return {
        selectNodeContents(el) { target = el; },
        getBoundingClientRect() {
          return { width: target ? target.textW : (activeCurrent?.textW || 0) };
        },
      };
    },
  };

  try {
    const bc = {
      innerHTML: "",
      title: "",
      clientWidth: 58,
      _forceScrollW: null,
      children: [],
      appendChild(frag) { this.children = frag.children.slice(); },
      querySelectorAll(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.filter((c) => c.className.split(/\s+/).includes(cls));
      },
      querySelector(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.find((c) => c.className.split(/\s+/).includes(cls)) || null;
      },
      get scrollWidth() {
        if (this._forceScrollW !== null) return this._forceScrollW;
        return this.children
          .filter((c) => !c.hidden)
          .reduce((sum, c) => sum + c.textContent.length * 8, 0);
      },
    };

    const status = createStatusHandlers({
      el: { breadcrumb: bc },
      state: { vault: { root_name: "vault" } },
      openFolderView: () => {},
    });

    // Case 1: exact 1px integer overflow (previously swallowed by "+ 1")
    status.renderBreadcrumb("", "Solo.md");
    activeCurrent = bc.querySelector(".breadcrumb-current");
    const anc1 = bc.querySelectorAll(".breadcrumb-ancestor");
    bc.clientWidth = 58;
    bc._forceScrollW = 59; // 1px overflow when checking fullLeaf
    activeCurrent.clientWidth = 58;
    activeCurrent.scrollWidth = 59;
    status.fitBreadcrumb();
    assert.equal(anc1[0].hidden, true);
    assert.equal(activeCurrent.textContent, "Solo", "1px overflow must drop .md to Solo");
    assert.equal(activeCurrent.title, "vault / Solo.md");

    // Case 2: subpixel overflow where rounded scrollWidth === clientWidth (0.4px overflow triggers CSS ellipsis)
    bc._forceScrollW = null;
    status.renderBreadcrumb("", "Solo.md");
    activeCurrent = bc.querySelector(".breadcrumb-current");
    const anc2 = bc.querySelectorAll(".breadcrumb-ancestor");
    bc.clientWidth = 120; // wide enough for container, but currentEl box slightly narrower than text
    activeCurrent.clientWidth = 56;
    activeCurrent.scrollWidth = 56;
    activeCurrent.boxW = 55.6;
    activeCurrent.textW = 56.0;
    status.fitBreadcrumb();
    assert.equal(anc2[0].hidden, true, "subpixel overflow must hide ancestor first");
    assert.equal(activeCurrent.textContent, "Solo", "subpixel overflow must drop .md so Solo.md never becomes Solo....");
    assert.equal(activeCurrent.title, "vault / Solo.md");
    assert.equal(bc.title, "vault / Solo.md");

    // Case 3: long filename drops .md before truncating so CSS adds one standard ellipsis
    status.renderBreadcrumb("Folder", "A Very Very Long Note Title That Truncates.md");
    activeCurrent = bc.querySelector(".breadcrumb-current");
    bc.clientWidth = 140;
    activeCurrent.clientWidth = 140;
    activeCurrent.scrollWidth = 300;
    activeCurrent.boxW = 140;
    activeCurrent.textW = 300;
    status.fitBreadcrumb();
    assert.equal(activeCurrent.textContent, "A Very Very Long Note Title That Truncates");
    assert.equal(activeCurrent.title, "vault / Folder / A Very Very Long Note Title That Truncates.md");
  } finally {
    globalThis.document = origDoc;
  }
});

test("P2 regression: wide sidebar + Read Mode compacts topbar progressively so breadcrumb never disappears at 720x480", () => {
  const shellCss = read("ui/styles/shell.css");
  const appJs = read("ui/app.js");

  assert.match(shellCss, /\.topbar\.is-topbar-compact-1 \.save-status-time,/);
  assert.match(shellCss, /\.topbar\.is-topbar-compact-1 \.icon-btn\.topbar-read-mode-btn\.active \.read-mode-label/);
  assert.match(shellCss, /\.topbar\.is-topbar-compact-2 #btn-nav-back,/);
  assert.doesNotMatch(appJs, /setInterval\(/);
  assert.match(appJs, /el\.saveHistoryWrap\?\.addEventListener\("pointerenter",\s*refreshSaveTimeOnInteract\)/);
  assert.match(appJs, /el\.saveStatusTime\?\.addEventListener\("focus",\s*refreshSaveTimeOnInteract\)/);

  const classes = new Set();
  const titlebar = {
    clientWidth: 720,
    classList: {
      add(...ns) { for (const n of ns) classes.add(n); },
      remove(...ns) { for (const n of ns) classes.delete(n); },
      contains(n) { return classes.has(n); },
    },
  };

  const makeNode = (tag) => ({
    tag,
    hidden: false,
    textContent: "",
    title: "",
    dataset: {},
    className: "",
    children: [],
    scrollWidth: 0,
    clientWidth: 0,
    appendChild(c) { this.children.push(c); },
    addEventListener() {},
  });

  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("#fragment"),
  };
  try {
    const bc = {
      innerHTML: "",
      title: "",
      children: [],
      get clientWidth() {
        if (classes.has("is-topbar-compact-2")) return 110;
        if (classes.has("is-topbar-compact-1")) return 48;
        return 0; // squeezed to 0px at sidebar=340px with Read Mode on
      },
      get scrollWidth() {
        return this.children
          .filter((c) => !c.hidden)
          .reduce((sum, c) => sum + c.textContent.length * 8, 0);
      },
      closest() { return titlebar; },
      appendChild(frag) { this.children = frag.children.slice(); },
      querySelectorAll(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.filter((c) => c.className.split(/\s+/).includes(cls));
      },
      querySelector(sel) {
        const cls = sel.replace(/^\./, "");
        return this.children.find((c) => c.className.split(/\s+/).includes(cls)) || null;
      },
    };
    const status = createStatusHandlers({
      el: { breadcrumb: bc, titlebar },
      state: { vault: { root_name: "vault" } },
      openFolderView: () => {},
    });

    status.renderBreadcrumb("", "Solo.md");
    assert.equal(classes.has("is-topbar-compact-1"), true);
    assert.equal(classes.has("is-topbar-compact-2"), true);
    assert.equal(bc.querySelector(".breadcrumb-current").textContent, "Solo.md");
    assert.ok(bc.clientWidth >= 56);
    assert.equal(bc.title, "vault / Solo.md");
  } finally {
    globalThis.document = origDoc;
  }
});
