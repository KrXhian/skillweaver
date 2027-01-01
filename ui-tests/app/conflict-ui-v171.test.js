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
import { createConflictHandlers } from "../../ui/app/conflict.js";
import { SettingsModal } from "../../ui/app/settings.js";
import { computeLineDiff } from "../../ui/diff.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
globalThis.document = globalThis.document || { activeElement: null };

test("C1: Keep my version and Use the saved file show toast with Open copy action", async () => {
  for (const action of ["keep", "reload"]) {
    const toasts = [];
    const calls = [];
    let openedNote = null;
    const state = {
      vault: { root_path: "C:\\Vault" },
      currentFile: "Note.md",
      rawMode: true,
      externalConflict: {
        kind: "modified",
        relPath: "Note.md",
        diskMd: "DISK",
        diskHash: "h1",
      },
    };
    const el = {
      rawTextarea: { value: "MINE" },
      conflictBanner: { hidden: false },
      conflictBannerText: { textContent: "" },
      conflictBannerNote: { hidden: false, textContent: "" },
      btnConflictDiff: { hidden: false },
      btnConflictKeep: { textContent: "", className: "" },
      btnConflictReload: { textContent: "", className: "" },
    };
    const handlers = createConflictHandlers({
      state,
      el,
      rawEditor: { getValue: () => el.rawTextarea.value, setValue: (v) => { el.rawTextarea.value = v; } },
      isGraphFullscreen: () => false,
      diffModal: { isOpen: () => false, close: () => {}, update: () => {} },
      setSaveStatus: () => {},
      clearAutoSaveTimer: () => {},
      markDirty: () => {},
      resetDirty: () => {},
      invalidateNav: () => {},
      updateViewVisibility: () => {},
      handleRefreshVault: async () => {},
      applyVaultSnapshot: async () => {},
      openNote: async (rel) => { openedNote = rel; },
      showToast: (m, err, opts) => toasts.push({ m, err, opts }),
      flushSave: async () => true,
      renderBacklinks: () => {},
      docOutline: { refresh: () => {} },
      foldKey: (k) => k,
      syncFoldButton: () => {},
      updateStatusBarMetrics: () => {},
      editor: { captureViewState: () => null, hotReloadDocument: () => {}, getCollapsedIndices: () => [] },
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "check_note_on_disk") {
          return { exists: true, disk_hash: "h1", raw_md: "DISK", blocks: [], backlinks: [] };
        }
        if (cmd === "save_recovery_snapshot") {
          return { path: "C:\\rec\\1-Note.md", file_name: "1-Note.md" };
        }
        if (cmd === "recover_recovery_snapshot_as_new_note") {
          return { rel_path: "Note (Conflict Copy).md", vault: { root_path: "C:\\Vault", tree: [], pages: [] } };
        }
        return null;
      },
    });

    if (action === "keep") await handlers.resolveConflictKeepMine();
    else await handlers.resolveConflictReload();

    const copyToast = toasts.find((t) => !t.err && t.m === "A copy of the other version was kept");
    assert.ok(copyToast, `Missing toast for ${action}`);
    assert.equal(copyToast.opts?.actionLabel, "Open copy");
    await copyToast.opts.onAction();
    const recCall = calls.find((c) => c.cmd === "recover_recovery_snapshot_as_new_note");
    assert.ok(recCall, `Expected recover_recovery_snapshot_as_new_note call for ${action}`);
    assert.equal(recCall.args.fileName, "1-Note.md");
    assert.equal(openedNote, "Note (Conflict Copy).md");
  }
});

