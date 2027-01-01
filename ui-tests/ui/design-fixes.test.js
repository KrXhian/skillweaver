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
import { PROVIDER_PRESETS, getProviderModelPlaceholder } from "../../ui/ai/models.js";
import { aiProfileMethods } from "../../ui/ai/profiles.js";
import { createConflictHandlers } from "../../ui/app/conflict.js";
import { DiffModal } from "../../ui/diff.js";
import { GraphView } from "../../ui/graph.js";
import { graphInspectorMethods } from "../../ui/graph/inspector.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("Fix 1: #doc-path-hint removed while #doc-title stays", () => {
  const html = read("ui/index.html");
  const appJs = read("ui/app.js");
  const editorCss = read("ui/styles/editor.css");

  assert.match(html, /id="doc-title"/);
  assert.doesNotMatch(html, /doc-path-hint/);
  assert.doesNotMatch(appJs, /docPathHint|doc-path-hint/);
  assert.doesNotMatch(editorCss, /\.doc-path-hint/);
});

test("Fix 2: table + bars hidden at rest and revealed on hover or focus", () => {
  const editorCss = read("ui/styles/editor.css");
  const rule = editorCss.match(/(?:^|\n)\.table-expand-btn\s*\{([^}]*)\}/);
  assert.ok(rule, "Missing .table-expand-btn rule");
  assert.match(rule[1], /opacity:\s*0;/);
  assert.doesNotMatch(rule[1], /transition:/);

  const reveal = editorCss.match(
    /\.block-table-wrap\.is-hovered\s+\.table-expand-btn,\s*\.block-table-wrap:focus-within\s+\.table-expand-btn,\s*\.table-expand-btn:focus-visible\s*\{([^}]*)\}/
  );
  assert.ok(reveal, "Missing table expand hover/focus reveal rule");
  assert.match(reveal[1], /opacity:\s*1;/);
});

test("Fix 3: Read my notes used in both Settings and AI panel beside Search Folder", () => {
  const html = read("ui/index.html");
  const composer = read("ui/ai/composer.js");

  assert.match(html, /<span class="settings-row-title">Read my notes<\/span>/);
  assert.match(html, /aria-label="Toggle Read my notes"/);
  assert.doesNotMatch(html, /Search my notes/i);

  assert.match(composer, /data-chip="vault"[^>]*>Search Folder</);
  assert.match(composer, /data-chip="tools"[^>]*>Read my notes</);
  assert.doesNotMatch(composer, /data-chip="tools"[^>]*>Vault Tools</);
});

