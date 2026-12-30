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
import {
  createCloseGuard,
  createNavigationTracker,
  createSaveCoordinator,
  runGuardedNavigation,
} from "../../ui/app/save-queue.js";
import { classifyAiEditOps } from "../../ui/editor/slash.js";

function createFixture({ rawMode = true } = {}) {
  const state = {
    vaultPath: "C:\\VaultA",
    currentFile: "note.md",
    rawMode,
    rawText: "Initial",
    blocks: [{ id: "b1", type: "paragraph", content: "Initial" }],
    isDirty: false,
    lastKnownDiskHash: "h0",
    externalConflict: null,
    statusHistory: [],
    errors: [],
    diskWrites: [],
  };

  const pendingSaves = [];
  const timers = new Map();
  let nextTimerId = 1;

  const coord = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vaultPath,
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () =>
      state.rawMode
        ? { mode: "raw", rawMd: state.rawText }
        : { mode: "blocks", blocks: structuredClone(state.blocks) },
    isBlockedByConflict: () => Boolean(state.externalConflict),
    setDirtyFlag: (dirty) => {
      state.isDirty = dirty;
    },
    setSaveStatus: (mode) => {
      state.statusHistory.push(mode);
    },
    invokeSave: async (req) => {
      return new Promise((resolve, reject) => {
        pendingSaves.push({ req, resolve, reject });
      });
    },
    onConflict: ({ res }) => {
      state.externalConflict = res;
    },
    onSaved: ({ res }) => {
      state.lastKnownDiskHash = res.disk_hash;
    },
    onSaveError: ({ err }) => {
      state.errors.push(String(err));
    },
    autosaveDelayMs: 900,
    scheduleTimer: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  coord.resetForNote(state.vaultPath, state.currentFile);

  async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) {
      await Promise.resolve();
    }
  }

  async function fireAutosaveTimers() {
    const fns = Array.from(timers.values());
    timers.clear();
    for (const fn of fns) {
      fn();
    }
    await flushMicrotasks();
  }

  return { state, coord, pendingSaves, timers, fireAutosaveTimers, flushMicrotasks };
}

test("QA-01: newer edit made while raw save is in flight stays dirty and flushes sequentially", async () => {
  const { state, coord, pendingSaves, fireAutosaveTimers, flushMicrotasks } = createFixture({
    rawMode: true,
  });

  // Edit 1 + manual Ctrl+S save (held in flight)
  state.rawText = "First version";
  coord.markDirty();
  const firstFlush = coord.flushSave({ drainNewer: false });
  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].req.rawMd, "First version");
  assert.equal(pendingSaves[0].req.expectedHash, "h0");

  // Edit 2 arrives while Save 1 is still in flight
  state.rawText = "Second version";
  coord.scheduleAutoSave();
  assert.equal(state.isDirty, true);

  // Release Save 1
  pendingSaves[0].resolve({ conflict: false, disk_hash: "h1", raw_md: "First version" });
  const firstOk = await firstFlush;
  assert.equal(firstOk, true);
  // Newer edit MUST stay dirty until its own save succeeds
  assert.equal(state.isDirty, true);
  assert.equal(state.statusHistory[state.statusHistory.length - 1], "unsaved");
  assert.equal(state.lastKnownDiskHash, "h1");

  // Autosave fires for Edit 2
  await fireAutosaveTimers();
  assert.equal(pendingSaves.length, 2);
  assert.equal(pendingSaves[1].req.rawMd, "Second version");
  assert.equal(pendingSaves[1].req.expectedHash, "h1");

  pendingSaves[1].resolve({ conflict: false, disk_hash: "h2", raw_md: "Second version" });
  await flushMicrotasks();
  assert.equal(state.isDirty, false);
  assert.equal(state.lastKnownDiskHash, "h2");
  assert.equal(state.statusHistory[state.statusHistory.length - 1], "saved");
});

