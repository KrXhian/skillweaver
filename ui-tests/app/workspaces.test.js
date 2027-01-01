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
  activateWorkspaceFolder,
  formatWorkspaceEntries,
  normalizeWorkspacePath,
  workspaceDisplayName,
  workspaceKey,
} from "../../ui/app/workspaces.js";
import { createRecoveryDraftPrompter } from "../../ui/app/recovery-prompt.js";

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

test("Workspaces static wiring preserves Read Mode on rawTextarea and remembers per-workspace note", () => {
  const repo = process.cwd();
  const html = fs.readFileSync(path.join(repo, "ui/index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(repo, "ui/app.js"), "utf8");

  assert.match(html, /class="workspace-menu-wrap"/);
  assert.match(html, /id="workspace-menu"/);
  assert.match(appJs, /el\.rawTextarea\.readOnly\s*=\s*active\s*\|\|\s*Boolean\(state\.readMode\);/);
  assert.match(appJs, /rememberWorkspaceInPrefs\(state\.vault\?\.root_path,\s*payload\.rel_path\);/);
});

test("activateWorkspaceFolder switches folders without error and offers waiting recovery drafts", async () => {
  const vaults = {
    "C:\\VaultA": { root_path: "C:\\VaultA", initial_file: "a.md", tree: [] },
    "C:\\VaultB": { root_path: "C:\\VaultB", initial_file: "b.md", tree: [] },
  };
  const draftsByVault = {
    "C:\\VaultB": [
      {
        rel_path: "b.md",
        reason: "failed_save",
        content: "unsaved text in B",
        draft_id: "d-b-1",
        saved_at_ms: 1700000000000,
      },
    ],
  };

  const state = {
    vault: { root_path: "C:\\VaultA" },
    currentFile: "a.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    lastKnownDiskHash: "hA",
    lastKnownMtimeMs: 1,
    lastKnownDiskMd: "A",
    rawMode: false,
    graphDisplayMode: "closed",
    prefs: { last_folder: "C:\\VaultA", last_file: "a.md" },
  };

  const errors = [];
  const toasts = [];
  const offeredFor = [];
  const confirmCalls = [];
  const createdNotes = [];
  const openedNotes = [];
  const clearedDrafts = [];

  const invoke = async (cmd, args = {}) => {
    if (cmd === "open_folder") return vaults[args.folderPath];
    if (cmd === "list_recovery_drafts") return draftsByVault[args.vaultRoot] || [];
    if (cmd === "create_note") {
      createdNotes.push(args);
      return { rel_path: args.relPath, vault: vaults[args.expectedVaultRoot] };
    }
    if (cmd === "clear_recovery_draft") {
      clearedDrafts.push(args);
      return null;
    }
    throw new Error(`Unexpected invoke: ${cmd}`);
  };

  const offerRecoveryDrafts = createRecoveryDraftPrompter({
    invoke,
    isCurrentVault: (vr) => (state.vault?.root_path || "") === vr,
    modal: {
      confirm: async (opts) => {
        confirmCalls.push(opts);
        return true;
      },
    },
    applyVaultSnapshot: async (snap) => {
      state.vault = snap;
    },
    openNote: async (rel) => {
      openedNotes.push(rel);
      state.currentFile = rel;
    },
    showToast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
  });

  const deps = {
    state,
    invoke,
    runGuardedNavigation: async ({ load, apply, onError }) => {
      try {
        const p = await load();
        await apply(p);
        return true;
      } catch (err) {
        onError?.(err);
        return false;
      }
    },
    navTracker: { invalidate: () => {} },
    saveCoordinator: { clearAutosaveTimer: () => {}, resetForNote: () => {} },
    dismissTransientDialogs: () => {},
    setVaultActivationLocked: (v) => {
      state.activatingVault = v;
    },
    noteScrollPositions: new Map(),
    resetNavHistory: () => {},
    conflict: { clearConflictBanner: () => {} },
    sidebar: { entryClipboard: null, setActiveFolder: () => {} },
    assets: { imageCacheClear: () => {} },
    clearMathCache: () => {},
    clearMermaidCache: () => {},
    rawEditor: { setValue: () => {} },
    graphView: { clearData: () => {} },
    rememberWorkspaceInPrefs: () => {},
    removeWorkspaceFromPrefs: () => {},
    applyVaultSnapshot: async (snap) => {
      state.vault = snap;
    },
    offerRecoveryDrafts: (root) => {
      offeredFor.push(root);
      return offerRecoveryDrafts(root);
    },
    showToast: (msg, isErr) => {
      if (isErr) errors.push(msg);
      toasts.push({ msg, isErr: Boolean(isErr) });
    },
  };

  await activateWorkspaceFolder("C:\\VaultB", { fromSavedList: true }, deps);
  await new Promise((r) => setTimeout(r, 10));

  assert.deepEqual(errors, []);
  assert.deepEqual(offeredFor, ["C:\\VaultB"]);
  assert.equal(confirmCalls.length, 1);
  assert.match(confirmCalls[0].description, /b\.md/);
  assert.equal(createdNotes.length, 1);
  assert.equal(createdNotes[0].initialMd, "unsaved text in B");
  assert.equal(clearedDrafts.length, 1);
  assert.equal(openedNotes.length, 1);
});
