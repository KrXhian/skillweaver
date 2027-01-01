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
import { createConflictHandlers } from "../../ui/app/conflict.js";
import { createSaveCoordinator } from "../../ui/app/save-queue.js";

function simpleHash(str) {
  let h = 2166136261;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `h${(h >>> 0).toString(16).padStart(8, "0")}-${s.length}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(n = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i += 1) {
    p = p.then(() => {});
  }
  return p;
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeHarness({
  mode = "block",
  vaultRoot = "C:\\Vault",
  relPath = "t.md",
  initialText = "alpha\n",
  manualTimers = false,
} = {}) {
  const prevDoc = globalThis.document;
  if (typeof globalThis.document === "undefined") {
    globalThis.document = { activeElement: null };
  }
  const diskFiles = new Map();
  const key = (v, r) => `${v}\0${r}`;
  diskFiles.set(key(vaultRoot, relPath), initialText);

  let editorText = initialText;
  let caret = Math.max(0, initialText.length - (initialText.endsWith("\n") ? 1 : 0));
  let interacting = false;
  let mtime = 1000;
  const timers = new Map();
  let nextTimerId = 1;

  const heldChecks = [];
  const heldSaves = [];
  const allToasts = [];
  const statusHistory = [];
  let holdChecks = false;
  let holdSaves = false;
  let nextSaveFailErr = null;
  let conflictHookBeforeInvoke = null;
  let hotReloadCount = 0;
  let bannerShownCount = 0;
  let bannerShownKinds = [];

  const el = {
    conflictBanner: { hidden: true },
    conflictBannerText: { textContent: "" },
    conflictBannerNote: { hidden: true, textContent: "" },
    btnConflictDiff: { hidden: false },
    btnConflictKeep: { textContent: "", className: "" },
    btnConflictReload: { textContent: "", className: "" },
    rawTextarea: { value: initialText, selectionStart: caret, selectionEnd: caret, scrollTop: 0 },
  };

  const state = {
    vault: { root_path: vaultRoot },
    currentFile: relPath,
    rawMode: mode === "raw",
    isDirty: false,
    activatingVault: false,
    externalConflict: null,
    lastKnownDiskHash: simpleHash(initialText),
    lastKnownMtimeMs: mtime,
    lastKnownDiskMd: initialText,
    docMetricsDirty: false,
    cachedDocMetrics: null,
    prefs: { collapsed_headings: {} },
    deferredHotReloadTimer: null,
    pendingFsEvent: null,
    fsEventQueueRunning: false,
  };

  const rawEditor = {
    getValue: () => editorText,
    setValue: (v, { keepSelection = false } = {}) => {
      if (state.rawMode && String(v ?? "") !== editorText) {
        hotReloadCount += 1;
      }
      editorText = String(v ?? "");
      el.rawTextarea.value = editorText;
      if (!keepSelection) {
        caret = Math.min(caret, editorText.length);
      }
      el.rawTextarea.selectionStart = caret;
      el.rawTextarea.selectionEnd = caret;
    },
  };

  const editor = {
    getBlocks: () => [{ id: "b1", type: "paragraph", content: editorText }],
    captureViewState: () => ({ caret }),
    hotReloadDocument: (blocks) => {
      hotReloadCount += 1;
      const next = blocks?.[0]?.content ?? "";
      editorText = next;
      caret = Math.min(caret, Math.max(0, editorText.length - (editorText.endsWith("\n") ? 1 : 0)));
    },
    getCollapsedIndices: () => [],
    isInteracting: () => interacting,
  };

  const diskSnapshotFor = (v, r) => {
    const k = key(v, r);
    if (!diskFiles.has(k)) {
      return {
        exists: false,
        rel_path: r,
        raw_md: null,
        blocks: null,
        backlinks: [],
        disk_hash: "",
        mtime_ms: null,
      };
    }
    const text = diskFiles.get(k);
    return {
      exists: true,
      rel_path: r,
      raw_md: text,
      blocks: [{ id: "b1", type: "paragraph", content: text }],
      backlinks: [],
      disk_hash: simpleHash(text),
      mtime_ms: mtime,
    };
  };

  const invoke = async (cmd, args = {}) => {
    if (cmd === "check_note_on_disk") {
      const targetV = state.vault?.root_path || "";
      const targetR = args.relPath;
      if (holdChecks) {
        const d = deferred();
        heldChecks.push({ vaultRoot: targetV, relPath: targetR, deferred: d, snapshotNow: diskSnapshotFor(targetV, targetR) });
        return d.promise;
      }
      return diskSnapshotFor(targetV, targetR);
    }
    if (cmd === "serialize_blocks_to_md") {
      return args.blocks?.[0]?.content ?? editorText;
    }
    if (cmd === "save_recovery_draft" || cmd === "clear_recovery_draft" || cmd === "history_record_external_reload") {
      return { ok: true };
    }
    if (cmd === "history_get_settings") {
      return { enabled: false };
    }
    throw new Error(`Unexpected invoke: ${cmd}`);
  };

  let saveCoordinator;
  const conflict = createConflictHandlers({
    invoke,
    el,
    state,
    rawEditor,
    isGraphOpen: () => false,
    isGraphFullscreen: () => false,
    showToast: (msg, isErr) => allToasts.push({ msg, isErr: Boolean(isErr) }),
    setSaveStatus: (s) => statusHistory.push(s),
    foldKey: (r) => r,
    editor,
    docOutline: { refresh: () => {} },
    aiPanel: { refreshSkills: () => {} },
    graphView: { loadAndRender: () => {} },
    diffModal: { isOpen: () => false, open: () => {}, close: () => {}, update: () => {} },
    flushSave: (...a) => saveCoordinator.flushSave(...a),
    resumePendingSave: () => saveCoordinator.resumePendingSave(),
    markDirty: () => saveCoordinator.markDirty(),
    resetDirty: () => saveCoordinator.resetForNote(state.vault?.root_path || "", state.currentFile),
    clearAutoSaveTimer: () => saveCoordinator.clearAutosaveTimer(),
    hasInFlightSave: () => saveCoordinator.hasInFlight(),
    getSaveEpoch: () => saveCoordinator.getSaveEpoch?.() ?? 0,
    onSaveSettled: (fn) => saveCoordinator.onSaveSettled?.(fn) ?? (() => {}),
    invalidateNav: () => {},
    syncFoldButton: () => {},
    updateStatusBarMetrics: () => {},
    scheduleStatusMetricsUpdate: () => {},
    updateViewVisibility: () => {},
    renderBacklinks: () => {},
    refreshCurrentFolderView: async () => {},
    applyVaultSnapshot: async () => {},
    openNote: async () => {},
    handleRefreshVault: async () => {},
    onHistoryInvalidate: () => {},
    closeImageViewer: () => {},
  });

  const origShowBanner = conflict.showConflictBanner;
  conflict.showConflictBanner = (c) => {
    bannerShownCount += 1;
    bannerShownKinds.push(c.kind);
    return origShowBanner(c);
  };

  saveCoordinator = createSaveCoordinator({
    getActiveTarget: () => ({
      vaultPath: state.vault?.root_path || "",
      relPath: state.currentFile,
      rawMode: state.rawMode,
    }),
    getExpectedHash: () => state.lastKnownDiskHash,
    capturePayload: () =>
      state.rawMode
        ? { mode: "raw", rawMd: editorText }
        : { mode: "blocks", blocks: editor.getBlocks() },
    isBlockedByConflict: () => Boolean(state.externalConflict),
    isLocked: () => state.activatingVault,
    setDirtyFlag: (d) => {
      state.isDirty = d;
    },
    setSaveStatus: (s) => statusHistory.push(s),
    invokeSave: async ({ vaultPath, relPath: rp, mode: m, rawMd, blocks, expectedHash, expectAbsent, force }) => {
      const content = m === "raw" ? rawMd : blocks[0].content;
      const k = key(vaultPath, rp);
      const executeWrite = () => {
        if (nextSaveFailErr !== null) {
          const err = nextSaveFailErr;
          nextSaveFailErr = null;
          throw err;
        }
        const exists = diskFiles.has(k);
        if (expectAbsent && exists) {
          const diskMd = diskFiles.get(k);
          return { conflict: true, disk_deleted: false, disk_md: diskMd, disk_hash: simpleHash(diskMd), mtime_ms: mtime };
        }
        if (!force && !expectAbsent && expectedHash !== null) {
          if (!exists) {
            return { conflict: true, disk_deleted: true, disk_md: null, disk_hash: "", mtime_ms: null };
          }
          const cur = diskFiles.get(k);
          if (simpleHash(cur) !== expectedHash) {
            return { conflict: true, disk_deleted: false, disk_md: cur, disk_hash: simpleHash(cur), mtime_ms: mtime };
          }
        }
        mtime += 10;
        diskFiles.set(k, content);
        return {
          conflict: false,
          disk_deleted: false,
          raw_md: content,
          disk_hash: simpleHash(content),
          mtime_ms: mtime,
          backlinks: [],
        };
      };

      if (holdSaves) {
        const d = deferred();
        const entry = { vaultPath, relPath: rp, content, expectedHash, expectAbsent, force, deferred: d, written: false, reply: null };
        entry.writeToDisk = () => {
          if (entry.written) return entry.reply;
          entry.written = true;
          try {
            entry.reply = { ok: true, res: executeWrite() };
          } catch (err) {
            entry.reply = { ok: false, err };
          }
          return entry.reply;
        };
        entry.deliverReply = () => {
          if (!entry.written) entry.writeToDisk();
          if (entry.reply.ok) entry.deferred.resolve(entry.reply.res);
          else entry.deferred.reject(entry.reply.err);
        };
        heldSaves.push(entry);
        return d.promise;
      }
      return executeWrite();
    },
    onConflict: async ({ vaultPath: vp, relPath: rp, res }) => {
      if (conflictHookBeforeInvoke) await conflictHookBeforeInvoke();
      if (res.disk_deleted) {
        conflict.showConflictBanner({ kind: "deleted", relPath: rp, diskMd: null, diskBlocks: null, diskBacklinks: [], diskHash: "", mtimeMs: null });
      } else {
        let disk = null;
        try {
          disk = await invoke("check_note_on_disk", { relPath: rp });
        } catch {
          // fallback
        }
        if ((state.vault?.root_path || "") !== vp || state.currentFile !== rp) {
          return;
        }
        conflict.showConflictBanner({
          kind: "modified",
          relPath: rp,
          diskMd: disk?.raw_md ?? res.disk_md ?? "",
          diskBlocks: disk?.blocks ?? [],
          diskBacklinks: disk?.backlinks ?? [],
          diskHash: disk?.disk_hash || res.disk_hash || "",
          mtimeMs: disk?.mtime_ms ?? res.mtime_ms ?? null,
        });
      }
    },
    onSaved: ({ res }) => {
      state.lastKnownDiskHash = res.disk_hash || state.lastKnownDiskHash;
      state.lastKnownMtimeMs = res.mtime_ms ?? state.lastKnownMtimeMs;
      state.lastKnownDiskMd = res.raw_md ?? state.lastKnownDiskMd;
    },
    onSaveError: () => {},
    autosaveDelayMs: 50,
    retryDelaysMs: [20],
    scheduleTimer: manualTimers
      ? (fn, ms) => {
          const id = nextTimerId++;
          timers.set(id, { fn, ms });
          return id;
        }
      : (fn, ms) => setTimeout(fn, ms),
    clearTimer: manualTimers
      ? (id) => {
          timers.delete(id);
        }
      : (id) => clearTimeout(id),
  });

  return {
    cleanup: () => {
      globalThis.document = prevDoc;
    },
    state,
    el,
    conflict,
    saveCoordinator,
    diskFiles,
    heldChecks,
    heldSaves,
    allToasts,
    statusHistory,
    setHoldChecks: (v) => {
      holdChecks = v;
    },
    setHoldSaves: (v) => {
      holdSaves = v;
    },
    setNextSaveFail: (err) => {
      nextSaveFailErr = err;
    },
    setInteracting: (v) => {
      interacting = v;
    },
    setConflictHookBeforeInvoke: (fn) => {
      conflictHookBeforeInvoke = fn;
    },
    getEditorText: () => editorText,
    getCaret: () => caret,
    getDiskText: (v = vaultRoot, r = relPath) => diskFiles.get(key(v, r)),
    hasDiskFile: (v = vaultRoot, r = relPath) => diskFiles.has(key(v, r)),
    externalWrite: (text, v = vaultRoot, r = relPath) => {
      mtime += 10;
      diskFiles.set(key(v, r), text);
    },
    externalDelete: (v = vaultRoot, r = relPath) => {
      diskFiles.delete(key(v, r));
    },
    typeText: (insert) => {
      editorText = editorText.slice(0, caret) + insert + editorText.slice(caret);
      caret += insert.length;
      el.rawTextarea.value = editorText;
      el.rawTextarea.selectionStart = caret;
      el.rawTextarea.selectionEnd = caret;
      saveCoordinator.markDirty();
    },
    switchNote: (nextRel, nextVault = state.vault?.root_path || vaultRoot, nextText = null) => {
      state.vault = { root_path: nextVault };
      state.currentFile = nextRel;
      const body = nextText !== null ? nextText : diskFiles.get(key(nextVault, nextRel)) ?? "";
      editorText = body;
      caret = body.length;
      state.lastKnownDiskHash = diskFiles.has(key(nextVault, nextRel)) ? simpleHash(body) : null;
      state.lastKnownDiskMd = body;
      state.externalConflict = null;
      el.conflictBanner.hidden = true;
      saveCoordinator.resetForNote(nextVault, nextRel);
    },
    getHotReloadCount: () => hotReloadCount,
    getBannerShownCount: () => bannerShownCount,
    getBannerShownKinds: () => bannerShownKinds,
    runTimers: () => {
      const due = Array.from(timers.entries());
      timers.clear();
      for (const [, t] of due) t.fn();
    },
    diskSnapshotFor,
  };
}

for (const mode of ["block", "raw"]) {
  test(`[${mode}] (a) stale check arriving after save finishes must not roll back text or caret`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n" });
    h.setHoldChecks(true);

    const checkP = h.conflict.checkActiveNoteExternalChange();
    assert.equal(h.heldChecks.length, 1);
    const staleOld = h.heldChecks.shift();

    // User types X and saves to completion before stale check returns.
    h.typeText("X");
    assert.equal(h.getEditorText(), "alphaX\n");
    assert.equal(h.getCaret(), 6);
    const ok = await h.saveCoordinator.flushSave();
    assert.equal(ok, true);
    assert.equal(h.getDiskText(), "alphaX\n");

    // Release the old answer now; then allow the follow-up check to return real disk.
    h.setHoldChecks(false);
    staleOld.deferred.resolve(staleOld.snapshotNow);
    await checkP;
    await flushMicrotasks();

    assert.equal(h.getEditorText(), "alphaX\n");
    assert.equal(h.getCaret(), 6);
    assert.equal(h.state.externalConflict, null);
    assert.equal(h.el.conflictBanner.hidden, true);
    assert.equal(h.getHotReloadCount(), 0);
  });

  test(`[${mode}] (b) check returning our own in-flight save text must not raise false conflict`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n" });
    h.setHoldSaves(true);
    h.setHoldChecks(true);

    // Check starts before save; later resolves with our own in-flight saved bytes.
    const checkBeforeP = h.conflict.checkActiveNoteExternalChange();
    const heldCheck = h.heldChecks.shift();

    h.typeText("X");
    const saveP = h.saveCoordinator.flushSave({ drainNewer: false });
    const saveReq = h.heldSaves.shift();
    // Save has written to disk, reply has not returned yet.
    saveReq.writeToDisk();
    assert.equal(h.getDiskText(), "alphaX\n");

    // Disk check started earlier now arrives with our own new text while save is still in flight.
    heldCheck.deferred.resolve(h.diskSnapshotFor("C:\\Vault", "t.md"));
    // Another check requested while save is running must wait until save settles.
    const checkDuringP = h.conflict.checkActiveNoteExternalChange();
    assert.equal(h.heldChecks.length, 0, "check must wait until in-flight save finishes");

    // User keeps typing Y before save reply arrives.
    h.typeText("Y");
    h.setHoldChecks(false);
    h.setHoldSaves(false);
    saveReq.deliverReply();
    await saveP;
    await checkBeforeP;
    await checkDuringP;
    await flushMicrotasks();

    assert.equal(h.state.externalConflict, null);
    assert.equal(h.el.conflictBanner.hidden, true);
    assert.equal(h.getEditorText(), "alphaXY\n");
    assert.equal(h.saveCoordinator.isDirty(), true);
  });

  test(`[${mode}] (c) after stale check race (a), typing Z and saving succeeds with X and Z`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n" });
    h.setHoldChecks(true);

    const checkP = h.conflict.checkActiveNoteExternalChange();
    const staleOld = h.heldChecks.shift();
    h.typeText("X");
    assert.equal(await h.saveCoordinator.flushSave(), true);

    h.setHoldChecks(false);
    staleOld.deferred.resolve(staleOld.snapshotNow);
    await checkP;
    await flushMicrotasks();

    h.typeText("Z");
    assert.equal(await h.saveCoordinator.flushSave(), true);
    assert.equal(h.state.externalConflict, null);
    assert.equal(h.getDiskText(), "alphaXZ\n");
  });

  test(`[${mode}] (d) real outside changes before, during, and after save are detected and never overwritten`, async () => {
    // Before save, clean -> hot reload
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.externalWrite("EXTERNAL1\n");
      await h.conflict.checkActiveNoteExternalChange();
      assert.equal(h.getEditorText(), "EXTERNAL1\n");
      assert.equal(h.state.externalConflict, null);
    }
    // Before save, dirty -> conflict banner, disk preserved
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.typeText("X");
      h.externalWrite("EXTERNAL2\n");
      const saved = await h.saveCoordinator.flushSave();
      assert.equal(saved, false);
      assert.equal(h.state.externalConflict?.kind, "modified");
      assert.equal(h.getDiskText(), "EXTERNAL2\n");
    }
    // During save (written externally after save started and before check), clean after save -> follow-up catches external change
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.setHoldSaves(true);
      h.typeText("X");
      const saveP = h.saveCoordinator.flushSave();
      const saveReq = h.heldSaves.shift();
      saveReq.writeToDisk();
      h.externalWrite("EXTERNAL3\n");
      const checkP = h.conflict.checkActiveNoteExternalChange();
      saveReq.deliverReply();
      await saveP;
      await checkP;
      await flushMicrotasks();
      assert.equal(h.getEditorText(), "EXTERNAL3\n");
      assert.equal(h.getDiskText(), "EXTERNAL3\n");
    }
    // After save, with unsaved typing -> conflict banner, disk preserved
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.typeText("X");
      assert.equal(await h.saveCoordinator.flushSave(), true);
      h.typeText("Y");
      h.externalWrite("EXTERNAL4\n");
      await h.conflict.checkActiveNoteExternalChange();
      assert.equal(h.state.externalConflict?.kind, "modified");
      assert.equal(h.getDiskText(), "EXTERNAL4\n");
      assert.equal(h.getEditorText(), "alphaXY\n");
    }
  });

  test(`[${mode}] (e) external delete before, during, and after save is handled properly`, async () => {
    // Deleted while clean before check -> closed note
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.externalDelete();
      await h.conflict.checkActiveNoteExternalChange();
      assert.equal(h.state.currentFile, null);
    }
    // Deleted while dirty before save -> deleted conflict banner
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.typeText("X");
      h.externalDelete();
      assert.equal(await h.saveCoordinator.flushSave(), false);
      assert.equal(h.state.externalConflict?.kind, "deleted");
      assert.equal(h.hasDiskFile(), false);
    }
    // Deleted during save (after our write) -> follow-up catches deletion
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.setHoldSaves(true);
      h.typeText("X");
      const saveP = h.saveCoordinator.flushSave();
      const saveReq = h.heldSaves.shift();
      saveReq.writeToDisk();
      h.externalDelete();
      const checkP = h.conflict.checkActiveNoteExternalChange();
      saveReq.deliverReply();
      await saveP;
      await checkP;
      await flushMicrotasks();
      assert.equal(h.state.currentFile, null);
      assert.equal(h.hasDiskFile(), false);
    }
    // Deleted after save while dirty -> deleted banner
    {
      const h = makeHarness({ mode, initialText: "alpha\n" });
      h.typeText("X");
      assert.equal(await h.saveCoordinator.flushSave(), true);
      h.typeText("Y");
      h.externalDelete();
      await h.conflict.checkActiveNoteExternalChange();
      assert.equal(h.state.externalConflict?.kind, "deleted");
    }
  });

  test(`[${mode}] (f) switching note or folder while a check is open ignores stale response`, async () => {
    const h = makeHarness({ mode, initialText: "note1\n" });
    h.diskFiles.set("C:\\Vault\0note2.md", "note2\n");
    h.diskFiles.set("C:\\OtherVault\0other.md", "other\n");
    h.setHoldChecks(true);

    const p1 = h.conflict.checkActiveNoteExternalChange();
    const q1 = h.heldChecks.shift();
    h.switchNote("note2.md", "C:\\Vault", "note2\n");
    q1.deferred.resolve({ ...q1.snapshotNow, raw_md: "STALE\n", blocks: [{ id: "b1", type: "paragraph", content: "STALE\n" }], disk_hash: simpleHash("STALE\n") });
    await p1;
    assert.equal(h.getEditorText(), "note2\n");
    assert.equal(h.state.externalConflict, null);

    // Switch folder while check is open
    const p2 = h.conflict.checkActiveNoteExternalChange();
    const q2 = h.heldChecks.shift();
    h.switchNote("other.md", "C:\\OtherVault", "other\n");
    q2.deferred.resolve({ exists: false, rel_path: "note2.md", disk_hash: "" });
    await p2;
    assert.equal(h.state.currentFile, "other.md");
    assert.equal(h.getEditorText(), "other\n");
  });

  test(`[${mode}] (g) save failure and retry while checks happen never falsely flags conflict`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n", manualTimers: true });
    h.setHoldChecks(true);
    const checkP = h.conflict.checkActiveNoteExternalChange();
    const stale = h.heldChecks.shift();

    h.typeText("X");
    h.setNextSaveFail(new Error("disk busy"));
    const ok1 = await h.saveCoordinator.flushSave();
    assert.equal(ok1, false);
    assert.equal(h.saveCoordinator.hasPendingRetry(), true);

    h.setHoldChecks(false);
    stale.deferred.resolve(stale.snapshotNow);
    await checkP;
    await flushMicrotasks();
    assert.equal(h.state.externalConflict, null);
    assert.equal(h.getEditorText(), "alphaX\n");

    const ok2 = await h.saveCoordinator.retryNow();
    assert.equal(ok2, true);
    assert.equal(h.getDiskText(), "alphaX\n");
    assert.equal(h.state.externalConflict, null);
  });

  test(`[${mode}] single-flight coalesces concurrent checks to at most 1 running and 1 waiting`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n" });
    h.setHoldChecks(true);

    const p1 = h.conflict.checkActiveNoteExternalChange();
    const p2 = h.conflict.checkActiveNoteExternalChange();
    const p3 = h.conflict.checkActiveNoteExternalChange();
    const p4 = h.conflict.checkActiveNoteExternalChange();
    assert.equal(h.heldChecks.length, 1, "only one check_note_on_disk may run at a time");

    const q1 = h.heldChecks.shift();
    q1.deferred.resolve(q1.snapshotNow);
    await flushMicrotasks();
    assert.equal(h.heldChecks.length, 1, "at most one follow-up check should run");

    const q2 = h.heldChecks.shift();
    q2.deferred.resolve(q2.snapshotNow);
    await Promise.all([p1, p2, p3, p4]);
    assert.equal(h.heldChecks.length, 0);
  });

  test(`[${mode}] same-hash check clears banner only when no save raced`, async () => {
    const h = makeHarness({ mode, initialText: "alpha\n" });
    h.externalWrite("EXT\n");
    h.typeText("X");
    await h.conflict.checkActiveNoteExternalChange();
    assert.equal(h.state.externalConflict?.kind, "modified");

    // Start a check that will return old matching hash, then save changes hash before reply.
    h.setHoldChecks(true);
    const p = h.conflict.checkActiveNoteExternalChange();
    const stale = h.heldChecks.shift();
    h.setHoldChecks(false);
    stale.deferred.resolve(h.diskSnapshotFor("C:\\Vault", "t.md"));
    await p;
    assert.equal(h.state.externalConflict?.kind, "modified");
    assert.equal(h.el.conflictBanner.hidden, false);

    // If external reverts back to our lastKnownDiskHash with no racing save, banner clears.
    h.externalWrite("alpha\n");
    await h.conflict.checkActiveNoteExternalChange();
    assert.equal(h.state.externalConflict, null);
    assert.equal(h.el.conflictBanner.hidden, true);
  });

  test(`[${mode}] (h) 2,000 seeded random interleavings preserve typed text and avoid false banners`, async () => {
    const rng = makeRng(mode === "block" ? 0x1a2b3c4d : 0x5e6f7a8b);
    for (let trial = 0; trial < 2000; trial += 1) {
      const h = makeHarness({ mode, initialText: "a\n", manualTimers: true });
      h.setHoldChecks(true);
      h.setHoldSaves(true);

      let extTouched = false;
      const typedChars = [];
      const openCheckPs = [];
      const openSavePs = [];

      const steps = 10 + Math.floor(rng() * 12);
      for (let s = 0; s < steps; s += 1) {
        const r = rng();
        if (r < 0.24) {
          const ch = String.fromCharCode(65 + Math.floor(rng() * 26));
          typedChars.push(ch);
          h.typeText(ch);
        } else if (r < 0.44) {
          if (!h.state.externalConflict && h.saveCoordinator.isDirty()) {
            openSavePs.push(h.saveCoordinator.flushSave());
          }
        } else if (r < 0.62) {
          openCheckPs.push(h.conflict.checkActiveNoteExternalChange());
        } else if (r < 0.74 && h.heldSaves.length > 0) {
          const entry = h.heldSaves[0];
          if (!entry.written) entry.writeToDisk();
          else {
            h.heldSaves.shift();
            entry.deliverReply();
          }
        } else if (r < 0.86 && h.heldChecks.length > 0) {
          const c = h.heldChecks.shift();
          c.deferred.resolve(c.snapshotNow);
        } else if (r < 0.94 && rng() < 0.35) {
          extTouched = true;
          h.externalWrite(`EXT-${trial}-${s}\n`);
        } else if (rng() < 0.15) {
          extTouched = true;
          h.externalDelete();
        }
        await flushMicrotasks(2);
      }

      // Drain remaining held operations.
      h.setHoldChecks(false);
      h.setHoldSaves(false);
      while (h.heldSaves.length > 0) {
        const entry = h.heldSaves.shift();
        entry.deliverReply();
        await flushMicrotasks(3);
      }
      while (h.heldChecks.length > 0) {
        const c = h.heldChecks.shift();
        c.deferred.resolve(c.snapshotNow);
        await flushMicrotasks(3);
      }
      await Promise.allSettled([...openSavePs, ...openCheckPs]);
      await flushMicrotasks(5);

      if (!extTouched) {
        assert.equal(
          h.getBannerShownCount(),
          0,
          `trial ${trial}: false conflict banner appeared without any external write/delete`
        );
        const expected = `a${typedChars.join("")}\n`;
        assert.equal(h.getEditorText(), expected, `trial ${trial}: editor text lost typed chars`);
        if (!h.saveCoordinator.isDirty()) {
          assert.equal(h.getDiskText(), expected, `trial ${trial}: disk text lost typed chars`);
        }
      } else if (!h.state.externalConflict && h.getHotReloadCount() === 0 && h.state.currentFile !== null) {
        // No reload and no deletion closed the note, so every typed char is still in editor.
        const ed = h.getEditorText();
        for (const ch of typedChars) {
          assert.ok(ed.includes(ch), `trial ${trial}: lost typed char ${ch} in ${ed}`);
        }
      }
    }
  });
}

test("onConflict check_note_on_disk ignores stale result after switching note", async () => {
  const h = makeHarness({ mode: "block", initialText: "one\n" });
  h.diskFiles.set("C:\\Vault\0two.md", "two\n");
  h.setHoldChecks(true);

  h.typeText("X");
  h.externalWrite("EXT\n");
  const saveP = h.saveCoordinator.flushSave();
  await flushMicrotasks();
  assert.equal(h.heldChecks.length, 1);
  const q = h.heldChecks.shift();

  h.switchNote("two.md", "C:\\Vault", "two\n");
  q.deferred.resolve(q.snapshotNow);
  await saveP;

  assert.equal(h.state.currentFile, "two.md");
  assert.equal(h.state.externalConflict, null);
  assert.equal(h.el.conflictBanner.hidden, true);
});

test("[block] 250ms interacting retry discards stale result when a save starts/ends", async () => {
  const h = makeHarness({ mode: "block", initialText: "alpha\n" });
  h.setInteracting(true);
  h.externalWrite("EXT\n");
  await h.conflict.checkActiveNoteExternalChange();
  assert.ok(h.state.deferredHotReloadTimer !== null, "should schedule 250ms retry while interacting");
  assert.equal(h.getHotReloadCount(), 0);

  // Stop interacting, hold check, let 250ms timer fire, then save while check is open.
  h.setInteracting(false);
  h.setHoldChecks(true);
  await new Promise((r) => setTimeout(r, 280));
  assert.equal(h.heldChecks.length, 1);
  const stale = h.heldChecks.shift();

  // Revert external to alpha so save proceeds, type X, save finishes.
  h.externalWrite("alpha\n");
  h.typeText("X");
  assert.equal(await h.saveCoordinator.flushSave(), true);

  h.setHoldChecks(false);
  stale.deferred.resolve(stale.snapshotNow);
  await flushMicrotasks();
  assert.equal(h.getEditorText(), "alphaX\n");
  assert.equal(h.state.externalConflict, null);
});