test("QA-01: block editor mode flushSave waits for in-flight save and flushes newer edits before switching", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: false });

  state.blocks = [{ id: "b1", type: "paragraph", content: "Block v1" }];
  coord.markDirty();
  const firstFlush = coord.flushSave();
  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].req.mode, "blocks");

  state.blocks = [{ id: "b1", type: "paragraph", content: "Block v2" }];
  coord.scheduleAutoSave();

  // Caller triggers flushSave (e.g., switching notes) while Save 1 is still pending
  const switchFlush = coord.flushSave();

  pendingSaves[0].resolve({ conflict: false, disk_hash: "hb1" });
  await flushMicrotasks();

  // flushSave loop automatically started Save 2 with updated hash
  assert.equal(pendingSaves.length, 2);
  assert.equal(pendingSaves[1].req.blocks[0].content, "Block v2");
  assert.equal(pendingSaves[1].req.expectedHash, "hb1");

  pendingSaves[1].resolve({ conflict: false, disk_hash: "hb2" });
  const [ok1, ok2] = await Promise.all([firstFlush, switchFlush]);
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.equal(state.isDirty, false);
});

test("QA-01: failed save keeps dirty state and blocks switch flush", async () => {
  const { state, coord, pendingSaves } = createFixture({ rawMode: true });

  state.rawText = "Unsaved edit";
  coord.markDirty();
  const flush = coord.flushSave();
  assert.equal(pendingSaves.length, 1);

  pendingSaves[0].reject(new Error("disk full"));
  const ok = await flush;
  assert.equal(ok, false);
  assert.equal(state.isDirty, true);
  assert.equal(state.errors.length, 1);
  assert.equal(state.statusHistory[state.statusHistory.length - 1], "failed");
});

test("QA-04: createNavigationTracker rejects stale note opens across note and vault switches", () => {
  let activeVault = "C:\\VaultA";
  const nav = createNavigationTracker(() => activeVault);

  const slowToken = nav.begin();
  assert.equal(nav.isCurrent(slowToken), true);

  const fastToken = nav.begin();
  assert.equal(nav.isCurrent(slowToken), false);
  assert.equal(nav.isCurrent(fastToken), true);

  // Vault switch invalidates even without another note open
  activeVault = "C:\\VaultB";
  assert.equal(nav.isCurrent(fastToken), false);

  const vaultBToken = nav.begin();
  assert.equal(nav.isCurrent(vaultBToken), true);
  nav.invalidate();
  assert.equal(nav.isCurrent(vaultBToken), false);
});

test("QA-01: editing outgoing note while next note open_note is pending flushes edit before switching", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  const nav = createNavigationTracker(() => state.vaultPath);

  let resolveOpen;
  const openPromise = new Promise((resolve) => {
    resolveOpen = resolve;
  });
  let appliedRel = null;

  const navPromise = runGuardedNavigation({
    navTracker: nav,
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    isSameNoteTarget: (payload) => state.currentFile === payload.rel_path,
    load: () => openPromise,
    apply: (payload) => {
      appliedRel = payload.rel_path;
      state.currentFile = payload.rel_path;
      coord.resetForNote(state.vaultPath, payload.rel_path);
    },
  });

  // Note A was clean at click time; no save yet while Note B is loading
  await flushMicrotasks();
  assert.equal(pendingSaves.length, 0);

  // User edits Note A while Note B is still in flight
  state.rawText = "Edited while loading Note B";
  coord.scheduleAutoSave();
  assert.equal(state.isDirty, true);

  // Note B payload resolves: guarded navigation must NOT apply Note B yet; it must flush Note A first
  resolveOpen({ rel_path: "next.md", raw_md: "# Next" });
  await flushMicrotasks();
  assert.equal(appliedRel, null);
  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].req.relPath, "note.md");
  assert.equal(pendingSaves[0].req.rawMd, "Edited while loading Note B");

  // Once Note A save commits, Note B is applied cleanly
  pendingSaves[0].resolve({ conflict: false, disk_hash: "h-saved" });
  const switched = await navPromise;
  assert.equal(switched, true);
  assert.equal(appliedRel, "next.md");
  assert.equal(state.currentFile, "next.md");
});

