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

import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_ID_MISSING_ERR,
  BASE_ID_MISSING_SAVE_TOAST,
  bindLoadedBaseIdIfCurrent,
  captureLoadedBase,
  clearLoadedBase,
  formatSaveErrorToast,
  invokeSaveNoteBlocksWithBase,
  invokeSerializeBlocksWithBase,
  setLoadedBase,
} from "../../ui/app/block-base.js";
import { createOversizedDeleteGuard } from "../../ui/app/oversized-delete.js";
import { createSaveCoordinator } from "../../ui/app/save-queue.js";

test("Point 2c: save_note_blocks transparently retries once with loadedBaseMd on base_missing", async () => {
  const state = { loadedBaseMd: null, loadedBaseId: null, loadedBaseGen: 0 };
  setLoadedBase(state, "alpha\n\n* keep star\n", 77);
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (calls.length === 1) {
      return { raw_md: "", disk_hash: "", conflict: false, base_missing: true };
    }
    return {
      raw_md: "alpha edited\n\n* keep star\n",
      disk_hash: "h2",
      conflict: false,
      base_id: 99,
      base_missing: false,
    };
  };

  const res = await invokeSaveNoteBlocksWithBase(invoke, state, {
    relPath: "note.md",
    blocks: [{ id: "b1", type: "paragraph", content: "alpha edited" }],
    expectAbsent: true,
    force: false,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.baseId, 77);
  assert.equal(calls[0].args.baseMd, null);
  assert.equal(calls[0].args.expectAbsent, true);
  assert.equal(calls[1].args.baseId, null);
  assert.equal(calls[1].args.baseMd, "alpha\n\n* keep star\n");
  assert.equal(calls[1].args.expectAbsent, true);
  assert.equal(res.conflict, false);
  assert.equal(res.base_missing, false);
  assert.equal(res.base_id, 99);
  assert.equal(state.loadedBaseId, 99);
});

test("Point 2c: serialize_blocks_to_md transparently retries once with loadedBaseMd on BASE_ID_MISSING", async () => {
  const state = { loadedBaseMd: null, loadedBaseId: null, loadedBaseGen: 0 };
  setLoadedBase(state, "orig\n\n~~~js\nlet a = 1;\n~~~\n", 12);
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push({ cmd, args });
    if (calls.length === 1) {
      throw new Error(BASE_ID_MISSING_ERR);
    }
    return "edited\n\n~~~js\nlet a = 1;\n~~~\n";
  };

  const md = await invokeSerializeBlocksWithBase(invoke, state, {
    blocks: [{ id: "b1", type: "paragraph", content: "edited" }],
    relPath: "note.md",
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.baseId, 12);
  assert.equal(calls[0].args.baseMd, null);
  assert.equal(calls[1].args.baseId, null);
  assert.equal(calls[1].args.baseMd, "orig\n\n~~~js\nlet a = 1;\n~~~\n");
  assert.equal(md, "edited\n\n~~~js\nlet a = 1;\n~~~\n");
  assert.equal(state.loadedBaseId, null);
});

test("Point 2: Raw/Block switch during in-flight save never stamps stale base_id or uses newer baseMd on retry", async () => {
  const state = {
    vault: { root_path: "V:/vault" },
    currentFile: "note.md",
    rawMode: false,
    externalConflict: null,
    activatingVault: false,
    loadedBaseMd: null,
    loadedBaseId: null,
    loadedBaseGen: 0,
  };
  setLoadedBase(state, "M1 base", 42);

  let releaseFirst;
  const firstHeld = new Promise((r) => {
    releaseFirst = r;
  });
  const saveCalls = [];
  const statuses = [];
  const errors = [];
  const conflicts = [];

  const invoke = async (cmd, args) => {
    saveCalls.push({ cmd, args });
    if (saveCalls.length === 1) {
      await firstHeld;
      return { raw_md: "", disk_hash: "", conflict: false, base_missing: true };
    }
    return {
      raw_md: "M1 edited",
      disk_hash: "h-m1",
      conflict: false,
      base_id: 777,
    };
  };

  const coord = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vault.root_path,
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => "h0",
    capturePayload: () => ({
      mode: "blocks",
      blocks: [{ id: "b1", type: "paragraph", content: "M1 edited" }],
      baseSnap: captureLoadedBase(state),
    }),
    isBlockedByConflict: () => Boolean(state.externalConflict),
    isLocked: () => state.activatingVault,
    setDirtyFlag: () => {},
    setSaveStatus: (s) => statuses.push(s),
    invokeSave: async ({ relPath, blocks, baseSnap, expectedHash, expectAbsent, force, saveTrigger, requireRollback }) =>
      invokeSaveNoteBlocksWithBase(
        invoke,
        state,
        { relPath, blocks, expectedHash, expectAbsent, force, saveTrigger, requireRollback },
        baseSnap
      ),
    onConflict: async (c) => conflicts.push(c),
    onSaved: ({ mode, baseSnap, res }) => {
      if (mode === "blocks") {
        bindLoadedBaseIdIfCurrent(state, baseSnap?.baseGen, res.base_id);
      }
    },
    onSaveError: (e) => errors.push(e),
  });

  coord.markDirty();
  const flushPromise = coord.flushSave({ drainNewer: false });

  // User switches Block -> Raw -> edits -> Raw -> Block while save #1 is in flight.
  setLoadedBase(state, "M2 newer base", null);
  const m2Gen = state.loadedBaseGen;

  releaseFirst();
  await flushPromise;

  assert.equal(errors.length, 0);
  assert.equal(conflicts.length, 0);
  assert.equal(saveCalls.length, 2);
  // Retry must use save #1's own captured baseMd ("M1 base"), NOT "M2 newer base".
  assert.equal(saveCalls[1].args.baseId, null);
  assert.equal(saveCalls[1].args.baseMd, "M1 base");
  // Stale save reply (base_id=777) must NOT stamp onto M2's newer loadedBaseMd.
  assert.equal(state.loadedBaseGen, m2Gen);
  assert.equal(state.loadedBaseMd, "M2 newer base");
  assert.equal(state.loadedBaseId, null);

  // Clearing base bumps generation too.
  clearLoadedBase(state);
  assert.equal(state.loadedBaseGen, m2Gen + 1);
  assert.equal(state.loadedBaseMd, null);
  assert.equal(state.loadedBaseId, null);
});

