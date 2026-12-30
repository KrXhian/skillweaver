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


/**
 * External disk conflict detection, hot-reload, and filesystem event queue handlers.
 */
export function createConflictHandlers(ctx) {
  async function getCurrentMineMarkdown() {
    if (ctx.state.rawMode) {
      return ctx.rawEditor ? ctx.rawEditor.getValue() : ctx.el.rawTextarea.value;
    }
    return ctx.invoke("serialize_blocks_to_md", {
      blocks: ctx.editor.getBlocks(),
      relPath: ctx.state.currentFile || null,
      baseMd: typeof ctx.state.lastKnownDiskMd === "string" ? ctx.state.lastKnownDiskMd : null,
    });
  }

  const localSessionPrefix = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let localSessionSeq = 0;
  const localSessionDraftIds = new Map();

  function getOrCreateDraftId(vaultRoot, relPath) {
    if (typeof ctx.getOrCreateSessionDraftId === "function") {
      return ctx.getOrCreateSessionDraftId(vaultRoot, relPath);
    }
    const key = `${vaultRoot}\0${relPath}`;
    let id = localSessionDraftIds.get(key);
    if (!id) {
      localSessionSeq += 1;
      id = `${localSessionPrefix}-${localSessionSeq}`;
      localSessionDraftIds.set(key, id);
    }
    return id;
  }

  function clearSessionDraft(vaultRoot, relPath) {
    if (typeof ctx.clearSessionRecoveryDraft === "function") {
      return ctx.clearSessionRecoveryDraft(vaultRoot, relPath);
    }
    const key = `${vaultRoot}\0${relPath}`;
    const id = localSessionDraftIds.get(key);
    if (!id) return null;
    localSessionDraftIds.delete(key);
    return ctx
      .invoke("clear_recovery_draft", { vaultRoot, relPath, draftId: id })
      .catch(() => {});
  }

  let draftEpoch = 0;
  let draftTimer = null;
  let draftInFlight = null;
  let draftQueued = null;
  let lastDraftErrorMsg = null;

  function drainConflictDrafts() {
    if (draftInFlight) return draftInFlight;
    const loop = (async () => {
      try {
        while (draftQueued) {
          const req = draftQueued;
          draftQueued = null;
          if (req.epoch !== draftEpoch) continue;
          if (
            !ctx.state.externalConflict ||
            (ctx.state.vault?.root_path || "") !== req.vaultRoot ||
            (ctx.state.currentFile || "") !== req.relPath
          ) {
            continue;
          }
          try {
            const content = await getCurrentMineMarkdown();
            if (req.epoch !== draftEpoch) continue;
            if (
              !ctx.state.externalConflict ||
              (ctx.state.vault?.root_path || "") !== req.vaultRoot ||
              (ctx.state.currentFile || "") !== req.relPath
            ) {
              continue;
            }
            await ctx.invoke("save_recovery_draft", {
              vaultRoot: req.vaultRoot,
              relPath: req.relPath,
              reason: req.reason,
              content,
              draftId: req.draftId,
            });
            lastDraftErrorMsg = null;
          } catch (err) {
            if (req.epoch === draftEpoch) {
              const msg = String(err?.message || err);
              if (msg !== lastDraftErrorMsg) {
                lastDraftErrorMsg = msg;
                ctx.showToast?.(`Could not save crash-recovery draft: ${msg}`, true);
              }
            }
          }
        }
      } finally {
        if (draftInFlight === loop) {
          draftInFlight = null;
        }
      }
    })();
    draftInFlight = loop;
    return loop;
  }

  function scheduleConflictDraftSave({ immediate = false, reason = "conflict" } = {}) {
    const vaultRoot = ctx.state.vault?.root_path || "";
    const relPath = ctx.state.currentFile || "";
    if (!vaultRoot || !relPath || !ctx.state.externalConflict) return null;
    const draftId = getOrCreateDraftId(vaultRoot, relPath);
    draftQueued = { vaultRoot, relPath, reason, draftId, epoch: draftEpoch };
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    if (immediate) {
      return drainConflictDrafts();
    }
    draftTimer = setTimeout(() => {
      draftTimer = null;
      drainConflictDrafts();
    }, 250);
    return null;
  }

  function flushConflictDraftSave() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    if (ctx.state.externalConflict && ctx.state.vault?.root_path && ctx.state.currentFile && !draftQueued) {
      const vaultRoot = ctx.state.vault.root_path;
      const relPath = ctx.state.currentFile;
      draftQueued = {
        vaultRoot,
        relPath,
        reason: "conflict",
        draftId: getOrCreateDraftId(vaultRoot, relPath),
        epoch: draftEpoch,
      };
    }
    return drainConflictDrafts();
  }

  async function cancelAndWaitConflictDrafts() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    draftQueued = null;
    draftEpoch += 1;
    lastDraftErrorMsg = null;
    if (draftInFlight) {
      await draftInFlight.catch(() => {});
    }
  }

  function showConflictBanner(conflict) {
    ctx.closeImageViewer?.();
    ctx.state.externalConflict = conflict;
    ctx.clearAutoSaveTimer?.();
    ctx.setSaveStatus("conflict");
    ctx.onHistoryInvalidate?.("Disk conflict detected. Resolve the conflict and refresh history.");
    scheduleConflictDraftSave({ immediate: true, reason: "conflict" });

    if (conflict.kind === "deleted") {
      ctx.el.conflictBannerText.textContent =
        "This note was deleted on disk, but you have unsaved edits.";
      ctx.el.btnConflictDiff.hidden = true;
      ctx.el.btnConflictKeep.textContent = "Recreate & Save";
      ctx.el.btnConflictKeep.className = "conflict-btn conflict-btn-primary";
      ctx.el.btnConflictReload.textContent = "Close Note";
      ctx.el.btnConflictReload.className = "conflict-btn conflict-btn-danger";
      if (ctx.diffModal.isOpen()) {
        ctx.diffModal.close();
      }
    } else {
      ctx.el.conflictBannerText.textContent =
        "Modified on disk by another program. Your unsaved edits are preserved.";
      ctx.el.btnConflictDiff.hidden = false;
      ctx.el.btnConflictKeep.textContent = "Keep Mine";
      ctx.el.btnConflictKeep.className = "conflict-btn";
      ctx.el.btnConflictReload.textContent = "Use saved file";
      ctx.el.btnConflictReload.className = "conflict-btn";
      if (ctx.diffModal.isOpen()) {
        getCurrentMineMarkdown()
          .then((mineText) => {
            if (
              ctx.diffModal.isOpen() &&
              ctx.state.externalConflict?.kind === "modified" &&
              ctx.state.currentFile === conflict.relPath
            ) {
              ctx.diffModal.update({
                relPath: conflict.relPath,
                mineText,
                diskText: conflict.diskMd || "",
              });
            }
          })
          .catch(() => {});
      }
    }

    ctx.el.conflictBanner.hidden = !ctx.state.currentFile || ctx.isGraphFullscreen();
  }

  function clearConflictBanner() {
    if (draftTimer !== null) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    draftQueued = null;
    draftEpoch += 1;
    lastDraftErrorMsg = null;
    ctx.state.externalConflict = null;
    ctx.el.conflictBanner.hidden = true;
    if (ctx.diffModal.isOpen()) {
      ctx.diffModal.close();
    }
  }

  function applyHotReloadFromDisk(disk) {
    ctx.closeImageViewer?.();
    const prevDiskMd = ctx.state.lastKnownDiskMd;
    const nextDiskMd = disk.raw_md ?? "";
    ctx.onHistoryInvalidate?.("Note changed on disk. Click Refresh to review the latest version.");
    if (ctx.state.currentFile && prevDiskMd !== nextDiskMd) {
      if (typeof prevDiskMd === "string") {
        ctx
          .invoke("history_record_external_reload", {
            relPath: ctx.state.currentFile,
            previousMd: prevDiskMd,
            expectedVaultRoot: ctx.state.vault?.root_path || null,
          })
          .then((res) => {
            if (res?.warning) {
              ctx.showToast(
                `Note reloaded, but version history could not save previous text: ${res.warning}`,
                true
              );
            }
          })
          .catch((err) => {
            ctx.showToast(
              `Note reloaded, but version history failed to record previous text: ${err}`,
              true
            );
          });
      } else {
        ctx
          .invoke("history_get_settings")
          .then((cfg) => {
            if (cfg?.enabled) {
              ctx.showToast(
                "Note reloaded from disk; previous text was unavailable for version history",
                true
              );
            }
          })
          .catch(() => {});
      }
    }
    ctx.state.lastKnownDiskHash = disk.disk_hash || null;
    ctx.state.lastKnownMtimeMs = disk.mtime_ms ?? null;
    ctx.state.lastKnownDiskMd = nextDiskMd;
    ctx.state.docMetricsDirty = true;
    ctx.state.cachedDocMetrics = null;

    if (ctx.state.rawMode) {
      const ta = ctx.el.rawTextarea;
      const wasFocused = document.activeElement === ta;
      const scrollTop = ta?.scrollTop ?? 0;
      if (ctx.rawEditor) {
        ctx.rawEditor.setValue(disk.raw_md ?? "", { preserveScroll: true, keepSelection: wasFocused });
      } else {
        const selStart = ta.selectionStart ?? 0;
        const selEnd = ta.selectionEnd ?? 0;
        ta.value = disk.raw_md ?? "";
        if (wasFocused) {
          const len = ta.value.length;
          ta.setSelectionRange(Math.min(selStart, len), Math.min(selEnd, len));
        }
        ta.scrollTop = scrollTop;
      }
    } else {
      const viewState = ctx.editor.captureViewState();
      if (ctx.rawEditor) ctx.rawEditor.setValue("");
      else if (ctx.el.rawTextarea) ctx.el.rawTextarea.value = "";
      ctx.editor.hotReloadDocument(disk.blocks || [], viewState);
      if (ctx.state.currentFile) {
        const collapsed = ctx.editor.getCollapsedIndices();
        const key = ctx.foldKey(ctx.state.currentFile);
        if (collapsed.length) {
          ctx.state.prefs.collapsed_headings[key] = collapsed;
        } else {
          delete ctx.state.prefs.collapsed_headings[key];
        }
        ctx.syncFoldButton();
      }
      ctx.docOutline.refresh();
    }

    ctx.renderBacklinks(disk.backlinks || []);
    if (typeof ctx.scheduleStatusMetricsUpdate === "function") {
      ctx.scheduleStatusMetricsUpdate(60);
    } else {
      ctx.updateStatusBarMetrics();
    }
  }

  async function resolveConflictReload() {
    const conflict = ctx.state.externalConflict;
    if (!conflict || !ctx.state.currentFile) return;

    const targetVault = ctx.state.vault?.root_path || "";
    const targetRel = ctx.state.currentFile;

    // F6: save losing local edits to recovery folder before discarding them.
    try {
      const mineMd = await getCurrentMineMarkdown();
      await ctx.invoke("save_recovery_snapshot", {
        vaultRoot: targetVault,
        relPath: targetRel,
        reason: "conflict_reload_mine",
        content: mineMd,
      });
    } catch (err) {
      ctx.showToast?.(
        `Could not save a recovery copy of your edits; reload cancelled (${err})`,
        true
      );
      return;
    }

    if (conflict.kind === "deleted") {
      await cancelAndWaitConflictDrafts();
      clearConflictBanner();
      ctx.invalidateNav?.();
      ctx.state.currentFile = null;
      ctx.resetDirty?.();
      ctx.state.lastKnownDiskHash = null;
      ctx.state.lastKnownMtimeMs = null;
      ctx.state.lastKnownDiskMd = null;
      if (ctx.rawEditor) ctx.rawEditor.setValue("");
      else if (ctx.el.rawTextarea) ctx.el.rawTextarea.value = "";
      clearSessionDraft(targetVault, targetRel);
      await ctx.handleRefreshVault();
      ctx.updateViewVisibility();
      ctx.showToast("Closed deleted note (recovery copy saved)");
      return;
    }

    try {
      const disk = await ctx.invoke("check_note_on_disk", { relPath: targetRel });
      if ((ctx.state.vault?.root_path || "") !== targetVault || ctx.state.currentFile !== targetRel) {
        return;
      }
      if (!disk.exists) {
        showConflictBanner({
          kind: "deleted",
          relPath: ctx.state.currentFile,
          diskMd: null,
          diskBlocks: null,
          diskBacklinks: [],
          diskHash: "",
          mtimeMs: null,
        });
        return;
      }
      await cancelAndWaitConflictDrafts();
      applyHotReloadFromDisk(disk);
      clearConflictBanner();
      ctx.resetDirty?.();
      clearSessionDraft(targetVault, targetRel);
      ctx.setSaveStatus("saved");
      ctx.showToast("Reloaded latest version from disk (recovery copy saved)");
    } catch (err) {
      ctx.showToast(`Reload failed: ${err}`, true);
    }
  }

  async function resolveConflictKeepMine() {
    const conflict = ctx.state.externalConflict;
    if (!conflict || !ctx.state.currentFile) return;
    const targetVault = ctx.state.vault?.root_path || "";
    const targetRel = ctx.state.currentFile;
    const wasDeleted = conflict.kind === "deleted";

    if (wasDeleted) {
      ctx.markDirty?.();
      const ok = await ctx.flushSave({ expectAbsent: true });
      if (!ok) {
        ctx.showToast?.(
          "File reappeared on disk before recreate. Review the conflict before saving.",
          true
        );
        return;
      }
      await cancelAndWaitConflictDrafts();
      clearConflictBanner();
      clearSessionDraft(targetVault, targetRel);
      ctx.resumePendingSave?.();
      await ctx.handleRefreshVault();
      ctx.showToast("Recreated note on disk");
      return;
    }

    // F6: re-check disk right before Keep Mine overwrites anything and bind write to backed-up hash.
    let disk = null;
    try {
      disk = await ctx.invoke("check_note_on_disk", { relPath: targetRel });
    } catch (err) {
      ctx.showToast?.(`Could not verify disk version before Keep Mine (${err})`, true);
      return;
    }
    if ((ctx.state.vault?.root_path || "") !== targetVault || ctx.state.currentFile !== targetRel) {
      return;
    }
    if (!disk?.exists) {
      showConflictBanner({
        kind: "deleted",
        relPath: targetRel,
        diskMd: null,
        diskBlocks: null,
        diskBacklinks: [],
        diskHash: "",
        mtimeMs: null,
      });
      ctx.showToast?.(
        "File was deleted on disk. Click Recreate & Save if you want to recreate it.",
        true
      );
      return;
    }
    if (conflict.diskHash && disk.disk_hash && disk.disk_hash !== conflict.diskHash) {
      showConflictBanner({
        kind: "modified",
        relPath: targetRel,
        diskMd: disk.raw_md ?? "",
        diskBlocks: disk.blocks ?? [],
        diskBacklinks: disk.backlinks ?? [],
        diskHash: disk.disk_hash,
        mtimeMs: disk.mtime_ms ?? null,
      });
      await openConflictDiff();
      ctx.showToast?.(
        "Disk changed again since this banner appeared. Review the new diff before clicking Keep Mine.",
        true
      );
      return;
    }
    try {
      await ctx.invoke("save_recovery_snapshot", {
        vaultRoot: targetVault,
        relPath: targetRel,
        reason: "conflict_keep_mine_disk",
        content: typeof disk.raw_md === "string" ? disk.raw_md : conflict.diskMd || "",
      });
    } catch (err) {
      ctx.showToast?.(
        `Could not save a recovery copy of the disk version; overwrite cancelled (${err})`,
        true
      );
      return;
    }

    ctx.markDirty?.();
    const ok = await ctx.flushSave({ expectedHashOverride: disk.disk_hash });
    if (!ok) {
      ctx.showToast?.(
        "Disk changed again before Keep Mine could save. Review the updated conflict.",
        true
      );
      return;
    }
    await cancelAndWaitConflictDrafts();
    clearConflictBanner();
    clearSessionDraft(targetVault, targetRel);
    ctx.resumePendingSave?.();
    ctx.showToast("Kept your version and saved to disk (recovery copy saved)");
  }

  async function openConflictDiff() {
    if (ctx.state.externalConflict?.kind !== "modified" || !ctx.state.currentFile) return;
    try {
      const mineText = await getCurrentMineMarkdown();
      ctx.diffModal.open({
        relPath: ctx.state.currentFile,
        mineText,
        diskText: ctx.state.externalConflict.diskMd || "",
      });
    } catch (err) {
      ctx.showToast(`Failed to compute diff: ${err}`, true);
    }
  }

  async function checkActiveNoteExternalChange() {
    if (!ctx.state.vault || !ctx.state.currentFile) return;
    const targetVault = ctx.state.vault.root_path || "";
    const targetRel = ctx.state.currentFile;

    let disk;
    try {
      disk = await ctx.invoke("check_note_on_disk", { relPath: targetRel });
    } catch {
      return;
    }
    if ((ctx.state.vault?.root_path || "") !== targetVault || ctx.state.currentFile !== targetRel) {
      return;
    }

    if (!disk.exists) {
      if (ctx.state.isDirty || ctx.hasInFlightSave?.()) {
        showConflictBanner({
          kind: "deleted",
          relPath: targetRel,
          diskMd: null,
          diskBlocks: null,
          diskBacklinks: [],
          diskHash: "",
          mtimeMs: null,
        });
      } else {
        ctx.closeImageViewer?.();
        clearConflictBanner();
        ctx.invalidateNav?.();
        ctx.state.currentFile = null;
        ctx.resetDirty?.();
        ctx.state.lastKnownDiskHash = null;
        ctx.state.lastKnownMtimeMs = null;
        ctx.state.lastKnownDiskMd = null;
        if (ctx.rawEditor) ctx.rawEditor.setValue("");
        else if (ctx.el.rawTextarea) ctx.el.rawTextarea.value = "";
        ctx.onHistoryInvalidate?.("Active note was deleted on disk");
        ctx.updateViewVisibility();
        ctx.showToast("Active note was deleted on disk");
      }
      return;
    }

    if (ctx.state.lastKnownDiskHash && disk.disk_hash === ctx.state.lastKnownDiskHash) {
      ctx.renderBacklinks(disk.backlinks || []);
      if (ctx.state.externalConflict) {
        clearConflictBanner();
        ctx.setSaveStatus(ctx.state.isDirty ? "unsaved" : "saved");
      }
      return;
    }

    if (ctx.state.isDirty || ctx.hasInFlightSave?.()) {
      showConflictBanner({
        kind: "modified",
        relPath: targetRel,
        diskMd: disk.raw_md || "",
        diskBlocks: disk.blocks || [],
        diskBacklinks: disk.backlinks || [],
        diskHash: disk.disk_hash,
        mtimeMs: disk.mtime_ms ?? null,
      });
      return;
    }

    if (!ctx.state.rawMode && ctx.editor.isInteracting()) {
      clearTimeout(ctx.state.deferredHotReloadTimer);
      ctx.state.deferredHotReloadTimer = setTimeout(() => {
        ctx.state.deferredHotReloadTimer = null;
        checkActiveNoteExternalChange();
      }, 250);
      return;
    }

    clearConflictBanner();
    applyHotReloadFromDisk(disk);
    ctx.setSaveStatus("synced");
  }

  function enqueueFsChangedEvent(ev) {
    if (!ctx.state.vault || !ev) return;
    if (!ctx.state.pendingFsEvent) {
      ctx.state.pendingFsEvent = {
        tree_changed: Boolean(ev.tree_changed),
        changes: Array.isArray(ev.changes) ? ev.changes.slice() : [],
      };
    } else {
      ctx.state.pendingFsEvent.tree_changed =
        ctx.state.pendingFsEvent.tree_changed || Boolean(ev.tree_changed);
      if (Array.isArray(ev.changes)) {
        ctx.state.pendingFsEvent.changes.push(...ev.changes);
      }
    }
    if (!ctx.state.fsEventQueueRunning) {
      drainFsChangedEvents();
    }
  }

  async function drainFsChangedEvents() {
    if (ctx.state.fsEventQueueRunning) return;
    ctx.state.fsEventQueueRunning = true;
    try {
      while (ctx.state.pendingFsEvent) {
        const batch = ctx.state.pendingFsEvent;
        ctx.state.pendingFsEvent = null;
        if (!ctx.state.vault) continue;

        const hasStructuralChange =
          batch.tree_changed ||
          batch.changes.some((c) => c.kind === "create" || c.kind === "remove");

        if (hasStructuralChange) {
          try {
            const snapshot = await ctx.invoke("refresh_vault");
            await ctx.applyVaultSnapshot(snapshot, false);
          } catch (err) {
            console.error("Failed to refresh vault after fs change:", err);
          }
        }

        const touchedSkills = batch.changes.some((c) =>
          /^skills(?:\/|$)/i.test(String(c.rel_path || ""))
        );
        if (touchedSkills) {
          ctx.aiPanel.refreshSkills();
        }

        if (ctx.isGraphOpen()) {
          ctx.graphView.loadAndRender(false);
        }

        if (ctx.state.currentFolderView !== null && (hasStructuralChange || batch.changes.length > 0)) {
          await ctx.refreshCurrentFolderView();
        }

        if (ctx.state.currentFile) {
          await checkActiveNoteExternalChange();
        }
      }
    } finally {
      ctx.state.fsEventQueueRunning = false;
    }
  }

  return {
    getCurrentMineMarkdown,
    showConflictBanner,
    clearConflictBanner,
    scheduleConflictDraftSave,
    flushConflictDraftSave,
    applyHotReloadFromDisk,
    resolveConflictReload,
    resolveConflictKeepMine,
    openConflictDiff,
    checkActiveNoteExternalChange,
    enqueueFsChangedEvent,
    drainFsChangedEvents,
  };
}