test("QA-01: conflict arriving during pending open_note aborts switch and preserves outgoing note", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  const nav = createNavigationTracker(() => state.vaultPath);

  let resolveOpen;
  let blockedCount = 0;
  let appliedRel = null;
  const navPromise = runGuardedNavigation({
    navTracker: nav,
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    onConflictBlocked: () => {
      blockedCount += 1;
    },
    isSameNoteTarget: (payload) => state.currentFile === payload.rel_path,
    load: () =>
      new Promise((resolve) => {
        resolveOpen = resolve;
      }),
    apply: (payload) => {
      appliedRel = payload.rel_path;
      state.currentFile = payload.rel_path;
      coord.resetForNote(state.vaultPath, payload.rel_path);
    },
  });

  await flushMicrotasks();
  state.externalConflict = { kind: "modified", relPath: "note.md" };
  resolveOpen({ rel_path: "next.md", raw_md: "# Next" });

  const switched = await navPromise;
  assert.equal(switched, false);
  assert.equal(blockedCount, 1);
  assert.equal(appliedRel, null);
  assert.equal(pendingSaves.length, 0);
  assert.equal(state.currentFile, "note.md");
});

test("QA-01: re-opening the currently active note after editing during load flushes edit without overwriting it", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  const nav = createNavigationTracker(() => state.vaultPath);

  let resolveOpen;
  let appliedPayload = null;
  const navPromise = runGuardedNavigation({
    navTracker: nav,
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    isSameNoteTarget: (payload) => state.currentFile === payload.rel_path,
    load: () =>
      new Promise((resolve) => {
        resolveOpen = resolve;
      }),
    apply: (payload) => {
      appliedPayload = payload;
    },
  });

  await flushMicrotasks();
  state.rawText = "Fresh live typing";
  coord.scheduleAutoSave();
  resolveOpen({ rel_path: "note.md", raw_md: "Stale disk snapshot" });
  await flushMicrotasks();

  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].req.rawMd, "Fresh live typing");
  pendingSaves[0].resolve({ conflict: false, disk_hash: "h-new" });

  const ok = await navPromise;
  assert.equal(ok, true);
  assert.equal(appliedPayload, null);
  assert.equal(state.rawText, "Fresh live typing");
  assert.equal(state.isDirty, false);
});

test("QA-01: cross-vault folder switch flushes outgoing Vault A edit with vaultPath before activating Vault B", async () => {
  const vaultFiles = {
    "C:\\VaultA": { "Shared.md": "Shared initial" },
    "C:\\VaultB": { "Shared.md": "Shared initial" },
  };
  let activeBackendVault = "C:\\VaultA";
  const callOrder = [];
  const state = {
    vaultPath: "C:\\VaultA",
    currentFile: "Shared.md",
    rawMode: true,
    rawText: "Shared initial",
    isDirty: false,
    lastKnownDiskHash: "h0",
    externalConflict: null,
  };

  const coord = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vaultPath,
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () => ({ mode: "raw", rawMd: state.rawText }),
    isBlockedByConflict: () => Boolean(state.externalConflict),
    setDirtyFlag: (dirty) => {
      state.isDirty = dirty;
    },
    invokeSave: async ({ vaultPath, relPath, rawMd }) => {
      callOrder.push(`save:${vaultPath}:${relPath}`);
      if (vaultPath !== activeBackendVault) {
        throw new Error("Active folder changed before save completed");
      }
      vaultFiles[activeBackendVault][relPath] = rawMd;
      return { conflict: false, disk_hash: "h-a-saved", raw_md: rawMd };
    },
    onSaved: ({ res }) => {
      state.lastKnownDiskHash = res.disk_hash;
    },
    scheduleTimer: () => 1,
    clearTimer: () => {},
  });
  coord.resetForNote(state.vaultPath, state.currentFile);
  const nav = createNavigationTracker(() => state.vaultPath);

  let resolvePick;
  const pickPromise = new Promise((resolve) => {
    resolvePick = resolve;
  });

  const navPromise = runGuardedNavigation({
    navTracker: nav,
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    load: () => pickPromise,
    apply: async (folderPath) => {
      coord.clearAutosaveTimer();
      callOrder.push(`open_folder:${folderPath}`);
      activeBackendVault = folderPath;
      state.vaultPath = folderPath;
      state.currentFile = null;
      coord.resetForNote(folderPath, null);
    },
  });

  await Promise.resolve();
  state.rawText = "Edited in Vault A";
  coord.scheduleAutoSave();
  assert.equal(state.isDirty, true);

  resolvePick("C:\\VaultB");
  const switched = await navPromise;

  assert.equal(switched, true);
  assert.deepEqual(callOrder, ["save:C:\\VaultA:Shared.md", "open_folder:C:\\VaultB"]);
  assert.equal(vaultFiles["C:\\VaultA"]["Shared.md"], "Edited in Vault A");
  assert.equal(vaultFiles["C:\\VaultB"]["Shared.md"], "Shared initial");
  assert.equal(activeBackendVault, "C:\\VaultB");
  assert.equal(state.isDirty, false);
});

