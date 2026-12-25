import assert from "node:assert/strict";
import test from "node:test";
import { createConflictHandlers } from "../../ui/app/conflict.js";

globalThis.document = globalThis.document || { activeElement: null };

function makeHarness({ diskResp, failSnapshot = false } = {}) {
  const calls = [];
  const toasts = [];
  let flushedForce = 0;
  let cleared = 0;
  let openedDiff = 0;
  const state = {
    vault: { root_path: "C:\\Vault" },
    currentFile: "T.md",
    rawMode: true,
    externalConflict: {
      kind: "modified",
      relPath: "T.md",
      diskMd: "EXTERNAL1",
      diskHash: "h1",
    },
  };
  const el = {
    rawTextarea: { value: "MINE TEXT" },
    conflictBanner: { hidden: false },
    conflictBannerText: { textContent: "" },
    btnConflictDiff: { hidden: false },
    btnConflictKeep: { textContent: "", className: "" },
    btnConflictReload: { textContent: "", className: "" },
  };
  const handlers = createConflictHandlers({
    state,
    el,
    rawEditor: { getValue: () => "MINE TEXT", setValue: () => {} },
    isGraphFullscreen: () => false,
    diffModal: { isOpen: () => false, open: () => { openedDiff += 1; }, close: () => {}, update: () => {} },
    setSaveStatus: () => {},
    clearAutoSaveTimer: () => {},
    markDirty: () => {},
    resetDirty: () => {},
    invalidateNav: () => {},
    updateViewVisibility: () => {},
    handleRefreshVault: async () => {},
    showToast: (m, err) => toasts.push({ m, err }),
    flushSave: async (opts) => {
      if (opts?.force) flushedForce += 1;
      return true;
    },
    renderBacklinks: () => {},
    docOutline: { refresh: () => {} },
    foldKey: (k) => k,
    syncFoldButton: () => {},
    updateStatusBarMetrics: () => {},
    editor: { captureViewState: () => null, hotReloadDocument: () => {}, getCollapsedIndices: () => [] },
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "check_note_on_disk") return diskResp;
      if (cmd === "save_recovery_snapshot") {
        if (failSnapshot) throw new Error("disk full");
        return { path: "C:\\rec\\snap.md" };
      }
      if (cmd === "clear_recovery_draft") {
        cleared += 1;
      }
      return null;
    },
  });
  return { handlers, calls, toasts, state, getFlushedForce: () => flushedForce, getCleared: () => cleared, getOpenedDiff: () => openedDiff };
}

test("F6: Keep Mine saves disk version to recovery before overwriting and clears draft", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" } });
  await h.handlers.resolveConflictKeepMine();
  const snapIdx = h.calls.findIndex((c) => c.cmd === "save_recovery_snapshot");
  assert.ok(snapIdx >= 0);
  assert.equal(h.calls[snapIdx].args.content, "EXTERNAL1");
  assert.equal(h.getFlushedForce(), 1);
  assert.equal(h.getCleared(), 1);
});

test("F6: Keep Mine aborts overwrite if recovery snapshot fails", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" }, failSnapshot: true });
  await h.handlers.resolveConflictKeepMine();
  assert.equal(h.getFlushedForce(), 0);
  assert.ok(h.toasts.some((t) => t.err && /cancelled/i.test(t.m)));
});

test("F6: Keep Mine re-checks disk and refuses overwrite if disk changed after banner appeared", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h2", raw_md: "EXTERNAL2" } });
  await h.handlers.resolveConflictKeepMine();
  assert.equal(h.getFlushedForce(), 0);
  assert.equal(h.state.externalConflict.diskHash, "h2");
  assert.equal(h.getOpenedDiff(), 1);
  assert.ok(h.toasts.some((t) => t.err && /changed again/i.test(t.m)));
});

test("F6: Reload saves Mine version to recovery and aborts if recovery fails", async () => {
  const okH = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" } });
  await okH.handlers.resolveConflictReload();
  const snap = okH.calls.find((c) => c.cmd === "save_recovery_snapshot");
  assert.ok(snap);
  assert.equal(snap.args.content, "MINE TEXT");
  assert.equal(okH.getCleared(), 1);

  const failH = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" }, failSnapshot: true });
  await failH.handlers.resolveConflictReload();
  assert.equal(failH.calls.filter((c) => c.cmd === "check_note_on_disk").length, 0);
  assert.ok(failH.toasts.some((t) => t.err && /cancelled/i.test(t.m)));
});