test("C2: Settings > History & Storage shows Copies from conflicts empty state and list", async () => {
  const html = fs.readFileSync(path.join(ROOT, "ui/index.html"), "utf8");
  assert.match(html, /Copies from conflicts/);
  assert.match(html, /Kept for up to 14 days\./);
  assert.match(html, /id="settings-conflict-copies-list"/);

  const byId = new Map();
  const makeEl = (id) => {
    const btns = [];
    const el = {
      id,
      hidden: false,
      disabled: false,
      value: "10",
      textContent: "",
      innerHTML: "",
      dataset: {},
      classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
      setAttribute: () => {},
      querySelector: (sel) => (sel.startsWith("#") ? byId.get(sel.slice(1)) || null : null),
      querySelectorAll: (sel) => (sel === ".settings-conflict-recover-btn" ? btns : []),
      addEventListener: () => {},
      _btns: btns,
    };
    byId.set(id, el);
    return el;
  };
  const listEl = makeEl("settings-conflict-copies-list");
  const backdropEl = makeEl("settings-modal");
  let recovered = null;
  let closed = false;
  const st = { vaultRoot: "C:\\Vault" };

  const sm = new SettingsModal(
    { backdropEl, tabEls: [], panelEls: [] },
    {
      getState: () => st,
      invoke: async (cmd) => {
        if (cmd === "list_recovery_snapshots") {
          return [{ file_name: "snap1.md", rel_path: "Sub/Plan.md", saved_at_ms: Date.now(), bytes: 12 }];
        }
        return null;
      },
      onRecoverConflictCopy: async (fn) => {
        recovered = fn;
        return { rel_path: "Sub/Plan (Conflict Copy).md" };
      },
    }
  );
  sm.close = () => { closed = true; };

  await sm._loadConflictCopies();
  assert.match(listEl.innerHTML, /Sub\/Plan\.md/);
  assert.match(listEl.innerHTML, /Recover as New Note/);

  // Simulate empty state
  sm.invoke = async () => [];
  await sm._loadConflictCopies();
  assert.match(listEl.innerHTML, /No copies from conflicts for this folder\./);

  // Confirm callback closes Settings when copy opens
  let clickPromise = null;
  const fakeBtn = {
    dataset: { fileName: "snap1.md" },
    disabled: false,
    addEventListener: (_ev, fn) => {
      clickPromise = fn();
    },
  };
  listEl._btns.push(fakeBtn);
  sm._conflictCopies = [{ file_name: "snap1.md", rel_path: "Sub/Plan.md", saved_at_ms: Date.now() }];
  sm._renderConflictCopies(true);
  await clickPromise;
  assert.equal(recovered, "snap1.md");
  assert.equal(closed, true);
});

test("C3: Conflict banner and Compare modal share plain wording while keeping deleted-note labels", () => {
  const html = fs.readFileSync(path.join(ROOT, "ui/index.html"), "utf8");
  assert.match(html, /id="btn-conflict-keep"[^>]*>Keep my version</);
  assert.match(html, /id="btn-conflict-reload"[^>]*>Use the saved file</);
  assert.match(html, /id="diff-btn-keep"[^>]*>Keep my version</);
  assert.match(html, /id="diff-btn-reload"[^>]*>Use the saved file</);
  const noteCount = (html.match(/Skillweaver keeps a copy of the version you don't choose\./g) || []).length;
  assert.equal(noteCount, 2, "Expected reassuring line in both conflict banner and Compare modal");

  const btnKeep = { textContent: "", className: "" };
  const btnReload = { textContent: "", className: "" };
  const bannerNote = { hidden: false, textContent: "" };
  const handlers = createConflictHandlers({
    state: { vault: { root_path: "C:\\Vault" }, currentFile: "A.md", externalConflict: null },
    el: {
      conflictBanner: { hidden: true },
      conflictBannerText: { textContent: "" },
      conflictBannerNote: bannerNote,
      btnConflictDiff: { hidden: false },
      btnConflictKeep: btnKeep,
      btnConflictReload: btnReload,
    },
    diffModal: { isOpen: () => false, close: () => {}, update: () => {} },
    isGraphFullscreen: () => false,
    setSaveStatus: () => {},
    invoke: async () => null,
  });

  handlers.showConflictBanner({ kind: "deleted", relPath: "A.md", diskMd: null, diskHash: "" });
  assert.equal(btnKeep.textContent, "Recreate & Save");
  assert.equal(btnReload.textContent, "Close Note");
  assert.equal(bannerNote.hidden, true);
});

test("C4: computeLineDiff puts all Only in your version (del) lines before Only in the saved file (add) in each hunk", () => {
  const mine = ["same1", "oldA", "oldB", "oldC", "same2", "mineEnd"].join("\n");
  const disk = ["same1", "newA", "newB", "same2", "diskEnd1", "diskEnd2"].join("\n");
  const { rows, addedCount, removedCount } = computeLineDiff(mine, disk);
  assert.equal(removedCount, 4);
  assert.equal(addedCount, 4);

  // Within every non-equal hunk, no 'del' row may follow an 'add' row.
  let seenAddInHunk = false;
  for (const row of rows) {
    if (row.type === "equal") {
      seenAddInHunk = false;
    } else if (row.type === "add") {
      seenAddInHunk = true;
    } else if (row.type === "del") {
      assert.equal(seenAddInHunk, false, `Found del row after add row in hunk: ${JSON.stringify(row)}`);
    }
  }
});
