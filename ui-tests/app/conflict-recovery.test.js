import assert from "node:assert/strict";
import test from "node:test";
import { createConflictHandlers } from "../../ui/app/conflict.js";
import { offerRecoveryDraftsWith } from "../../ui/app/recovery-prompt.js";
import { createSaveCoordinator } from "../../ui/app/save-queue.js";

globalThis.document = globalThis.document || { activeElement: null };

function makeHarness({ diskResp, failSnapshot = false, flushResult = true, failDraft = false } = {}) {
  const calls = [];
  const toasts = [];
  const flushCalls = [];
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
    rawEditor: { getValue: () => el.rawTextarea.value, setValue: (v) => { el.rawTextarea.value = v; } },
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
      flushCalls.push(opts || {});
      return typeof flushResult === "function" ? flushResult(opts) : flushResult;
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
      if (cmd === "save_recovery_draft") {
        if (failDraft) throw new Error("recovery dir unavailable");
        return null;
      }
      if (cmd === "clear_recovery_draft") {
        cleared += 1;
      }
      return null;
    },
  });
  return {
    handlers,
    calls,
    toasts,
    state,
    el,
    flushCalls,
    getCleared: () => cleared,
    getOpenedDiff: () => openedDiff,
  };
}

test("F6: Keep Mine saves disk version to recovery, binds expectedHashOverride, and clears draft", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" } });
  h.handlers.showConflictBanner({ kind: "modified", relPath: "T.md", diskMd: "EXTERNAL1", diskHash: "h1" });
  await h.handlers.flushConflictDraftSave();
  await h.handlers.resolveConflictKeepMine();
  const snapIdx = h.calls.findIndex((c) => c.cmd === "save_recovery_snapshot");
  assert.ok(snapIdx >= 0);
  assert.equal(h.calls[snapIdx].args.content, "EXTERNAL1");
  assert.equal(h.flushCalls.length, 1);
  assert.equal(h.flushCalls[0].expectedHashOverride, "h1");
  assert.equal(Boolean(h.flushCalls[0].force), false);
  assert.equal(h.getCleared(), 1);
  const saveDraftCall = h.calls.find((c) => c.cmd === "save_recovery_draft");
  const clearDraftCall = h.calls.find((c) => c.cmd === "clear_recovery_draft");
  assert.ok(saveDraftCall.args.draftId);
  assert.equal(clearDraftCall.args.draftId, saveDraftCall.args.draftId);
});

test("F6: Keep Mine aborts overwrite if recovery snapshot fails", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" }, failSnapshot: true });
  await h.handlers.resolveConflictKeepMine();
  assert.equal(h.flushCalls.length, 0);
  assert.ok(h.toasts.some((t) => t.err && /cancelled/i.test(t.m)));
});

test("F6: Keep Mine re-checks disk and refuses overwrite if disk changed after banner appeared", async () => {
  const h = makeHarness({ diskResp: { exists: true, disk_hash: "h2", raw_md: "EXTERNAL2" } });
  await h.handlers.resolveConflictKeepMine();
  assert.equal(h.flushCalls.length, 0);
  assert.equal(h.state.externalConflict.diskHash, "h2");
  assert.equal(h.getOpenedDiff(), 1);
  assert.ok(h.toasts.some((t) => t.err && /changed again/i.test(t.m)));
});

test("P0: Keep Mine keeps banner and draft when intervening write fails expectedHashOverride save", async () => {
  const h = makeHarness({
    diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" },
    flushResult: false,
  });
  await h.handlers.resolveConflictKeepMine();
  assert.equal(h.flushCalls.length, 1);
  assert.equal(h.flushCalls[0].expectedHashOverride, "h1");
  assert.equal(h.getCleared(), 0);
  assert.equal(h.el.conflictBanner.hidden, false);
  assert.ok(h.toasts.some((t) => t.err && /changed again/i.test(t.m)));
});

test("P0: Recreate & Save uses expectAbsent=true and keeps banner/draft when file reappears", async () => {
  const hFail = makeHarness({ flushResult: false });
  hFail.state.externalConflict = { kind: "deleted", relPath: "T.md", diskMd: null, diskHash: "" };
  await hFail.handlers.resolveConflictKeepMine();
  assert.equal(hFail.flushCalls.length, 1);
  assert.equal(hFail.flushCalls[0].expectAbsent, true);
  assert.equal(Boolean(hFail.flushCalls[0].force), false);
  assert.equal(hFail.getCleared(), 0);
  assert.equal(hFail.el.conflictBanner.hidden, false);
  assert.ok(hFail.toasts.some((t) => t.err && /reappeared/i.test(t.m)));

  const hOk = makeHarness({ flushResult: true });
  hOk.handlers.showConflictBanner({ kind: "deleted", relPath: "T.md", diskMd: null, diskHash: "" });
  await hOk.handlers.flushConflictDraftSave();
  await hOk.handlers.resolveConflictKeepMine();
  assert.equal(hOk.flushCalls[0].expectAbsent, true);
  assert.equal(hOk.getCleared(), 1);
  assert.equal(hOk.el.conflictBanner.hidden, true);
});

