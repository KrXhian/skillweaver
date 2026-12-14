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
import { createVaultOpsHandlers } from "../../ui/app/vault-ops.js";

test("Copy Note captures vault identity before first await and aborts without touching Vault B if vault switches mid-copy", async () => {
  const vaultDisk = {
    "C:\\VaultA": { "Shared.md": "Vault A content" },
    "C:\\VaultB": {
      "Shared.md": "Vault B original",
      "Shared copy.md": "Vault B existing copy",
    },
  };
  let backendActiveVault = "C:\\VaultA";
  let resolveCheck;
  let createCalls = 0;
  let saveRawCalls = 0;
  let snapshotApplied = 0;
  const toasts = [];

  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Shared.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    flushSave: async () => true,
    applyVaultSnapshot: async () => {
      snapshotApplied += 1;
    },
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_note_on_disk") {
        if (args.relPath === "Shared copy.md") {
          return { exists: false };
        }
        return new Promise((resolve) => {
          resolveCheck = () => {
            const raw = vaultDisk[backendActiveVault]?.[args.relPath];
            resolve(raw !== undefined ? { exists: true, raw_md: raw } : { exists: false });
          };
        });
      }
      if (cmd === "create_note") {
        createCalls += 1;
        throw new Error(`Unexpected create_note with ${JSON.stringify(args)}`);
      }
      if (cmd === "save_note_raw") {
        saveRawCalls += 1;
        throw new Error("save_note_raw must never be called for Copy Note");
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  const pastePromise = ops.duplicateEntryInto(
    { rel_path: "Shared.md", name: "Shared.md", is_dir: false },
    ""
  );

  // Free-name probe runs first, then duplicateNoteFile pauses on reading Shared.md.
  for (let i = 0; i < 6 && !resolveCheck; i++) {
    await Promise.resolve();
  }
  assert.equal(typeof resolveCheck, "function");

  // Switch vault from Vault A to Vault B while Copy Note is still in flight.
  backendActiveVault = "C:\\VaultB";
  state.vault = { root_path: "C:\\VaultB", assets_dir: "_assets" };

  resolveCheck();
  await assert.rejects(pastePromise, /Active folder changed before operation completed/);

  assert.equal(createCalls, 0);
  assert.equal(saveRawCalls, 0);
  assert.equal(snapshotApplied, 0);
  assert.equal(vaultDisk["C:\\VaultB"]["Shared copy.md"], "Vault B existing copy");
  assert.equal(vaultDisk["C:\\VaultA"]["Shared copy.md"], undefined);
});