test("QA-01: cross-vault folder switch aborts open_folder if outgoing Vault A save fails", async () => {
  const vaultFiles = {
    "C:\\VaultA": { "Shared.md": "Shared initial" },
    "C:\\VaultB": { "Shared.md": "Shared initial" },
  };
  let activeBackendVault = "C:\\VaultA";
  let openFolderCalls = 0;
  const errors = [];
  const state = {
    vaultPath: "C:\\VaultA",
    currentFile: "Shared.md",
    rawMode: true,
    rawText: "Shared initial",
    isDirty: false,
    lastKnownDiskHash: "h0",
    externalConflict: null,
  };

  const coord = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vaultPath,
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () => ({ mode: "raw", rawMd: state.rawText }),
    isBlockedByConflict: () => Boolean(state.externalConflict),
    setDirtyFlag: (dirty) => {
      state.isDirty = dirty;
    },
    invokeSave: async () => {
      throw new Error("Simulated save failure");
    },
    onSaveError: ({ err }) => {
      errors.push(String(err));
    },
    scheduleTimer: () => 1,
    clearTimer: () => {},
  });
  coord.resetForNote(state.vaultPath, state.currentFile);
  const nav = createNavigationTracker(() => state.vaultPath);

  let resolvePick;
  const navPromise = runGuardedNavigation({
    navTracker: nav,
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    load: () =>
      new Promise((resolve) => {
        resolvePick = resolve;
      }),
    apply: async (folderPath) => {
      openFolderCalls += 1;
      activeBackendVault = folderPath;
    },
  });

  await Promise.resolve();
  state.rawText = "Unsaved Vault A edit";
  coord.scheduleAutoSave();

  resolvePick("C:\\VaultB");
  const switched = await navPromise;

  assert.equal(switched, false);
  assert.equal(openFolderCalls, 0);
  assert.equal(activeBackendVault, "C:\\VaultA");
  assert.equal(vaultFiles["C:\\VaultB"]["Shared.md"], "Shared initial");
  assert.equal(state.isDirty, true);
  assert.equal(errors.length, 1);
});