test("P0: Continued edits during conflict continuously update recovery draft and surface errors", async () => {
  const h = makeHarness();
  let coord;
  coord = createSaveCoordinator({
    getActiveTarget: () => ({ vaultPath: h.state.vault.root_path, relPath: h.state.currentFile }),
    getExpectedHash: () => "h0",
    capturePayload: () => ({ mode: "raw", rawMd: h.el.rawTextarea.value }),
    isBlockedByConflict: () => Boolean(h.state.externalConflict),
    isLocked: () => false,
    setDirtyFlag: () => {},
    setSaveStatus: () => {},
    invokeSave: async () => {
      throw new Error("must not write main file during conflict");
    },
    onConflict: () => {},
    onConflictEdit: () => h.handlers.scheduleConflictDraftSave({ reason: "conflict" }),
    onSaved: () => {},
    onSaveError: () => {},
  });

  h.el.rawTextarea.value = "FIRST";
  h.handlers.showConflictBanner({ kind: "modified", relPath: "T.md", diskMd: "EXT", diskHash: "h1" });
  await h.handlers.flushConflictDraftSave();

  h.el.rawTextarea.value = "FIRST SECOND";
  coord.scheduleAutoSave();
  await h.handlers.flushConflictDraftSave();

  const drafts = h.calls.filter((c) => c.cmd === "save_recovery_draft").map((c) => c.args.content);
  assert.equal(drafts[0], "FIRST");
  assert.equal(drafts[drafts.length - 1], "FIRST SECOND");

  // Error surfacing when recovery directory is unavailable (deduped)
  const hErr = makeHarness({ failDraft: true });
  hErr.handlers.showConflictBanner({ kind: "modified", relPath: "T.md", diskMd: "EXT", diskHash: "h1" });
  await hErr.handlers.flushConflictDraftSave();
  await hErr.handlers.flushConflictDraftSave();
  const errToasts = hErr.toasts.filter((t) => t.err && /crash-recovery draft/i.test(t.m));
  assert.equal(errToasts.length, 1);
});

test("P0: Recovery dialog keeps draft on Later/Escape/backdrop and clears only on verified recover or confirmed discard", async () => {
  const sampleDraft = [{ rel_path: "T.md", reason: "conflict", content: "UNSAVED77", saved_at_ms: 1700000000000 }];

  // Later / Escape / backdrop click (confirm returns null)
  let cleared = 0;
  let created = 0;
  const deferRes = await offerRecoveryDraftsWith({
    drafts: sampleDraft,
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => null },
    createNote: async () => { created += 1; return { rel_path: "T (recovered).md", vault: {} }; },
    clearDraft: async () => { cleared += 1; },
  });
  assert.equal(deferRes.deferred, 1);
  assert.equal(created, 0);
  assert.equal(cleared, 0);

  // Discard -> Cancel (Keep Draft)
  let calls = 0;
  cleared = 0;
  const keepRes = await offerRecoveryDraftsWith({
    drafts: sampleDraft,
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => (calls++ === 0 ? "alt" : null) },
    createNote: async () => ({}),
    clearDraft: async () => { cleared += 1; },
  });
  assert.equal(keepRes.deferred, 1);
  assert.equal(cleared, 0);

  // Discard -> Confirm
  calls = 0;
  cleared = 0;
  const discRes = await offerRecoveryDraftsWith({
    drafts: sampleDraft,
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => (calls++ === 0 ? "alt" : true) },
    createNote: async () => ({}),
    clearDraft: async () => { cleared += 1; },
  });
  assert.equal(discRes.discarded, 1);
  assert.equal(cleared, 1);

  // Recover failure must keep draft
  cleared = 0;
  const failRec = await offerRecoveryDraftsWith({
    drafts: sampleDraft,
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => true },
    createNote: async () => { throw new Error("disk full"); },
    clearDraft: async () => { cleared += 1; },
  });
  assert.equal(failRec.deferred, 1);
  assert.equal(cleared, 0);

  // Recover success clears draft after verified creation
  cleared = 0;
  const order = [];
  const okRec = await offerRecoveryDraftsWith({
    drafts: sampleDraft,
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => true },
    createNote: async () => { order.push("create"); return { rel_path: "T (recovered).md", vault: {} }; },
    applyVaultSnapshot: async () => { order.push("snapshot"); },
    openNote: async () => { order.push("open"); },
    clearDraft: async () => { order.push("clear"); cleared += 1; },
  });
  assert.equal(okRec.recovered, 1);
  assert.equal(cleared, 1);
  assert.deepEqual(order, ["create", "snapshot", "open", "clear"]);
});

