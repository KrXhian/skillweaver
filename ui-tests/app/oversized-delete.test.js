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
  HISTORY_EFFECTIVE_NOTE_CAP_BYTES,
  HISTORY_HARD_SKIP_NOTE_BYTES,
  buildBackupRelPath,
  createOversizedDeleteGuard,
  utf8ByteLength,
} from "../../ui/app/oversized-delete.js";

function makeHarness(overrides = {}) {
  const state = {
    vaultRoot: "C:\\vault",
    relPath: "big.md",
    rawMode: false,
    activatingVault: false,
    expectedHash: "hash-orig",
    saveEditRev: 0,
    docGen: 1,
    docRevision: 10,
    hasConflict: false,
    dirty: false,
    historyEnabled: true,
    disk: { exists: true, disk_hash: "hash-orig", raw_md: "orig", blocks: [], backlinks: [], mtime_ms: 1 },
    modalChoice: true,
    flushOk: true,
    backupOk: true,
  };
  const calls = {
    conflicts: [],
    toasts: [],
    flushes: 0,
    backups: [],
    modalArgs: [],
    refreshes: 0,
  };
  const guard = createOversizedDeleteGuard({
    getSnapshot: () => ({
      vaultRoot: state.vaultRoot,
      relPath: state.relPath,
      rawMode: state.rawMode,
      activatingVault: state.activatingVault,
      expectedHash: state.expectedHash,
      saveEditRev: state.saveEditRev,
      docGen: state.docGen,
      docRevision: state.docRevision,
      hasConflict: state.hasConflict,
    }),
    checkNoteOnDisk: async () => state.disk,
    showConflictBanner: (c) => calls.conflicts.push(c),
    isDirtyOrInFlight: () => state.dirty,
    flushSaveChecked: async () => {
      calls.flushes += 1;
      if (!state.flushOk) return false;
      state.expectedHash = "hash-flushed";
      state.saveEditRev += 1;
      return true;
    },
    getHistorySettings: async () => ({ enabled: state.historyEnabled }),
    serializeCurrentNote: async () => "PRE-DELETE-FULL-TEXT",
    createBackupNote: async (args) => {
      calls.backups.push(args);
      if (!state.backupOk) throw new Error("disk full");
      return { rel_path: args.relPath };
    },
    confirmModal: async (args) => {
      calls.modalArgs.push(args);
      if (typeof state.onModalOpen === "function") state.onModalOpen(state);
      return state.modalChoice;
    },
    showToast: (msg, isErr) => calls.toasts.push({ msg, isErr }),
    refreshAfterBackup: () => {
      calls.refreshes += 1;
    },
    ...overrides,
  });
  return { state, calls, guard };
}

test("OversizedDeleteGuard discloses no Ctrl+Z and no Version History recovery for both history ON and OFF", async () => {
  const hOn = makeHarness();
  hOn.state.historyEnabled = true;
  hOn.state.modalChoice = null; // cancel
  assert.equal(await hOn.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024, blockCount: 2 }), false);
  const descOn = hOn.calls.modalArgs[0].description;
  assert.match(descOn, /Ctrl\+Z cannot undo/i);
  assert.match(descOn, /4 MiB/i);
  assert.doesNotMatch(descOn, /reload from disk/i);
  assert.equal(hOn.calls.flushes, 0);
  assert.equal(hOn.calls.backups.length, 0);

  const hOff = makeHarness();
  hOff.state.historyEnabled = false;
  hOff.state.modalChoice = null;
  assert.equal(await hOff.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024, blockCount: 1 }), false);
  assert.match(hOff.calls.modalArgs[0].description, /disabled/i);
});

test("OversizedDeleteGuard P0: external disk modification (large or small) during modal cancels delete and shows conflict", async () => {
  for (const label of ["small", "4400021-byte"]) {
    const h = makeHarness();
    h.state.onModalOpen = (st) => {
      st.disk = {
        exists: true,
        disk_hash: `hash-external-${label}`,
        raw_md: "EXTERNAL-REVISION-X",
        blocks: [],
        backlinks: [],
        mtime_ms: 2,
      };
    };
    const ok = await h.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024, blockCount: 2 });
    assert.equal(ok, false, `${label}: must abort delete on competing disk write`);
    assert.equal(h.calls.conflicts.length, 1);
    assert.equal(h.calls.conflicts[0].kind, "modified");
    assert.equal(h.calls.conflicts[0].diskHash, `hash-external-${label}`);
    assert.equal(h.calls.flushes, 0, `${label}: must never flush stale content over competing write`);
  }
});

test("OversizedDeleteGuard P0: external deletion, watcher reload, note switch, and failed checked flush all abort", async () => {
  // External delete
  const hDel = makeHarness();
  hDel.state.onModalOpen = (st) => {
    st.disk = { exists: false, disk_hash: "" };
  };
  assert.equal(await hDel.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), false);
  assert.equal(hDel.calls.conflicts[0].kind, "deleted");

  // Watcher reload (docGen / expectedHash changed before confirm)
  const hReload = makeHarness();
  hReload.state.onModalOpen = (st) => {
    st.docGen += 1;
    st.expectedHash = "hash-reloaded";
  };
  assert.equal(await hReload.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), false);
  assert.equal(hReload.calls.flushes, 0);

  // Note switch while dialog open
  const hSwitch = makeHarness();
  hSwitch.state.onModalOpen = (st) => {
    st.relPath = "other.md";
  };
  assert.equal(await hSwitch.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), false);
  assert.equal(hSwitch.calls.flushes, 0);

  // Pending edit + failed checked flush (e.g. conflict or locked destination)
  const hFlushFail = makeHarness();
  hFlushFail.state.dirty = true;
  hFlushFail.state.flushOk = false;
  assert.equal(await hFlushFail.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), false);
  assert.equal(hFlushFail.calls.flushes, 1);
});