test("Copy Note creates destination atomically with initialMd and expectedVaultRoot when active vault is unchanged", async () => {
  const vaultDisk = {
    "C:\\VaultA": { "Note.md": "# Title\nBody text\n" },
  };
  const calls = [];
  const toasts = [];
  let refreshedSnapshot = null;

  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Note.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    flushSave: async () => true,
    applyVaultSnapshot: async (snap) => {
      refreshedSnapshot = snap;
    },
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "check_note_on_disk") {
        const raw = vaultDisk["C:\\VaultA"][args.relPath];
        return raw !== undefined ? { exists: true, raw_md: raw } : { exists: false };
      }
      if (cmd === "create_note") {
        assert.equal(args.expectedVaultRoot, "C:\\VaultA");
        vaultDisk["C:\\VaultA"][args.relPath] = args.initialMd || "";
        return {
          rel_path: args.relPath,
          vault: { root_path: "C:\\VaultA", root_name: "VaultA", tree: [] },
        };
      }
      if (cmd === "refresh_vault") {
        return { root_path: "C:\\VaultA", root_name: "VaultA", tree: [{ rel_path: "Note copy.md" }] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  await ops.duplicateEntryInto(
    { rel_path: "Note.md", name: "Note.md", is_dir: false },
    ""
  );

  assert.equal(vaultDisk["C:\\VaultA"]["Note copy.md"], "# Title\nBody text\n");
  assert.equal(calls.some((c) => c.cmd === "save_note_raw"), false);
  assert.equal(
    calls.some(
      (c) =>
        c.cmd === "create_note" &&
        c.args.relPath === "Note copy.md" &&
        c.args.initialMd === "# Title\nBody text\n" &&
        c.args.expectedVaultRoot === "C:\\VaultA"
    ),
    true
  );
  assert.ok(refreshedSnapshot);
  assert.equal(toasts[0]?.msg, 'Copied note to "Note copy.md"');
});

test("Copy Note leaves full copy in Vault A and never overwrites Vault B if vault switches while create_note resolves", async () => {
  const vaultDisk = {
    "C:\\VaultA": { "Shared.md": "Vault A full body" },
    "C:\\VaultB": {
      "Shared.md": "Vault B original",
      "Shared copy.md": "Vault B existing copy",
    },
  };
  let resolveCreate;
  let saveRawCalls = 0;
  let refreshCalls = 0;

  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Shared.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: () => {},
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_note_on_disk") {
        const raw = vaultDisk["C:\\VaultA"][args.relPath];
        return raw !== undefined ? { exists: true, raw_md: raw } : { exists: false };
      }
      if (cmd === "create_note") {
        return new Promise((resolve) => {
          resolveCreate = () => {
            assert.equal(args.expectedVaultRoot, "C:\\VaultA");
            assert.equal(args.initialMd, "Vault A full body");
            vaultDisk["C:\\VaultA"][args.relPath] = args.initialMd;
            resolve({
              rel_path: args.relPath,
              vault: { root_path: "C:\\VaultA", root_name: "VaultA", tree: [] },
            });
          };
        });
      }
      if (cmd === "save_note_raw") {
        saveRawCalls += 1;
        throw new Error("save_note_raw must never be called");
      }
      if (cmd === "refresh_vault") {
        refreshCalls += 1;
        return {};
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  const pastePromise = ops.duplicateEntryInto(
    { rel_path: "Shared.md", name: "Shared.md", is_dir: false },
    ""
  );

  for (let i = 0; i < 8 && !resolveCreate; i++) {
    await Promise.resolve();
  }
  assert.equal(typeof resolveCreate, "function");

  // Hold create_note response, switch active vault from Vault A to Vault B, then release.
  state.vault = { root_path: "C:\\VaultB", assets_dir: "_assets" };
  resolveCreate();

  await assert.rejects(pastePromise, /Active folder changed before operation completed/);
  assert.equal(saveRawCalls, 0);
  assert.equal(refreshCalls, 0);
  assert.equal(vaultDisk["C:\\VaultA"]["Shared copy.md"], "Vault A full body");
  assert.equal(vaultDisk["C:\\VaultB"]["Shared copy.md"], "Vault B existing copy");
});

test("Delete confirmation captures vault before opening dialog and aborts without deleting Vault B if vault switches before confirm", async () => {
  const vaultDisk = {
    "C:\\VaultA": { "Shared.md": "Vault A content" },
    "C:\\VaultB": { "Shared.md": "Vault B content" },
  };
  let resolveConfirm;
  let deleteCalls = 0;

  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Shared.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {
      confirm: () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        }),
    },
    editor: {},
    sidebar: { setActiveFolder: () => {} },
    assets: { invalidateAssetEntry: () => {}, imageCacheClear: () => {}, closeAssetPreview: () => {} },
    showToast: () => {},
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    clearConflictBanner: () => {},
    invalidateNav: () => {},
    resetDirty: () => {},
    updateViewVisibility: () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd) => {
      if (cmd === "delete_entry") {
        deleteCalls += 1;
        throw new Error("delete_entry must not be called after vault switch");
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  const delPromise = ops.promptDeleteEntry({
    rel_path: "Shared.md",
    name: "Shared.md",
    is_dir: false,
  });

  await Promise.resolve();
  assert.equal(typeof resolveConfirm, "function");

  // User switches to Vault B via Ctrl+O while the Delete confirmation dialog was open, then confirms it.
  state.vault = { root_path: "C:\\VaultB", assets_dir: "_assets" };
  resolveConfirm(true);
  await delPromise;

  assert.equal(deleteCalls, 0);
  assert.equal(vaultDisk["C:\\VaultA"]["Shared.md"], "Vault A content");
  assert.equal(vaultDisk["C:\\VaultB"]["Shared.md"], "Vault B content");
});