test("Fix 4: graph inspector wording and Not in a folder root label", () => {
  assert.equal(GraphView.prototype.nodeGroupLabel.call({ clusterMode: false }, "__root__"), "Not in a folder");

  const makeInspectorHarness = (neighborCount) => {
    const node = {
      id: "center.md",
      label: "Center Note",
      rel_path: "center.md",
      exists: true,
      kind: "note",
      in_degree: 2,
      out_degree: 2,
      est_tokens: 40,
      pagerank: 0.116,
      _idx: 0,
    };
    const neighbors = Array.from({ length: neighborCount }, (_, i) => ({
      id: `n${i}.md`,
      label: `N${i}`,
      rel_path: `n${i}.md`,
      exists: true,
      kind: "note",
      est_tokens: 10,
      _idx: i + 1,
    }));
    const el = {
      hidden: true,
      innerHTML: "",
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const ctx = {
      displayMode: "fullscreen",
      localMode: false,
      localCenterId: null,
      selectedNodeId: "center.md",
      vaultNodeCount: neighborCount + 1,
      rawNodes: [node, ...neighbors],
      nodes: [node, ...neighbors],
      outOffsets: Int32Array.from([0, neighborCount, ...Array(neighborCount).fill(neighborCount)]),
      outTargets: Int32Array.from(neighbors.map((_, i) => i + 1)),
      outWeights: Uint16Array.from(neighbors.map(() => 1)),
      inOffsets: Int32Array.from([0, 0, ...Array(neighborCount).fill(0)]),
      inTargets: Int32Array.from([]),
      inWeights: Uint16Array.from([]),
      inspectorEl: el,
      viewEl: { dataset: { mode: "fullscreen" } },
      findNodeById: (id) => (id === "center.md" ? node : neighbors.find((n) => n.id === id) || null),
      getDirectedWeight: () => 1,
      selectNode: () => {},
      onOpenNode: () => {},
      toggleLocalMode: () => {},
      onAskAiNode: () => {},
      onAskAiCluster: () => {},
    };
    graphInspectorMethods.renderInspector.call(ctx);
    return el.innerHTML;
  };

  const html4 = makeInspectorHarness(4);
  assert.match(html4, /Ask about this note/);
  assert.match(html4, /Ask about this and 4 linked notes/);
  assert.match(html4, /Show only linked notes/);
  assert.match(html4, /2 links in/);
  assert.match(html4, /2 links out/);
  assert.doesNotMatch(html4, /PR\s+\d/);
  assert.doesNotMatch(html4, /1-hop/i);
  assert.doesNotMatch(html4, /Ask Frobbly \(/);
  assert.doesNotMatch(html4, /Focus 1-Hop/);

  const html1 = makeInspectorHarness(1);
  assert.match(html1, /Ask about this and 1 linked note\b/);
  assert.doesNotMatch(html1, /1 linked notes/);
});

test("Fix 5: AI account form wording and provider-matched model placeholders", () => {
  const html = read("ui/index.html");
  assert.match(html, /id="ai-profile-name"[^>]*placeholder="My AI key"/);
  assert.match(html, /id="ai-toggle-key"[^>]*>Show</);
  assert.match(html, /id="ai-toggle-web-search-key"[^>]*>Show</);
  assert.doesNotMatch(html, />Eye</);
  assert.equal((html.match(/\(stored encrypted on this PC\)/g) || []).length, 2);
  assert.doesNotMatch(html, /~\/\.skillweaver\/ai\.prefs/);
  assert.match(html, /id="ai-model"[^>]*placeholder="e\.g\. gpt-4o-mini"/);

  for (const key of Object.keys(PROVIDER_PRESETS)) {
    const ph = getProviderModelPlaceholder(key);
    assert.ok(ph.startsWith("e.g. "), `Missing placeholder for ${key}`);
  }
  assert.notEqual(getProviderModelPlaceholder("openai"), getProviderModelPlaceholder("gemini"));
  assert.match(getProviderModelPlaceholder("gemini"), /gemini/i);
  assert.doesNotMatch(getProviderModelPlaceholder("openai"), /gemini/i);

  const attrs = new Map();
  const btn = {
    textContent: "",
    title: "",
    setAttribute: (k, v) => attrs.set(k, String(v)),
  };
  const input = { type: "password" };
  aiProfileMethods.syncKeyVisibilityButton(input, btn, "API key");
  assert.equal(btn.textContent, "Show");
  assert.equal(attrs.get("aria-pressed"), "false");
  input.type = "text";
  aiProfileMethods.syncKeyVisibilityButton(input, btn, "API key");
  assert.equal(btn.textContent, "Hide");
  assert.equal(attrs.get("aria-pressed"), "true");
});

test("Fix 6: conflict banner and diff modal wording and neutral button parity", () => {
  const html = read("ui/index.html");
  assert.match(html, /id="btn-conflict-diff" class="conflict-btn" type="button">Compare</);
  assert.match(html, /id="btn-conflict-reload" class="conflict-btn" type="button">Use the saved file</);
  assert.doesNotMatch(html, /id="diff-modal-stats"/);
  assert.match(html, /id="diff-btn-keep" class="secondary-btn" type="button">Keep my version</);
  assert.match(html, /id="diff-btn-reload" class="secondary-btn" type="button">Use the saved file</);
  assert.doesNotMatch(html, /Reload from Disk/);
  assert.doesNotMatch(html, />View Diff</);

  const btnKeep = { textContent: "", className: "" };
  const btnReload = { textContent: "", className: "" };
  const handlers = createConflictHandlers({
    state: { vault: { root_path: "C:\\Vault" }, currentFile: "A.md", externalConflict: null },
    el: {
      conflictBanner: { hidden: true },
      conflictBannerText: { textContent: "" },
      btnConflictDiff: { hidden: false },
      btnConflictKeep: btnKeep,
      btnConflictReload: btnReload,
    },
    diffModal: { isOpen: () => false, close: () => {}, update: () => {} },
    isGraphFullscreen: () => false,
    setSaveStatus: () => {},
    invoke: async () => null,
  });
  handlers.showConflictBanner({ kind: "modified", relPath: "A.md", diskMd: "new", diskHash: "h1" });
  assert.equal(btnKeep.textContent, "Keep my version");
  assert.equal(btnReload.textContent, "Use the saved file");
  assert.equal(btnKeep.className, "conflict-btn");
  assert.equal(btnReload.className, "conflict-btn");

  const noop = { addEventListener: () => {} };
  const statsEl = { textContent: "old", innerHTML: "old" };
  const bodyEl = { innerHTML: "" };
  const modal = new DiffModal(
    {
      backdropEl: { hidden: true, addEventListener: () => {} },
      subtitleEl: { textContent: "" },
      statsEl,
      bodyEl,
      closeBtn: noop,
      cancelBtn: noop,
      keepBtn: noop,
      reloadBtn: noop,
    },
    {}
  );
  modal.render({ relPath: "A.md", mineText: "a\nb\nc", diskText: "a\nx\ny" });
  assert.equal(statsEl.textContent, "");
  assert.doesNotMatch(bodyEl.innerHTML, /on disk|in mine/i);
});

test("Fixes 7-12: status tokens, unified kbd, menu alignment, breadcrumb gaps, night checkboxes, accent focus", () => {
  const html = read("ui/index.html");
  const baseCss = read("ui/styles/base.css");
  const shellCss = read("ui/styles/shell.css");
  const editorCss = read("ui/styles/editor.css");
  const overlaysCss = read("ui/styles/overlays.css");
  const workspaceCss = read("ui/styles/workspace.css");

  // Fix 7: no token font/color override
  assert.doesNotMatch(workspaceCss, /\.status-metric-tokens\s*\{/);

  // Fix 8: unified Settings kbd style
  assert.match(html, /<kbd class="sidebar-settings-kbd">Ctrl\+,<\/kbd>/);
  assert.match(shellCss, /\.page-menu-kbd\s*\{[^}]*border:\s*1px solid var\(--border-strong\);/);
  assert.doesNotMatch(shellCss, /\.page-menu-kbd\s*\{[^}]*--sw-badge-bg/);
  assert.match(editorCss, /\.popover-shortcut\s*\{[^}]*border:\s*1px solid var\(--border-strong\);/);
  assert.match(overlaysCss, /\.table-menu-shortcut\s*\{[^}]*border:\s*1px solid var\(--border-strong\);/);

  // Fix 9: page menu Raw Markdown & Terminal not indented by check placeholder
  for (const id of ["menu-toggle-raw", "menu-toggle-terminal"]) {
    const m = html.match(new RegExp(`<button id="${id}"[\\s\\S]*?</button>`));
    assert.ok(m, `Missing ${id}`);
    const left = m[0].match(/<span class="page-menu-item-left">([\s\S]*?)<\/span>/);
    assert.ok(left && !left[1].includes("page-menu-check"), `${id} left group must not contain checkmark`);
  }

  // Fix 10: symmetric breadcrumb spacing
  assert.match(shellCss, /\.breadcrumb\s*\{[^}]*padding:\s*0 4px;/);
  assert.match(workspaceCss, /\.breadcrumb-link\s*\{[^}]*padding:\s*2px 4px;[^}]*margin:\s*0 -4px;/);
  assert.match(workspaceCss, /\.breadcrumb-sep\s*\{[^}]*margin:\s*0 6px;/);

  // Fix 11: night unchecked checkbox styling
  assert.match(baseCss, /html\[data-time="night"\]\s*\{[^}]*color-scheme:\s*dark;/);
  assert.match(
    baseCss,
    /html\[data-time="night"\]\s+input\[type="checkbox"\]\s*\{[^}]*background-color:\s*var\(--bg-code\);[^}]*border:\s*1\.5px solid var\(--sw-switch-off-bg\);/
  );

  // Fix 12: accent focus-visible outlines
  assert.match(baseCss, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/);
  assert.match(overlaysCss, /\.modal-panel[\s\S]*?:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/);
});