test("QA-01: save coordinator ignores edits while vault activation lock is held and resumes after unlock", async () => {
  const state = {
    vaultPath: "C:\\VaultA",
    currentFile: "Shared.md",
    activatingVault: false,
    rawMode: true,
    rawText: "Initial A",
    isDirty: false,
    lastKnownDiskHash: "h0",
    externalConflict: null,
    statusHistory: [],
  };
  const timers = new Map();
  let nextTimerId = 1;
  const pendingSaves = [];

  const coord = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vaultPath,
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () => ({ mode: "raw", rawMd: state.rawText }),
    isBlockedByConflict: () => Boolean(state.externalConflict),
    isLocked: () => state.activatingVault,
    setDirtyFlag: (dirty) => {
      state.isDirty = dirty;
    },
    setSaveStatus: (mode) => {
      state.statusHistory.push(mode);
    },
    invokeSave: async (req) => {
      pendingSaves.push(req);
      return { conflict: false, disk_hash: "h1", raw_md: req.rawMd };
    },
    onSaved: ({ res }) => {
      state.lastKnownDiskHash = res.disk_hash;
    },
    scheduleTimer: (fn) => {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });
  coord.resetForNote(state.vaultPath, state.currentFile);

  // Lock active during open_folder activation: edits must NOT mark dirty, set Unsaved, or schedule timers.
  state.activatingVault = true;
  assert.equal(coord.markDirty(), false);
  coord.scheduleAutoSave();
  assert.equal(state.isDirty, false);
  assert.equal(coord.isDirty(), false);
  assert.equal(timers.size, 0);
  assert.equal(pendingSaves.length, 0);
  assert.deepEqual(state.statusHistory, []);

  // If activation fails and unlocks back on Vault A, normal editing/saving resumes cleanly.
  state.activatingVault = false;
  state.rawText = "Edited after unlock";
  coord.scheduleAutoSave();
  assert.equal(state.isDirty, true);
  assert.equal(state.statusHistory[state.statusHistory.length - 1], "unsaved");
  const ok = await coord.flushSave();
  assert.equal(ok, true);
  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].vaultPath, "C:\\VaultA");
  assert.equal(state.isDirty, false);
});

test("createCloseGuard blocks beforeunload and waits for in-flight + newer revisions before closing", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  let confirmCloseCalls = 0;
  let flushPrefsCalls = 0;
  let blockedCalls = 0;

  const closeGuard = createCloseGuard({
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    onCloseBlocked: () => {
      blockedCalls += 1;
    },
    onFlushPrefs: () => {
      flushPrefsCalls += 1;
    },
    onConfirmClose: async () => {
      confirmCloseCalls += 1;
    },
  });

  // Save v1 in flight while v2 is edited concurrently
  state.rawText = "Version 1";
  coord.markDirty();
  const v1Flush = coord.flushSave({ drainNewer: false });
  assert.equal(pendingSaves.length, 1);

  state.rawText = "Version 2 (latest)";
  coord.scheduleAutoSave();

  let prevented = false;
  const unloadEvent = {
    returnValue: undefined,
    preventDefault() {
      prevented = true;
    },
  };
  assert.equal(closeGuard.handleBeforeUnload(unloadEvent), true);
  assert.equal(prevented, true);
  assert.equal(unloadEvent.returnValue, "");

  // Desktop close request must wait for both v1 and v2 to save before calling confirm_window_close.
  const closePromise = closeGuard.requestClose();
  await flushMicrotasks();
  assert.equal(confirmCloseCalls, 0);

  pendingSaves[0].resolve({ conflict: false, disk_hash: "h1", raw_md: "Version 1" });
  await v1Flush;
  await flushMicrotasks();

  assert.equal(pendingSaves.length, 2);
  assert.equal(pendingSaves[1].req.rawMd, "Version 2 (latest)");
  assert.equal(confirmCloseCalls, 0);

  pendingSaves[1].resolve({ conflict: false, disk_hash: "h2", raw_md: "Version 2 (latest)" });
  const closed = await closePromise;

  assert.equal(closed, true);
  assert.equal(confirmCloseCalls, 1);
  assert.equal(blockedCalls, 0);
  assert.ok(flushPrefsCalls >= 1);
  assert.equal(closeGuard.isClosingAllowed(), true);
  assert.equal(closeGuard.handleBeforeUnload({ preventDefault() {} }), false);
});

test("createCloseGuard keeps window open when saving fails on close", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  let confirmCloseCalls = 0;
  let blockedCalls = 0;

  const closeGuard = createCloseGuard({
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    onCloseBlocked: () => {
      blockedCalls += 1;
    },
    onConfirmClose: async () => {
      confirmCloseCalls += 1;
    },
  });

  state.rawText = "Unsaved edit";
  coord.scheduleAutoSave();

  const closePromise = closeGuard.requestClose();
  await flushMicrotasks();
  assert.equal(pendingSaves.length, 1);
  pendingSaves[0].reject(new Error("disk write failed"));

  const closed = await closePromise;
  assert.equal(closed, false);
  assert.equal(confirmCloseCalls, 0);
  assert.equal(blockedCalls, 1);
  assert.equal(closeGuard.isClosingAllowed(), false);
  assert.equal(state.isDirty, true);
});