test("Point 2 (1c): persistent base_missing throws so createSaveCoordinator keeps note unsaved and preserves text", async () => {
  for (const tc of [
    { name: "no loadedBaseMd", baseMd: null, expectedCalls: 1 },
    { name: "retry also returns base_missing", baseMd: "orig base", expectedCalls: 2 },
  ]) {
    const state = {
      vault: { root_path: "V:/vault" },
      currentFile: "note.md",
      rawMode: false,
      externalConflict: null,
      activatingVault: false,
      loadedBaseMd: null,
      loadedBaseId: null,
      loadedBaseGen: 0,
    };
    setLoadedBase(state, tc.baseMd, 77);
    const editorBlocks = [{ id: "b1", type: "paragraph", content: "important unsaved text" }];
    const calls = [];
    const statuses = [];
    const savedCalls = [];
    const errors = [];
    let dirtyFlag = false;
    let nextTimer = 1;

    const invoke = async (cmd, args) => {
      calls.push({ cmd, args });
      return { raw_md: "", disk_hash: "", conflict: false, base_missing: true };
    };

    const coord = createSaveCoordinator({
      getActiveTarget: () => ({
        vaultPath: state.vault.root_path,
        relPath: state.currentFile,
        rawMode: state.rawMode,
      }),
      getExpectedHash: () => "h0",
      capturePayload: () => ({
        mode: "blocks",
        blocks: editorBlocks,
        baseSnap: captureLoadedBase(state),
      }),
      isBlockedByConflict: () => Boolean(state.externalConflict),
      isLocked: () => state.activatingVault,
      setDirtyFlag: (d) => {
        dirtyFlag = d;
      },
      setSaveStatus: (s) => statuses.push(s),
      invokeSave: async ({
        relPath,
        blocks,
        baseSnap,
        expectedHash,
        expectAbsent,
        force,
        saveTrigger,
        requireRollback,
      }) =>
        invokeSaveNoteBlocksWithBase(
          invoke,
          state,
          { relPath, blocks, expectedHash, expectAbsent, force, saveTrigger, requireRollback },
          baseSnap
        ),
      onConflict: async () => {
        throw new Error("unexpected conflict");
      },
      onSaved: async (info) => savedCalls.push(info),
      onSaveError: (err) => errors.push(err),
      scheduleTimer: () => nextTimer++,
      clearTimer: () => {},
    });

    coord.markDirty();
    const ok = await coord.flushSave({ drainNewer: false });

    assert.equal(calls.length, tc.expectedCalls, `${tc.name}: invoke count`);
    assert.equal(ok, false, `${tc.name}: flushSave must return false`);
    assert.equal(coord.isDirty(), true, `${tc.name}: coordinator must remain dirty`);
    assert.equal(dirtyFlag, true, `${tc.name}: dirty flag must remain true`);
    assert.equal(savedCalls.length, 0, `${tc.name}: onSaved must not fire`);
    assert.equal(errors.length, 1, `${tc.name}: onSaveError must fire once`);
    assert.equal(statuses.includes("failed"), true, `${tc.name}: status must show failed`);
    assert.equal(statuses.includes("saved"), false, `${tc.name}: status must never show saved`);
    assert.equal(editorBlocks[0].content, "important unsaved text", `${tc.name}: editor text kept`);
  }
});

test("Item 6 (1d): BASE_ID_MISSING shows plain message in onSaveError and oversized-delete guard", async () => {
  assert.equal(
    formatSaveErrorToast(new Error(BASE_ID_MISSING_ERR)),
    "Skillweaver could not save this note yet. Your text is still here, and it will try again."
  );
  assert.equal(formatSaveErrorToast(new Error("disk full")), "Save failed: Error: disk full");

  const toasts = [];
  const guard = createOversizedDeleteGuard({
    getSnapshot: () => ({
      vaultRoot: "V:/vault",
      relPath: "big.md",
      rawMode: false,
      activatingVault: false,
      expectedHash: "h0",
      saveEditRev: 0,
      docGen: 1,
      docRevision: 1,
      hasConflict: false,
    }),
    checkNoteOnDisk: async () => ({ exists: true, disk_hash: "h0" }),
    isDirtyOrInFlight: () => true,
    flushSaveChecked: async () => {
      throw new Error(BASE_ID_MISSING_ERR);
    },
    getHistorySettings: async () => ({ enabled: false }),
    confirmModal: async () => true,
    showToast: (msg, isErr) => toasts.push({ msg, isErr }),
  });

  const ok = await guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024, blockCount: 1 });
  assert.equal(ok, false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].msg, BASE_ID_MISSING_SAVE_TOAST);
  assert.equal(toasts[0].msg.includes("BASE_ID_MISSING"), false);
});
