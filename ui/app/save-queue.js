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
 * Serialized save queue with per-note edit revision tracking (QA-01)
 * and monotonic navigation request tracking (QA-04).
 */
export function createSaveCoordinator({
  getActiveTarget,
  getExpectedHash,
  capturePayload,
  isBlockedByConflict,
  isLocked,
  setDirtyFlag,
  setSaveStatus,
  invokeSave,
  onConflict,
  onSaved,
  onSaveError,
  autosaveDelayMs = 900,
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let activeVaultPath = "";
  let activeRelPath = null;
  let editRev = 0;
  let savedRev = 0;
  let saveTimer = null;
  let inFlightPromise = null;
  let pendingForce = false;
  let pendingTrigger = "auto";
  let pendingRequiresRollback = false;

  function triggerRank(trigger) {
    if (trigger === "ai") return 2;
    if (trigger === "manual") return 1;
    return 0;
  }

  function normalizeTriggerInput(incoming) {
    if (incoming && typeof incoming === "object") {
      const raw = String(incoming.trigger || "auto").trim();
      const requiresRollback = Boolean(incoming.requiresRollback) || raw === "ai_rollback";
      const normalized =
        raw === "ai_rollback" || raw === "ai"
          ? "ai"
          : raw === "manual"
            ? "manual"
            : "auto";
      return { trigger: normalized, requiresRollback };
    }
    const raw = String(incoming || "auto").trim();
    if (raw === "ai_rollback") {
      return { trigger: "ai", requiresRollback: true };
    }
    if (raw === "ai") {
      return { trigger: "ai", requiresRollback: false };
    }
    if (raw === "manual") {
      return { trigger: "manual", requiresRollback: false };
    }
    return { trigger: "auto", requiresRollback: false };
  }

  function mergeSaveTrigger(current, incoming) {
    const curNorm = normalizeTriggerInput(current).trigger;
    const incNorm = normalizeTriggerInput(incoming).trigger;
    return triggerRank(incNorm) > triggerRank(curNorm) ? incNorm : curNorm;
  }

  function recordTriggerRequirement(incoming, explicitRequireRollback = false) {
    const { trigger, requiresRollback } = normalizeTriggerInput(incoming);
    pendingTrigger = mergeSaveTrigger(pendingTrigger, trigger);
    if (requiresRollback || explicitRequireRollback) {
      pendingRequiresRollback = true;
    }
  }

  function matchesTarget(vaultPath, relPath) {
    return activeVaultPath === (vaultPath || "") && activeRelPath === (relPath || null);
  }

  function clearAutosaveTimer() {
    if (saveTimer !== null) {
      clearTimer(saveTimer);
      saveTimer = null;
    }
  }

  function syncActiveIdentity() {
    const target = getActiveTarget?.() || {};
    const nextVault = target.vaultPath || "";
    const nextRel = target.relPath || null;
    if (!matchesTarget(nextVault, nextRel)) {
      clearAutosaveTimer();
      activeVaultPath = nextVault;
      activeRelPath = nextRel;
      editRev = 0;
      savedRev = 0;
      setDirtyFlag?.(false);
    }
    return target;
  }

  function isDirty() {
    syncActiveIdentity();
    return Boolean(activeRelPath) && editRev > savedRev;
  }

  function hasInFlight() {
    return inFlightPromise !== null;
  }

  function resetForNote(vaultPath, relPath) {
    clearAutosaveTimer();
    activeVaultPath = vaultPath || "";
    activeRelPath = relPath || null;
    editRev = 0;
    savedRev = 0;
    pendingTrigger = "auto";
    pendingRequiresRollback = false;
    setDirtyFlag?.(false);
  }

  function markDirty(trigger = null, { requireRollback = false } = {}) {
    if (isLocked?.()) return false;
    const target = syncActiveIdentity();
    if (!target.relPath) return false;
    editRev += 1;
    recordTriggerRequirement(trigger, requireRollback);
    setDirtyFlag?.(true);
    return true;
  }

  function scheduleAutoSave(trigger = null, opts = {}) {
    if (isLocked?.()) return;
    if (!markDirty(trigger, opts)) return;
    if (isBlockedByConflict?.()) {
      clearAutosaveTimer();
      setSaveStatus?.("conflict");
      return;
    }
    setSaveStatus?.("unsaved");
    clearAutosaveTimer();
    saveTimer = scheduleTimer(() => {
      saveTimer = null;
      flushSave();
    }, autosaveDelayMs);
  }

  async function runSingleSaveAttempt({ force }) {
    const target = syncActiveIdentity();
    const fileToSave = target.relPath;
    const vaultToSave = target.vaultPath || "";
    if (!fileToSave || editRev <= savedRev) {
      return true;
    }
    if (!force && isBlockedByConflict?.()) {
      return false;
    }

    const submittedRev = editRev;
    const expectedHash = force ? null : getExpectedHash?.() ?? null;
    const payload = capturePayload?.() || {};
    const submittedTrigger = pendingTrigger || "auto";
    const submittedRequiresRollback = Boolean(pendingRequiresRollback);
    const saveTrigger = submittedRequiresRollback ? "ai_rollback" : submittedTrigger;
    pendingTrigger = "auto";
    pendingRequiresRollback = false;
    setSaveStatus?.("saving");

    const promise = (async () => {
      try {
        const res = await invokeSave({
          vaultPath: vaultToSave,
          relPath: fileToSave,
          mode: payload.mode,
          rawMd: payload.rawMd,
          blocks: payload.blocks,
          expectedHash,
          force,
          saveTrigger,
          requireRollback: submittedRequiresRollback,
        });

        const stillSameNote = matchesTarget(vaultToSave, fileToSave);

        if (res?.conflict) {
          if (stillSameNote) {
            // Preserve the uncommitted trigger & mandatory rollback guarantee across conflict resolution.
            pendingTrigger = mergeSaveTrigger(pendingTrigger, submittedTrigger);
            if (submittedRequiresRollback) {
              pendingRequiresRollback = true;
            }
            setDirtyFlag?.(editRev > savedRev);
            await onConflict?.({ relPath: fileToSave, res });
          }
          return false;
        }

        if (stillSameNote) {
          savedRev = Math.max(savedRev, submittedRev);
          const hasNewerEdits = editRev > savedRev;
          setDirtyFlag?.(hasNewerEdits);
          await onSaved?.({
            vaultPath: vaultToSave,
            relPath: fileToSave,
            mode: payload.mode,
            res,
            isFullyClean: !hasNewerEdits,
          });
          setSaveStatus?.(
            isBlockedByConflict?.() ? "conflict" : hasNewerEdits ? "unsaved" : "saved"
          );
          if (hasNewerEdits && !isBlockedByConflict?.() && saveTimer === null) {
            saveTimer = scheduleTimer(() => {
              saveTimer = null;
              flushSave();
            }, autosaveDelayMs);
          }
        }
        return true;
      } catch (err) {
        const stillSameNote = matchesTarget(vaultToSave, fileToSave);
        if (stillSameNote) {
          // Restore trigger & mandatory rollback guarantee so subsequent retries never downgrade.
          pendingTrigger = mergeSaveTrigger(pendingTrigger, submittedTrigger);
          if (submittedRequiresRollback) {
            pendingRequiresRollback = true;
          }
          setDirtyFlag?.(editRev > savedRev);
          setSaveStatus?.(isBlockedByConflict?.() ? "conflict" : "unsaved");
          onSaveError?.({ vaultPath: vaultToSave, relPath: fileToSave, err });
        }
        return false;
      }
    })();

    inFlightPromise = promise;
    try {
      return await promise;
    } finally {
      if (inFlightPromise === promise) {
        inFlightPromise = null;
      }
    }
  }

  async function flushSave({
    force = false,
    drainNewer = true,
    trigger = null,
    requireRollback = false,
  } = {}) {
    clearAutosaveTimer();
    if (force) {
      pendingForce = true;
    }
    if (trigger || requireRollback) {
      recordTriggerRequirement(trigger, requireRollback);
    }

    while (true) {
      if (inFlightPromise) {
        const prevOk = await inFlightPromise;
        const target = syncActiveIdentity();
        if (!target.relPath) {
          pendingForce = false;
          return true;
        }
        if (!prevOk && editRev <= savedRev) {
          pendingForce = false;
          return false;
        }
        if (editRev <= savedRev) {
          pendingForce = false;
          return prevOk;
        }
        if (!prevOk && !pendingForce) {
          return false;
        }
        if (!drainNewer) {
          return prevOk;
        }
        continue;
      }

      const target = syncActiveIdentity();
      if (!target.relPath || editRev <= savedRev) {
        pendingForce = false;
        return true;
      }

      clearAutosaveTimer();
      const useForce = pendingForce;
      pendingForce = false;
      const ok = await runSingleSaveAttempt({ force: useForce });
      if (!ok) {
        pendingForce = false;
        return false;
      }
      if (!matchesTarget(target.vaultPath || "", target.relPath)) {
        pendingForce = false;
        return true;
      }
      if (!drainNewer || editRev <= savedRev) {
        pendingForce = false;
        return true;
      }
    }
  }

  return {
    resetForNote,
    markDirty,
    scheduleAutoSave,
    flushSave,
    clearAutosaveTimer,
    isDirty,
    hasInFlight,
    getRevisions: () => ({ editRev, savedRev }),
  };
}

/**
 * Coordinates note/folder/vault navigation across async IPC loads so edits or
 * disk conflicts occurring while a target payload is loading are never lost.
 */
export async function runGuardedNavigation({
  navTracker,
  saveCoordinator,
  hasConflict,
  onConflictBlocked,
  isSameNoteTarget,
  load,
  apply,
  onError,
}) {
  const navToken = navTracker.begin();

  const ensureOutgoingClean = async () => {
    while (true) {
      if (!navTracker.isCurrent(navToken)) return false;
      if (hasConflict?.()) {
        onConflictBlocked?.();
        return false;
      }
      if (!saveCoordinator.isDirty() && !saveCoordinator.hasInFlight()) {
        return true;
      }
      const saved = await saveCoordinator.flushSave();
      if (!saved || !navTracker.isCurrent(navToken)) return false;
      if (hasConflict?.()) {
        onConflictBlocked?.();
        return false;
      }
    }
  };

  if (!(await ensureOutgoingClean())) {
    return false;
  }

  const preLoadRev = saveCoordinator.getRevisions().editRev;
  let payload;
  try {
    payload = await load();
  } catch (err) {
    if (navTracker.isCurrent(navToken)) {
      onError?.(err);
    }
    return false;
  }

  if (!navTracker.isCurrent(navToken) || payload === null || payload === undefined) {
    return false;
  }

  const editedDuringLoad = saveCoordinator.getRevisions().editRev !== preLoadRev;
  if (!(await ensureOutgoingClean())) {
    return false;
  }

  if (editedDuringLoad && isSameNoteTarget?.(payload)) {
    return true;
  }

  try {
    await apply(payload);
  } catch (err) {
    if (navTracker.isCurrent(navToken)) {
      onError?.(err);
    }
    return false;
  }
  return true;
}

/**
 * Tracks monotonic navigation requests across vaults and views so stale
 * responses from earlier opens cannot overwrite newer selections (QA-04).
 */
export function createNavigationTracker(getVaultPath) {
  let seq = 0;

  return {
    begin() {
      seq += 1;
      return {
        seq,
        vaultPath: getVaultPath?.() || "",
      };
    },
    invalidate() {
      seq += 1;
      return seq;
    },
    isCurrent(token) {
      if (!token) return false;
      return token.seq === seq && (getVaultPath?.() || "") === token.vaultPath;
    },
  };
}

/**
 * Coordinates desktop window close & page unload so in-flight saves and newer
 * edit revisions flush cleanly before exiting (blocking close on save failure).
 */
export function createCloseGuard({
  saveCoordinator,
  hasConflict,
  onConflictBlocked,
  onCloseBlocked,
  onFlushPrefs,
  onConfirmClose,
}) {
  let closingAllowed = false;
  let closePromise = null;

  async function requestClose() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      onFlushPrefs?.();
      if (hasConflict?.()) {
        onConflictBlocked?.();
        return false;
      }
      while (saveCoordinator.isDirty() || saveCoordinator.hasInFlight()) {
        const ok = await saveCoordinator.flushSave({ drainNewer: true });
        if (!ok || hasConflict?.()) {
          if (hasConflict?.()) {
            onConflictBlocked?.();
          } else {
            onCloseBlocked?.();
          }
          return false;
        }
      }
      closingAllowed = true;
      try {
        await onConfirmClose?.();
        return true;
      } catch (err) {
        closingAllowed = false;
        onCloseBlocked?.(err);
        return false;
      }
    })().finally(() => {
      closePromise = null;
    });
    return closePromise;
  }

  function handleBeforeUnload(event) {
    onFlushPrefs?.();
    if (closingAllowed) return false;
    const conflict = Boolean(hasConflict?.());
    const pending = saveCoordinator.isDirty() || saveCoordinator.hasInFlight();
    if (conflict || pending) {
      event?.preventDefault?.();
      if (event) {
        event.returnValue = "";
      }
      if (!conflict && pending) {
        Promise.resolve(saveCoordinator.flushSave({ drainNewer: true })).catch(() => {});
      }
      return true;
    }
    return false;
  }

  return {
    requestClose,
    handleBeforeUnload,
    isClosingAllowed: () => closingAllowed,
  };
}