test("OversizedDeleteGuard P1: Save Backup & Delete creates atomic backup and aborts on backup failure", async () => {
  const path = buildBackupRelPath("notes/huge.md", new Date("2026-12-20T06:00:01.023Z"));
  assert.equal(path, "notes/huge-backup-20261220-060001-023.md");

  const hFail = makeHarness();
  hFail.state.modalChoice = "alt";
  hFail.state.backupOk = false;
  assert.equal(await hFail.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), false);
  assert.equal(hFail.calls.backups.length, 1);

  const hOk = makeHarness();
  hOk.state.modalChoice = "alt";
  hOk.state.backupOk = true;
  assert.equal(await hOk.guard({ estimatedBytes: 9 * 1024 * 1024, limitBytes: 8 * 1024 * 1024 }), true);
  assert.equal(hOk.calls.backups.length, 1);
  assert.equal(hOk.calls.backups[0].content, "PRE-DELETE-FULL-TEXT");
  assert.equal(hOk.calls.backups[0].vaultRoot, "C:\\vault");
  assert.equal(hOk.calls.refreshes, 1);
});

test("OversizedDeleteGuard P0: replace_text action displays explicit replacement and backup copy", async () => {
  const h = makeHarness();
  h.state.modalChoice = null;
  assert.equal(
    await h.guard({
      estimatedBytes: 10 * 1024 * 1024,
      limitBytes: 8 * 1024 * 1024,
      blockCount: 1,
      action: "replace_text",
    }),
    false
  );
  assert.equal(h.calls.modalArgs[0].title, "Replace oversized content?");
  assert.equal(h.calls.modalArgs[0].altLabel, "Save Backup & Replace");
  assert.equal(h.calls.modalArgs[0].confirmLabel, "Replace Without Recovery");
  assert.match(h.calls.modalArgs[0].description, /Replacing this selection/i);
  assert.match(h.calls.modalArgs[0].description, /Ctrl\+Z cannot undo this replacement/i);
});

test("OversizedDeleteGuard P2: history-enabled warning reflects exact 4 MiB pack & precheck boundaries", async () => {
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("日"), 3);
  assert.equal(utf8ByteLength("😀"), 4);
  assert.equal(HISTORY_EFFECTIVE_NOTE_CAP_BYTES, 4194232);
  assert.equal(HISTORY_HARD_SKIP_NOTE_BYTES, 4194236);

  const checkCase = async (noteBytes) => {
    const h = makeHarness({ getCurrentNoteBytes: async () => noteBytes });
    h.state.historyEnabled = true;
    h.state.modalChoice = null;
    await h.guard({
      estimatedBytes: 12 * 1024 * 1024,
      limitBytes: 8 * 1024 * 1024,
      blockCount: 1,
      action: "replace_text",
    });
    return h.calls.modalArgs[0];
  };

  // 3 MiB note and Astra's exact 4,194,204-byte edge.md plus exact 4,194,232 single-pack limit
  for (const bytes of [3 * 1024 * 1024 + 1, 4194204, HISTORY_EFFECTIVE_NOTE_CAP_BYTES]) {
    const d = await checkCase(bytes);
    assert.doesNotMatch(d.description, /No Version History recovery snapshot will be created/i);
    assert.match(d.description, /within the 4 MiB per-note cap/i);
    assert.match(d.description, /not guaranteed/i);
    assert.equal(d.confirmLabel, "Replace Without Undo");
  }

  // 4-byte uncertain band (4,194,233..=4,194,236): conditional, never categorically denies snapshot
  for (const bytes of [HISTORY_EFFECTIVE_NOTE_CAP_BYTES + 1, HISTORY_HARD_SKIP_NOTE_BYTES]) {
    const d = await checkCase(bytes);
    assert.doesNotMatch(d.description, /No Version History recovery snapshot will be created/i);
    assert.match(d.description, /right at the 4 MiB per-note cap/i);
    assert.match(d.description, /not guaranteed/i);
    assert.equal(d.confirmLabel, "Replace Without Recovery");
  }

  // Hard skip (> 4,194,236 bytes) and 5 MiB: explicit skip wording
  for (const bytes of [HISTORY_HARD_SKIP_NOTE_BYTES + 1, 5 * 1024 * 1024]) {
    const d = await checkCase(bytes);
    assert.match(d.description, /No Version History recovery snapshot will be created/i);
    assert.match(d.description, /4 MiB per-note cap/i);
    assert.equal(d.confirmLabel, "Replace Without Recovery");
  }

  // Multibyte UTF-8 equivalents
  const multiOk = await checkCase(utf8ByteLength("日".repeat(1398068))); // 4,194,204 UTF-8 bytes
  assert.equal(multiOk.confirmLabel, "Replace Without Undo");
  const multiSkip = await checkCase(utf8ByteLength("日".repeat(1398079))); // 4,194,237 UTF-8 bytes
  assert.match(multiSkip.description, /No Version History recovery snapshot will be created/i);
  assert.equal(multiSkip.confirmLabel, "Replace Without Recovery");
});