test("QA-05: pending requireRollback survives manual/auto edits, save failure, and conflict retries", async () => {
  const { state, coord, pendingSaves } = createFixture({ rawMode: true });

  // Bulk AI edit marks rollback required; subsequent manual and auto edits must never downgrade it.
  state.rawText = "Bulk AI output";
  coord.markDirty("ai", { requireRollback: true });
  state.rawText = "Manual tweak on top";
  coord.markDirty("manual");
  state.rawText = "Autosave follow-up";
  coord.markDirty("auto");

  const firstAttempt = coord.flushSave();
  assert.equal(pendingSaves.length, 1);
  assert.equal(pendingSaves[0].req.saveTrigger, "ai_rollback");
  assert.equal(pendingSaves[0].req.requireRollback, true);

  // Rejected write keeps rollback requirement intact for the next flush.
  pendingSaves[0].reject(new Error("transient io failure"));
  assert.equal(await firstAttempt, false);

  const retryAfterErr = coord.flushSave({ trigger: "manual" });
  assert.equal(pendingSaves.length, 2);
  assert.equal(pendingSaves[1].req.saveTrigger, "ai_rollback");
  assert.equal(pendingSaves[1].req.requireRollback, true);

  // Conflict response also restores rollback requirement for force retry.
  pendingSaves[1].resolve({ conflict: true, disk_hash: "disk-newer", raw_md: "Remote" });
  assert.equal(await retryAfterErr, false);
  assert.ok(state.externalConflict);

  state.externalConflict = null;
  const forceRetry = coord.flushSave({ force: true, trigger: "manual" });
  assert.equal(pendingSaves.length, 3);
  assert.equal(pendingSaves[2].req.force, true);
  assert.equal(pendingSaves[2].req.saveTrigger, "ai_rollback");
  assert.equal(pendingSaves[2].req.requireRollback, true);

  pendingSaves[2].resolve({ conflict: false, disk_hash: "h-final" });
  assert.equal(await forceRetry, true);

  // Once committed, a normal manual edit no longer requires AI rollback.
  state.rawText = "Clean manual edit";
  coord.markDirty("manual");
  const cleanSave = coord.flushSave();
  assert.equal(pendingSaves.length, 4);
  assert.equal(pendingSaves[3].req.saveTrigger, "manual");
  assert.equal(pendingSaves[3].req.requireRollback, false);
  pendingSaves[3].resolve({ conflict: false, disk_hash: "h-clean" });
  assert.equal(await cleanSave, true);
});

test("QA-05: classifyAiEditOps enforces bulk rollback for destructive, multi-block, and whole-note edits", () => {
  const twoBlocks = [
    { id: "b1", type: "paragraph", content: "First" },
    { id: "b2", type: "paragraph", content: "Second" },
  ];
  const singleBlockNote = [{ id: "only", type: "paragraph", content: "Whole doc" }];

  assert.deepEqual(
    classifyAiEditOps([{ op: "replace", block_id: "b1", block: { type: "paragraph", content: "Edited" } }], twoBlocks),
    { validOpCount: 1, isBulk: false }
  );
  assert.deepEqual(
    classifyAiEditOps([{ op: "replace", block_id: "only", block: { type: "paragraph", content: "Whole rewrite" } }], singleBlockNote),
    { validOpCount: 1, isBulk: true }
  );
  assert.deepEqual(
    classifyAiEditOps([{ op: "delete", block_id: "b1" }], twoBlocks),
    { validOpCount: 1, isBulk: true }
  );
  assert.deepEqual(
    classifyAiEditOps(
      [{ op: "replace", block_id: "b1", blocks: [{ type: "paragraph", content: "A" }, { type: "paragraph", content: "B" }] }],
      twoBlocks
    ),
    { validOpCount: 1, isBulk: true }
  );
  assert.deepEqual(
    classifyAiEditOps(
      [
        { op: "replace", block_id: "b1", block: { type: "paragraph", content: "A" } },
        { op: "insert_after", block_id: "b2", block: { type: "paragraph", content: "New" } },
      ],
      twoBlocks
    ),
    { validOpCount: 2, isBulk: true }
  );
  assert.deepEqual(
    classifyAiEditOps(
      [
        {
          op: "append",
          blocks: [
            { type: "paragraph", content: "P1" },
            { type: "paragraph", content: "P2" },
          ],
        },
      ],
      twoBlocks
    ),
    { validOpCount: 1, isBulk: true }
  );
  assert.deepEqual(
    classifyAiEditOps(
      [{ op: "append", blocks: [{ type: "paragraph", content: "Single append" }] }],
      twoBlocks
    ),
    { validOpCount: 1, isBulk: false }
  );
});

