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

  async function persistRecoveryDraft(reason = "conflict") {
    const vaultRoot = ctx.state.vault?.root_path || "";
    const relPath = ctx.state.currentFile || "";
    if (!vaultRoot || !relPath) return;
    try {
      const content = await getCurrentMineMarkdown();
      await ctx.invoke("save_recovery_draft", {
        vaultRoot,
        relPath,
        reason,
        content,
      });
    } catch {
      // Best-effort draft save during banner appearance; Reload/Keep Mine fail closed explicitly.
    }
  }

  function showConflictBanner(conflict) {
    ctx.state.externalConflict = conflict;
    ctx.clearAutoSaveTimer?.();
    ctx.setSaveStatus("conflict");
    ctx.onHistoryInvalidate?.("Disk conflict detected. Resolve the conflict and refresh history.");
    persistRecoveryDraft("conflict");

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
      ctx.el.btnConflictReload.textContent = "Reload";
      ctx.el.btnConflictReload.className = "conflict-btn conflict-btn-primary";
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
    ctx.state.externalConflict = null;
    ctx.el.conflictBanner.hidden = true;
    if (ctx.diffModal.isOpen()) {
      ctx.diffModal.close();
    }
  }

  function applyHotReloadFromDisk(disk) {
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
      clearConflictBanner();
      ctx.invalidateNav?.();
      ctx.state.currentFile = null;
      ctx.resetDirty?.();
      ctx.state.lastKnownDiskHash = null;
      ctx.state.lastKnownMtimeMs = null;
      ctx.state.lastKnownDiskMd = null;
      if (ctx.rawEditor) ctx.rawEditor.setValue("");
      else if (ctx.el.rawTextarea) ctx.el.rawTextarea.value = "";
      ctx.invoke("clear_recovery_draft", { vaultRoot: targetVault, relPath: targetRel }).catch(() => {});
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
      applyHotReloadFromDisk(disk);
      clearConflictBanner();
      ctx.resetDirty?.();
      ctx.invoke("clear_recovery_draft", { vaultRoot: targetVault, relPath: targetRel }).catch(() => {});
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

    // F6: re-check disk right before Keep Mine overwrites anything.
    if (!wasDeleted) {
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
      if (disk?.exists) {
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
      }
    }

    ctx.markDirty?.();
    const ok = await ctx.flushSave({ force: true });
    if (!ok) return;
    clearConflictBanner();
    ctx.invoke("clear_recovery_draft", { vaultRoot: targetVault, relPath: targetRel }).catch(() => {});
    if (wasDeleted) {
      await ctx.handleRefreshVault();
    }
    ctx.showToast(
      wasDeleted
        ? "Recreated note on disk"
        : "Kept your version and saved to disk (recovery copy saved)"
    );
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
    applyHotReloadFromDisk,
    resolveConflictReload,
    resolveConflictKeepMine,
    openConflictDiff,
    checkActiveNoteExternalChange,
    enqueueFsChangedEvent,
    drainFsChangedEvents,
  };
}