test("F6: Reload saves Mine version to recovery and aborts if recovery fails", async () => {
  const okH = makeHarness({ diskResp: { exists: true, disk_hash: "h1", raw_md: "EXTERNAL1" } });
  okH.handlers.showConflictBanner({ kind: "modified", relPath: "T.md", diskMd: "EXTERNAL1", diskHash: "h1" });
  await okH.handlers.flushConflictDraftSave();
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

test("P0: Later keeps earlier draft across normal saves and second conflicts", async () => {
  // Simulate disk draft store keyed by (rel_path, draft_id)
  const store = [];
  const upsert = (d) => {
    const idx = store.findIndex((x) => x.rel_path === d.relPath && x.draft_id === (d.draftId || ""));
    const rec = { draft_id: d.draftId || "", rel_path: d.relPath, reason: d.reason, content: d.content, saved_at_ms: Date.now() };
    if (idx >= 0) store[idx] = rec;
    else store.push(rec);
  };
  const remove = (d) => {
    for (let i = store.length - 1; i >= 0; i--) {
      if (store[i].rel_path === d.relPath && (!d.draftId || store[i].draft_id === d.draftId)) {
        store.splice(i, 1);
      }
    }
  };

  // Pre-existing draft from earlier session
  upsert({ relPath: "T.md", reason: "conflict", content: "EARLIER SESSION DRAFT", draftId: "old-s1" });

  // Session 2: user picks Later
  const deferRes = await offerRecoveryDraftsWith({
    drafts: store.slice(),
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => null },
    createNote: async () => ({}),
    clearDraft: async (args) => remove(args),
  });
  assert.equal(deferRes.deferred, 1);
  assert.equal(store.length, 1);

  // Session 2 normal save must NOT clear earlier draft
  const sessionIds = new Map();
  let seq = 0;
  const getOrCreateSessionDraftId = (vr, rp) => {
    const k = `${vr}\0${rp}`;
    if (!sessionIds.has(k)) sessionIds.set(k, `s2-${++seq}`);
    return sessionIds.get(k);
  };
  const clearSessionRecoveryDraft = (vr, rp) => {
    const k = `${vr}\0${rp}`;
    const id = sessionIds.get(k);
    if (!id) return null;
    sessionIds.delete(k);
    remove({ relPath: rp, draftId: id });
    return id;
  };
  // Simulate onSaved on normal edit -> no session draft exists, so old-s1 survives
  clearSessionRecoveryDraft("C:\\Vault", "T.md");
  assert.equal(store.length, 1);
  assert.equal(store[0].content, "EARLIER SESSION DRAFT");

  // Session 2 hits a second conflict -> distinct draftId, both preserved on disk
  const state = {
    vault: { root_path: "C:\\Vault" },
    currentFile: "T.md",
    rawMode: true,
    externalConflict: null,
  };
  const el = {
    rawTextarea: { value: "SECOND CONFLICT DRAFT" },
    conflictBanner: { hidden: true },
    conflictBannerText: { textContent: "" },
    btnConflictDiff: { hidden: false },
    btnConflictKeep: { textContent: "", className: "" },
    btnConflictReload: { textContent: "", className: "" },
  };
  const conflict = createConflictHandlers({
    state,
    el,
    rawEditor: { getValue: () => el.rawTextarea.value, setValue: (v) => { el.rawTextarea.value = v; } },
    isGraphFullscreen: () => false,
    diffModal: { isOpen: () => false, open: () => {}, close: () => {}, update: () => {} },
    setSaveStatus: () => {},
    clearAutoSaveTimer: () => {},
    getOrCreateSessionDraftId,
    clearSessionRecoveryDraft,
    invoke: async (cmd, args) => {
      if (cmd === "save_recovery_draft") upsert(args);
      if (cmd === "clear_recovery_draft") remove(args);
      return null;
    },
  });
  conflict.showConflictBanner({ kind: "modified", relPath: "T.md", diskMd: "EXT2", diskHash: "h2" });
  await conflict.flushConflictDraftSave();
  assert.equal(store.length, 2);
  assert.ok(store.some((d) => d.content === "EARLIER SESSION DRAFT" && d.draft_id === "old-s1"));
  assert.ok(store.some((d) => d.content === "SECOND CONFLICT DRAFT" && d.draft_id === "s2-1"));

  // Recovering both drafts in next session creates distinct filenames and clears both
  const createdNames = [];
  const recRes = await offerRecoveryDraftsWith({
    drafts: store.slice(),
    vaultRoot: "C:\\Vault",
    modal: { confirm: async () => true },
    createNote: async ({ relPath }) => {
      createdNames.push(relPath);
      return { rel_path: relPath, vault: {} };
    },
    clearDraft: async (args) => remove(args),
  });
  assert.equal(recRes.recovered, 2);
  assert.equal(new Set(createdNames).size, 2);
  assert.equal(store.length, 0);
});

test("P0: Keep Mine and Recreate while typing return success, clear banner, and autosave newer text", async () => {
  for (const mode of ["modified", "deleted"]) {
    let diskHash = mode === "modified" ? "h1" : "";
    let savedContents = [];
    let timers = [];
    let saveStatus = "";
    const toasts = [];
    const state = {
      vault: { root_path: "C:\\Vault" },
      currentFile: "T.md",
      rawMode: true,
      externalConflict: null,
    };
    const el = {
      rawTextarea: { value: "VERSION 1" },
      conflictBanner: { hidden: true },
      conflictBannerText: { textContent: "" },
      btnConflictDiff: { hidden: false },
      btnConflictKeep: { textContent: "", className: "" },
      btnConflictReload: { textContent: "", className: "" },
    };
    let coord;
    let firstSaveHook = null;
    coord = createSaveCoordinator({
      getActiveTarget: () => ({ vaultPath: state.vault.root_path, relPath: state.currentFile }),
      getExpectedHash: () => diskHash,
      capturePayload: () => ({ mode: "raw", rawMd: el.rawTextarea.value }),
      isBlockedByConflict: () => Boolean(state.externalConflict),
      isLocked: () => false,
      setDirtyFlag: () => {},
      setSaveStatus: (s) => { saveStatus = s; },
      scheduleTimer: (fn) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimer: () => {},
      invokeSave: async (req) => {
        if (firstSaveHook) {
          const hook = firstSaveHook;
          firstSaveHook = null;
          hook();
        }
        if (req.expectAbsent || req.expectedHash === "h1" || req.expectedHash === "h2") {
          savedContents.push(req.rawMd);
          diskHash = savedContents.length === 1 ? "h2" : "h3";
          return { conflict: false, disk_hash: diskHash };
        }
        return { conflict: true, disk_hash: diskHash };
      },
      onConflict: () => {},
      onSaved: () => {},
      onSaveError: () => {},
    });

    const conflict = createConflictHandlers({
      state,
      el,
      rawEditor: { getValue: () => el.rawTextarea.value, setValue: (v) => { el.rawTextarea.value = v; } },
      isGraphFullscreen: () => false,
      diffModal: { isOpen: () => false, open: () => {}, close: () => {}, update: () => {} },
      setSaveStatus: (s) => { saveStatus = s; },
      clearAutoSaveTimer: () => coord.clearAutosaveTimer(),
      markDirty: () => coord.markDirty(),
      resetDirty: () => coord.resetForNote("C:\\Vault", "T.md"),
      flushSave: (opts) => coord.flushSave(opts),
      resumePendingSave: () => coord.resumePendingSave(),
      handleRefreshVault: async () => {},
      showToast: (m, err) => toasts.push({ m, err }),
      invoke: async (cmd) => {
        if (cmd === "check_note_on_disk") {
          return mode === "modified"
            ? { exists: true, disk_hash: "h1", raw_md: "EXT" }
            : { exists: false };
        }
        if (cmd === "save_recovery_snapshot") return { path: "C:\\rec\\snap.md" };
        return null;
      },
    });

    conflict.showConflictBanner({
      kind: mode,
      relPath: "T.md",
      diskMd: mode === "modified" ? "EXT" : null,
      diskHash: mode === "modified" ? "h1" : "",
    });
    await conflict.flushConflictDraftSave();

    // User types while Keep Mine / Recreate save is in flight
    firstSaveHook = () => {
      el.rawTextarea.value = "VERSION 1 + TYPED";
      coord.scheduleAutoSave();
    };
    await conflict.resolveConflictKeepMine();
    assert.equal(el.conflictBanner.hidden, true, `${mode}: banner must close`);
    assert.equal(toasts.some((t) => t.err), false, `${mode}: must not show false error toast`);
    assert.equal(saveStatus, "unsaved", `${mode}: newer edit should stay unsaved until autosave`);
    assert.equal(savedContents[0], "VERSION 1");
    assert.ok(timers.length > 0, `${mode}: autosave timer should be scheduled for newer text`);

    // Firing the scheduled autosave saves the newer text cleanly against h2
    const nextTimer = timers.pop();
    nextTimer();
    await new Promise((r) => setImmediate(r));
    assert.equal(savedContents[1], "VERSION 1 + TYPED");
    assert.equal(saveStatus, "saved");
  }
});
