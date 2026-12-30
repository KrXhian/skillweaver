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
  WorkspaceMenuController,
  formatWorkspaceEntries,
  normalizeWorkspacePath,
  workspaceDisplayName,
  workspaceKey,
} from "../../ui/app/workspaces.js";

function makeEl(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const attrs = new Map();
  const children = [];
  let focused = false;
  let innerHtmlVal = "";

  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    get innerHTML() {
      return innerHtmlVal;
    },
    set innerHTML(v) {
      innerHtmlVal = String(v ?? "");
      if (innerHtmlVal === "") children.length = 0;
    },
    title: "",
    hidden: false,
    isConnected: true,
    children,
    classList: {
      add(...names) {
        for (const n of names) if (n) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      contains(n) {
        return classes.has(n);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    appendChild(ch) {
      children.push(ch);
      return ch;
    },
    contains(other) {
      if (other === el) return true;
      return children.some((c) => c.contains?.(other));
    },
    querySelectorAll(sel) {
      const out = [];
      const cls = sel.startsWith(".") ? sel.slice(1) : null;
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (cls && String(ch.className || "").split(/\s+/).includes(cls)) {
            out.push(ch);
          }
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    focus() {
      focused = true;
      if (globalThis.document) globalThis.document.activeElement = el;
    },
    wasFocused() {
      return focused;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const ev = {
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        target: el,
        ...event,
      };
      for (const fn of listeners.get(type) || []) fn(ev);
      return ev;
    },
  };
  return el;
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document;
  const docListeners = new Map();
  globalThis.document = {
    activeElement: null,
    createElement: (t) => makeEl(t),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchDoc(type, event = {}) {
      for (const fn of docListeners.get(type) || []) fn(event);
    },
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
  }
}

test("workspace path helpers normalize Windows prefixes, slashes, keys, and display names", () => {
  assert.equal(normalizeWorkspacePath("\\\\?\\C:\\Users\\Krist\\vault\\"), "C:\\Users\\Krist\\vault");
  assert.equal(normalizeWorkspacePath("\\\\?\\UNC\\server\\share\\notes\\"), "\\\\server\\share\\notes");
  assert.equal(normalizeWorkspacePath("C:/"), "C:\\");
  assert.equal(normalizeWorkspacePath("/tmp/notes///"), "/tmp/notes");

  assert.equal(
    workspaceKey("\\\\?\\C:\\Users\\Krist\\Vault\\"),
    workspaceKey("c:/users/krist/vault")
  );
  assert.equal(workspaceDisplayName("C:\\Users\\Krist\\skillweaver-md"), "skillweaver-md");
  assert.equal(workspaceDisplayName("C:\\"), "C:\\");
});

test("formatWorkspaceEntries deduplicates, marks active, and disambiguates duplicate names", () => {
  const entries = formatWorkspaceEntries(
    [
      "C:\\Work\\notes",
      "\\\\?\\c:\\work\\notes\\",
      "C:\\Personal\\notes",
      "C:\\Projects\\skillweaver-md",
    ],
    "C:\\Projects\\skillweaver-md"
  );
  assert.equal(entries.length, 3);
  assert.equal(entries[0].parentHint, "C:\\Work");
  assert.equal(entries[1].parentHint, "C:\\Personal");
  assert.equal(entries[2].parentHint, "");
  assert.equal(entries[2].isActive, true);
  assert.equal(entries[0].isActive, false);
});

test("WorkspaceMenuController toggles, switches, ignores active click, removes inactive, opens folder, and closes on Escape", () => {
  withFakeDom(() => {
    const triggerBtn = makeEl("button");
    const menuEl = makeEl("div");
    menuEl.hidden = true;

    let workspaces = [
      String.raw`C:\Vaults\simplewiki-vault`,
      String.raw`C:\Vaults\skillweaver-md`,
      String.raw`C:\Vaults\vault`,
    ];
    let active = String.raw`C:\Vaults\skillweaver-md`;
    const selected = [];
    const removed = [];
    let openFolderCalls = 0;

    const ctrl = new WorkspaceMenuController(
      { triggerBtn, menuEl },
      {
        getWorkspaces: () => workspaces,
        getActivePath: () => active,
        onSelectWorkspace: (p) => selected.push(p),
        onRemoveWorkspace: (p) => {
          removed.push(p);
          workspaces = workspaces.filter((w) => w !== p);
        },
        onOpenFolder: () => {
          openFolderCalls += 1;
        },
      }
    );

    assert.equal(ctrl.isOpen(), false);
    triggerBtn.dispatch("click");
    assert.equal(ctrl.isOpen(), true);
    assert.equal(triggerBtn.getAttribute("aria-expanded"), "true");

    const items = menuEl.querySelectorAll(".workspace-menu-item");
    assert.equal(items.length, 3);

    // Clicking active entry closes without triggering switch
    items[1].dispatch("click");
    assert.equal(ctrl.isOpen(), false);
    assert.deepEqual(selected, []);

    // Reopen and click inactive entry
    ctrl.open();
    menuEl.querySelectorAll(".workspace-menu-item")[0].dispatch("click");
    assert.equal(ctrl.isOpen(), false);
    assert.deepEqual(selected, [String.raw`C:\Vaults\simplewiki-vault`]);

    // Reopen and remove inactive entry (active has no remove button)
    ctrl.open();
    const removeBtns = menuEl.querySelectorAll(".workspace-menu-remove");
    assert.equal(removeBtns.length, 2);
    removeBtns[0].dispatch("click");
    assert.deepEqual(removed, [String.raw`C:\Vaults\simplewiki-vault`]);
    assert.equal(ctrl.isOpen(), true);
    assert.equal(menuEl.querySelectorAll(".workspace-menu-item").length, 2);

    // Open folder button closes menu and calls callback
    menuEl.querySelectorAll(".workspace-menu-open-btn")[0].dispatch("click");
    assert.equal(ctrl.isOpen(), false);
    assert.equal(openFolderCalls, 1);

    // Escape closes and restores focus to trigger
    ctrl.open();
    menuEl.dispatch("keydown", { key: "Escape" });
    assert.equal(ctrl.isOpen(), false);
    assert.equal(triggerBtn.wasFocused(), true);
  });
});

test("Workspaces static wiring preserves Read Mode on rawTextarea, remembers per-workspace note, and checks recovery drafts", () => {
  const repo = process.cwd();
  const html = fs.readFileSync(path.join(repo, "ui/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(repo, "ui/app.js"), "utf8");

  assert.match(html, /class="workspace-menu-wrap"/);
  assert.match(html, /id="workspace-menu"/);
  assert.match(appJs, /el\.rawTextarea\.readOnly\s*=\s*active\s*\|\|\s*Boolean\(state\.readMode\);/);
  assert.match(appJs, /rememberWorkspaceInPrefs\(state\.vault\?\.root_path,\s*payload\.rel_path\);/);
  assert.match(appJs, /activateWorkspacePath\([\s\S]*?offerRecoveryDrafts\(snapshot\.root_path\)/);
});