test("F2: requestHideToTray waits for in-flight save and newer edits before hiding", async () => {
  const { state, coord, pendingSaves, flushMicrotasks } = createFixture({ rawMode: true });
  let hideCalls = 0;
  let ackCalls = 0;
  let cancelCalls = 0;
  const closeGuard = createCloseGuard({
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    onAckCloseRequest: () => {
      ackCalls += 1;
    },
    onConfirmHideToTray: async () => {
      hideCalls += 1;
    },
    onCancelClose: async () => {
      cancelCalls += 1;
    },
  });

  state.rawText = "Draft 1";
  coord.markDirty();
  const firstFlush = coord.flushSave({ drainNewer: false });
  state.rawText = "Draft 2";
  coord.scheduleAutoSave();

  const hidePromise = closeGuard.requestHideToTray();
  assert.equal(ackCalls, 1);
  assert.equal(hideCalls, 0);

  pendingSaves[0].resolve({ conflict: false, disk_hash: "h1" });
  await firstFlush;
  await flushMicrotasks();
  assert.equal(hideCalls, 0);
  assert.equal(pendingSaves.length, 2);

  pendingSaves[1].resolve({ conflict: false, disk_hash: "h2" });
  assert.equal(await hidePromise, true);
  assert.equal(hideCalls, 1);
  assert.equal(cancelCalls, 0);
});

test("F2: requestHideToTray and requestClose keep window open and cancel on conflict or failure", async () => {
  const { state, coord, pendingSaves } = createFixture({ rawMode: true });
  let hideCalls = 0;
  let closeCalls = 0;
  let cancelCalls = 0;
  const closeGuard = createCloseGuard({
    saveCoordinator: coord,
    hasConflict: () => Boolean(state.externalConflict),
    onConfirmHideToTray: async () => {
      hideCalls += 1;
    },
    onConfirmClose: async () => {
      closeCalls += 1;
    },
    onCancelClose: async () => {
      cancelCalls += 1;
    },
  });

  state.externalConflict = { kind: "modified" };
  assert.equal(await closeGuard.requestHideToTray(), false);
  assert.equal(hideCalls, 0);
  assert.equal(cancelCalls, 1);

  assert.equal(await closeGuard.requestClose(), false);
  assert.equal(closeCalls, 0);
  assert.equal(cancelCalls, 2);

  state.externalConflict = null;
  state.rawText = "Fails to save";
  coord.markDirty();
  const hideFail = closeGuard.requestHideToTray();
  pendingSaves[0].reject(new Error("disk read-only"));
  assert.equal(await hideFail, false);
  assert.equal(hideCalls, 0);
  assert.equal(cancelCalls, 3);
});