test("Delete and Rename pass captured expectedVaultRoot when active vault is unchanged", async () => {
  const calls = [];
  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Shared.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    lastKnownDiskHash: "h0",
    lastKnownMtimeMs: 1,
    lastKnownDiskMd: "A",
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {
      confirm: async () => true,
      prompt: async () => "Renamed",
    },
    editor: {},
    sidebar: { setActiveFolder: () => {} },
    assets: { invalidateAssetEntry: () => {}, imageCacheClear: () => {}, closeAssetPreview: () => {} },
    showToast: () => {},
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    clearConflictBanner: () => {},
    invalidateNav: () => {},
    resetDirty: () => {},
    updateViewVisibility: () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "rename_entry") {
        return { new_rel: "Renamed.md", vault: { root_path: "C:\\VaultA", tree: [] } };
      }
      if (cmd === "delete_entry") {
        return { root_path: "C:\\VaultA", tree: [] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  await ops.promptRenameEntry({ rel_path: "Shared.md", name: "Shared.md", is_dir: false });
  await ops.promptDeleteEntry({ rel_path: "Renamed.md", name: "Renamed.md", is_dir: false });

  assert.deepEqual(
    calls.map((c) => [c.cmd, c.args.expectedVaultRoot]),
    [
      ["rename_entry", "C:\\VaultA"],
      ["delete_entry", "C:\\VaultA"],
    ]
  );
});

test("Folder copy enumerates unloaded lazy-tree children on disk before copying", async () => {
  const diskDirs = {
    source: [
      { rel_path: "source/nested", name: "nested", is_dir: true, has_children: true, children: [] },
      { rel_path: "source/Alpha.md", name: "Alpha.md", is_dir: false, has_children: false, children: [] },
    ],
    "source/nested": [
      { rel_path: "source/nested/Beta.md", name: "Beta.md", is_dir: false, has_children: false, children: [] },
    ],
  };
  const diskFiles = {
    "source/Alpha.md": "# Alpha\n",
    "source/nested/Beta.md": "# Beta\n",
  };
  const createdFolders = [];
  const toasts = [];

  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: null,
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      if (cmd === "list_dir_children") {
        return diskDirs[args.relDir] || [];
      }
      if (cmd === "create_folder") {
        createdFolders.push(args.relPath);
        assert.equal(args.expectedVaultRoot, "C:\\VaultA");
        return { root_path: "C:\\VaultA", tree: [] };
      }
      if (cmd === "check_note_on_disk") {
        const raw = diskFiles[args.relPath];
        return raw !== undefined ? { exists: true, raw_md: raw } : { exists: false };
      }
      if (cmd === "create_note") {
        diskFiles[args.relPath] = args.initialMd || "";
        return {
          rel_path: args.relPath,
          vault: { root_path: "C:\\VaultA", tree: [] },
        };
      }
      if (cmd === "refresh_vault") {
        return { root_path: "C:\\VaultA", tree: [] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  // Simulated lazy-tree clip where sidebar children have NOT been expanded/loaded yet.
  await ops.duplicateEntryInto(
    { rel_path: "source", name: "source", is_dir: true, has_children: true, children: [] },
    ""
  );

  assert.deepEqual(createdFolders, ["source copy", "source copy/nested"]);
  assert.equal(diskFiles["source copy/Alpha.md"], "# Alpha\n");
  assert.equal(diskFiles["source copy/nested/Beta.md"], "# Beta\n");
  assert.equal(toasts[0]?.msg, 'Copied folder to "source copy"');
  assert.equal(Boolean(toasts[0]?.isErr), false);
});

test("Copy Note surfaces sidecar_error warning toast instead of masking anchor sync failure", async () => {
  const toasts = [];
  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Note.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_note_on_disk") {
        if (args.relPath === "Note copy.md") return { exists: false };
        return { exists: true, raw_md: "Copied body ^anc1" };
      }
      if (cmd === "create_note") {
        return {
          rel_path: "Note copy.md",
          vault: { root_path: "C:\\VaultA", tree: [] },
          sidecar_error: "disk full on sidecar",
        };
      }
      if (cmd === "refresh_vault") {
        return { root_path: "C:\\VaultA", tree: [] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  await ops.duplicateEntryInto(
    { rel_path: "Note.md", name: "Note.md", is_dir: false },
    ""
  );

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].isErr, true);
  assert.match(toasts[0].msg, /block anchor sync failed: disk full on sidecar/);
});

test("QA-12: DELETE_MISSING_HISTORY prompts second confirmation and passes allowMissingHistory when confirmed", async () => {
  for (const confirmMissing of [true, false]) {
    const toasts = [];
    const confirms = [];
    const deleteCalls = [];
    let clearedConflict = false;
    let resetDirty = false;
    let appliedSnap = null;
    const rawTextarea = { value: "Large note body" };

    const state = {
      vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
      currentFile: "Huge.md",
      currentFolderView: null,
      externalConflict: null,
      activatingVault: false,
      lastKnownDiskHash: "h1",
      lastKnownMtimeMs: 10,
      lastKnownDiskMd: "Large note body",
      prefs: { collapsed_headings: {} },
    };

    const ops = createVaultOpsHandlers({
      state,
      modal: {
        confirm: async (opts) => {
          confirms.push(opts);
          return confirms.length === 1 ? true : confirmMissing;
        },
      },
      el: { rawTextarea },
      editor: {},
      sidebar: { setActiveFolder: () => {} },
      assets: {
        invalidateAssetEntry: () => {},
        imageCacheClear: () => {},
        closeAssetPreview: () => {},
      },
      clearConflictBanner: () => {
        clearedConflict = true;
      },
      invalidateNav: () => {},
      resetDirty: () => {
        resetDirty = true;
      },
      onHistoryInvalidate: () => {},
      updateViewVisibility: () => {},
      showToast: (msg, isErr) => toasts.push({ msg, isErr }),
      flushSave: async () => true,
      applyVaultSnapshot: async (snap) => {
        appliedSnap = snap;
      },
      openNote: async () => {},
      refreshCurrentFolderView: async () => {},
      foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
      persistPrefs: () => {},
      invoke: async (cmd, args) => {
        if (cmd === "delete_entry") {
          deleteCalls.push(args);
          if (!args.allowMissingHistory) {
            throw new Error("DELETE_MISSING_HISTORY: Note exceeds the 4 MiB snapshot cap.");
          }
          return {
            root_path: "C:\\VaultA",
            tree: [],
            warnings: ["History backup skipped because note exceeded cap."],
          };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
    });

    await ops.promptDeleteEntry({ rel_path: "Huge.md", name: "Huge.md", is_dir: false });

    assert.equal(confirms.length, 2);
    assert.match(confirms[1].title, /Delete Without Recovery Copy/);
    if (confirmMissing) {
      assert.equal(deleteCalls.length, 2);
      assert.equal(deleteCalls[1].allowMissingHistory, true);
      assert.equal(clearedConflict, true);
      assert.equal(resetDirty, true);
      assert.equal(state.currentFile, null);
      assert.equal(rawTextarea.value, "");
      assert.equal(appliedSnap?.root_path, "C:\\VaultA");
      assert.deepEqual(appliedSnap?.tree, []);
      assert.equal(toasts[0]?.isErr, true);
      assert.match(toasts[0]?.msg || "", /Deleted with warning: History backup skipped/);
    } else {
      assert.equal(deleteCalls.length, 1);
      assert.equal(state.currentFile, "Huge.md");
      assert.equal(rawTextarea.value, "Large note body");
    }
  }
});

test("Copy Note combines sidecar_error and publish_warning into one warning toast", async () => {
  const toasts = [];
  const state = {
    vault: { root_path: "C:\\VaultA", assets_dir: "_assets" },
    currentFile: "Note.md",
    currentFolderView: null,
    externalConflict: null,
    activatingVault: false,
    prefs: { collapsed_headings: {} },
  };

  const ops = createVaultOpsHandlers({
    state,
    modal: {},
    editor: {},
    sidebar: {},
    assets: {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
    flushSave: async () => true,
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    refreshCurrentFolderView: async () => {},
    foldKey: (rel) => `${state.vault?.root_path || ""}::${rel}`,
    persistPrefs: () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_note_on_disk") {
        if (args.relPath === "Note copy.md") return { exists: false };
        return { exists: true, raw_md: "Body ^anc2" };
      }
      if (cmd === "create_note") {
        return {
          rel_path: "Note copy.md",
          vault: { root_path: "C:\\VaultA", tree: [] },
          sidecar_error: "sidecar write error",
          publish_warning: "non-durable rename fallback",
        };
      }
      if (cmd === "refresh_vault") {
        return { root_path: "C:\\VaultA", tree: [] };
      }
      throw new Error(`Unexpected command: ${cmd}`);
    },
  });

  await ops.duplicateEntryInto(
    { rel_path: "Note.md", name: "Note.md", is_dir: false },
    ""
  );

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].isErr, true);
  assert.match(toasts[0].msg, /block anchor sync failed: sidecar write error/);
  assert.match(toasts[0].msg, /non-durable rename fallback/);
});