test("F3: failed save retries with backoff, never forces overwrite, toasts once, and recovers", async () => {
  const scheduled = [];
  const errors = [];
  const state = {
    vaultPath: "C:\\VaultA",
    currentFile: "note.md",
    rawMode: true,
    rawText: "Initial",
    isDirty: false,
    lastKnownDiskHash: "h0",
    externalConflict: null,
    statusHistory: [],
  };
  const pendingSaves = [];
  let nextTimerId = 1;
  const timers = new Map();
  const coord = createSaveCoordinator({
    getActiveTarget: () => ({ vaultPath: state.vaultPath, relPath: state.currentFile }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () => ({ mode: "raw", rawMd: state.rawText }),
    isBlockedByConflict: () => Boolean(state.externalConflict),
    setDirtyFlag: (d) => { state.isDirty = d; },
    setSaveStatus: (s) => { state.statusHistory.push(s); },
    invokeSave: (req) => new Promise((resolve, reject) => { pendingSaves.push({ req, resolve, reject }); }),
    onSaved: ({ res }) => { state.lastKnownDiskHash = res.disk_hash; },
    onSaveError: (info) => { errors.push(info); },
    scheduleTimer: (fn, ms) => {
      const id = nextTimerId++;
      scheduled.push(ms);
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => timers.delete(id),
  });
  coord.resetForNote(state.vaultPath, state.currentFile);

  const fireNext = async () => {
    const first = timers.entries().next();
    if (first.done) return;
    timers.delete(first.value[0]);
    first.value[1]();
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  state.rawText = "Edit 1";
  coord.markDirty();
  const p0 = coord.flushSave();
  pendingSaves[0].reject(new Error("locked"));
  assert.equal(await p0, false);
  assert.equal(state.statusHistory.at(-1), "failed");
  assert.equal(errors[0].isFirstFailure, true);
  assert.equal(coord.hasPendingRetry(), true);

  for (let i = 1; i <= 5; i++) {
    await fireNext();
    assert.equal(pendingSaves[i].req.force, false);
    pendingSaves[i].reject(new Error("still locked"));
    for (let k = 0; k < 8; k++) await Promise.resolve();
    assert.equal(errors[i].isFirstFailure, false);
  }
  assert.deepEqual(scheduled, [1000, 2000, 5000, 10000, 30000, 30000]);

  await fireNext();
  pendingSaves[6].resolve({ conflict: false, disk_hash: "h1" });
  for (let k = 0; k < 8; k++) await Promise.resolve();
  assert.equal(state.statusHistory.at(-1), "saved");
  assert.equal(state.isDirty, false);
  assert.equal(coord.hasPendingRetry(), false);
});

test("F3: retry stops on note switch, folder switch, and conflict; retryNow runs non-forced", async () => {
  const { state, coord, pendingSaves, timers, flushMicrotasks } = createFixture({ rawMode: true });

  // Note switch cancels retry
  state.rawText = "Old note edit";
  coord.markDirty();
  let p = coord.flushSave();
  pendingSaves[0].reject(new Error("locked"));
  await p;
  assert.equal(coord.hasPendingRetry(), true);
  state.currentFile = "other.md";
  coord.resetForNote(state.vaultPath, state.currentFile);
  assert.equal(coord.hasPendingRetry(), false);
  assert.equal(timers.size, 0);

  // Folder switch cancels retry
  state.rawText = "Vault A edit";
  coord.markDirty();
  p = coord.flushSave();
  pendingSaves[1].reject(new Error("locked"));
  await p;
  assert.equal(coord.hasPendingRetry(), true);
  state.vaultPath = "C:\\VaultB";
  assert.equal(coord.isDirty(), false);
  assert.equal(coord.hasPendingRetry(), false);

  // Conflict stops retry and never forces overwrite
  coord.resetForNote(state.vaultPath, state.currentFile);
  state.rawText = "Conflict edit";
  coord.markDirty();
  p = coord.flushSave();
  pendingSaves[2].reject(new Error("locked"));
  await p;
  assert.equal(coord.hasPendingRetry(), true);
  const retryP = coord.retryNow();
  assert.equal(pendingSaves[3].req.force, false);
  pendingSaves[3].resolve({ conflict: true, disk_hash: "h-ext" });
  assert.equal(await retryP, false);
  await flushMicrotasks();
  assert.equal(coord.hasPendingRetry(), false);
});
