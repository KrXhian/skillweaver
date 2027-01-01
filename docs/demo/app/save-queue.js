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
  onConflictEdit = null,
  onSaved,
  onSaveError,
  autosaveDelayMs = 900,
  retryDelaysMs = [1000, 2000, 5000, 10000, 30000],
  onRetryStateChange = null,
  scheduleTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  let activeVaultPath = "";
  let activeRelPath = null;
  let editRev = 0;
  let savedRev = 0;
  let saveTimer = null;
  let retryTimer = null;
  let retryAttempt = 0;
  let lastSaveError = null;
  let failureNotified = false;
  let inFlightPromise = null;
  let saveEpoch = 0;
  const saveSettledListeners = new Set();
  let settledNotifyScheduled = false;
  let pendingForce = false;
  let pendingExpectAbsent = false;
  let pendingExpectedHashOverride = null;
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

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  }

  function clearRetryState() {
    clearRetryTimer();
    const wasFailed = failureNotified || retryAttempt > 0 || lastSaveError !== null;
    retryAttempt = 0;
    lastSaveError = null;
    failureNotified = false;
    if (wasFailed) {
      onRetryStateChange?.({ failed: false, retrying: false, attempt: 0, error: null });
    }
  }

  function syncActiveIdentity() {
    const target = getActiveTarget?.() || {};
    const nextVault = target.vaultPath || "";
    const nextRel = target.relPath || null;
    if (!matchesTarget(nextVault, nextRel)) {
      clearAutosaveTimer();
      clearRetryState();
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

  function getSaveEpoch() {
    return saveEpoch;
  }

  function onSaveSettled(fn) {
    if (typeof fn !== "function") return () => {};
    saveSettledListeners.add(fn);
    return () => saveSettledListeners.delete(fn);
  }

  function notifySaveSettled() {
    if (settledNotifyScheduled || saveSettledListeners.size === 0) return;
    settledNotifyScheduled = true;
    Promise.resolve().then(() => {
      settledNotifyScheduled = false;
      if (inFlightPromise !== null) return;
      for (const fn of Array.from(saveSettledListeners)) {
        try {
          fn({ saveEpoch });
        } catch {
          // Ignore subscriber errors
        }
      }
    });
  }

  function resetForNote(vaultPath, relPath) {
    clearAutosaveTimer();
    clearRetryState();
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
      clearRetryState();
      setSaveStatus?.("conflict");
      onConflictEdit?.({
        vaultPath: activeVaultPath,
        relPath: activeRelPath,
        editRev,
      });
      return;
    }
    clearRetryTimer();
    setSaveStatus?.("unsaved");
    clearAutosaveTimer();
    saveTimer = scheduleTimer(() => {
      saveTimer = null;
      flushSave();
    }, autosaveDelayMs);
  }

  async function runSingleSaveAttempt({
    force = false,
    expectAbsent = false,
    expectedHashOverride = null,
  }) {
    const target = syncActiveIdentity();
    const fileToSave = target.relPath;
    const vaultToSave = target.vaultPath || "";
    if (!fileToSave || editRev <= savedRev) {
      return true;
    }
    const bypassConflictBlock = Boolean(force || expectAbsent || expectedHashOverride !== null);
    if (!bypassConflictBlock && isBlockedByConflict?.()) {
      return false;
    }

    const submittedRev = editRev;
    const effectiveExpectedHash = expectAbsent
      ? null
      : expectedHashOverride !== null
        ? expectedHashOverride
        : force
          ? null
          : getExpectedHash?.() ?? null;
    const wireForce = Boolean(force && !expectAbsent && expectedHashOverride === null);
    const payload = capturePayload?.() || {};
    const submittedTrigger = pendingTrigger || "auto";
    const submittedRequiresRollback = Boolean(pendingRequiresRollback);
    const saveTrigger = submittedRequiresRollback ? "ai_rollback" : submittedTrigger;
    pendingTrigger = "auto";
    pendingRequiresRollback = false;
    setSaveStatus?.("saving");
    // Advance epoch before invoking IPC so any disk check spanning this save is discarded.
    saveEpoch += 1;

    const promise = (async () => {
      try {
        const res = await invokeSave({
          vaultPath: vaultToSave,
          relPath: fileToSave,
          mode: payload.mode,
          rawMd: payload.rawMd,
          blocks: payload.blocks,
          baseSnap: payload.baseSnap ?? null,
          expectedHash: effectiveExpectedHash,
          expectAbsent: Boolean(expectAbsent),
          force: wireForce,
          saveTrigger,
          requireRollback: submittedRequiresRollback,
        });

        const stillSameNote = matchesTarget(vaultToSave, fileToSave);

        if (res?.conflict) {
          if (stillSameNote) {
            // Preserve the uncommitted trigger & mandatory rollback guarantee across conflict resolution.
            clearRetryState();
            pendingTrigger = mergeSaveTrigger(pendingTrigger, submittedTrigger);
            if (submittedRequiresRollback) {
              pendingRequiresRollback = true;
            }
            setDirtyFlag?.(editRev > savedRev);
            await onConflict?.({ vaultPath: vaultToSave, relPath: fileToSave, res });
          }
          return false;
        }

        if (stillSameNote) {
          clearRetryState();
          savedRev = Math.max(savedRev, submittedRev);
          const hasNewerEdits = editRev > savedRev;
          setDirtyFlag?.(hasNewerEdits);
          await onSaved?.({
            vaultPath: vaultToSave,
            relPath: fileToSave,
            mode: payload.mode,
            baseSnap: payload.baseSnap ?? null,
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
          if (isBlockedByConflict?.()) {
            clearRetryState();
            setSaveStatus?.("conflict");
          } else {
            const isFirstFailure = !failureNotified;
            failureNotified = true;
            lastSaveError = err;
            setSaveStatus?.("failed");
            onSaveError?.({
              vaultPath: vaultToSave,
              relPath: fileToSave,
              err,
              attempt: retryAttempt,
              isFirstFailure,
            });
            clearRetryTimer();
            const delay =
              retryDelaysMs[Math.min(retryAttempt, retryDelaysMs.length - 1)] || 30000;
            retryAttempt += 1;
            retryTimer = scheduleTimer(() => {
              retryTimer = null;
              if (
                !matchesTarget(vaultToSave, fileToSave) ||
                isBlockedByConflict?.() ||
                editRev <= savedRev
              ) {
                return;
              }
              flushSave({ force: false });
            }, delay);
            onRetryStateChange?.({
              failed: true,
              retrying: true,
              attempt: retryAttempt,
              nextDelayMs: delay,
              error: err,
            });
          }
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
      // Advance epoch strictly after onSaved/onConflict/error handlers have updated state.
      saveEpoch += 1;
      notifySaveSettled();
    }
  }

  async function flushSave({
    force = false,
    expectAbsent = false,
    expectedHashOverride = null,
    drainNewer = true,
    trigger = null,
    requireRollback = false,
  } = {}) {
    clearAutosaveTimer();
    clearRetryTimer();
    if (force) {
      pendingForce = true;
    }
    if (expectAbsent) {
      pendingExpectAbsent = true;
    }
    if (expectedHashOverride !== null && expectedHashOverride !== undefined) {
      pendingExpectedHashOverride = expectedHashOverride;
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
          pendingExpectAbsent = false;
          pendingExpectedHashOverride = null;
          return true;
        }
        if (!prevOk && editRev <= savedRev) {
          pendingForce = false;
          pendingExpectAbsent = false;
          pendingExpectedHashOverride = null;
          return false;
        }
        if (editRev <= savedRev) {
          pendingForce = false;
          pendingExpectAbsent = false;
          pendingExpectedHashOverride = null;
          return prevOk;
        }
        if (!prevOk && !pendingForce && !pendingExpectAbsent && pendingExpectedHashOverride === null) {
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
        pendingExpectAbsent = false;
        pendingExpectedHashOverride = null;
        return true;
      }

      clearAutosaveTimer();
      const useForce = pendingForce;
      const useExpectAbsent = pendingExpectAbsent;
      const useHashOverride = pendingExpectedHashOverride;
      const wasConflictOverride = Boolean(
        useForce || useExpectAbsent || useHashOverride !== null
      );
      pendingForce = false;
      pendingExpectAbsent = false;
      pendingExpectedHashOverride = null;
      const ok = await runSingleSaveAttempt({
        force: useForce,
        expectAbsent: useExpectAbsent,
        expectedHashOverride: useHashOverride,
      });
      if (!ok) {
        pendingForce = false;
        pendingExpectAbsent = false;
        pendingExpectedHashOverride = null;
        return false;
      }
      if (!matchesTarget(target.vaultPath || "", target.relPath)) {
        pendingForce = false;
        pendingExpectAbsent = false;
        pendingExpectedHashOverride = null;
        return true;
      }
      if (
        !drainNewer ||
        editRev <= savedRev ||
        (wasConflictOverride && isBlockedByConflict?.())
      ) {
        pendingForce = false;
        pendingExpectAbsent = false;
        pendingExpectedHashOverride = null;
        return true;
      }
    }
  }

  function resumePendingSave() {
    const target = syncActiveIdentity();
    if (!target.relPath || isBlockedByConflict?.()) {
      return false;
    }
    if (editRev > savedRev) {
      setSaveStatus?.("unsaved");
      if (saveTimer === null && !inFlightPromise) {
        saveTimer = scheduleTimer(() => {
          saveTimer = null;
          flushSave();
        }, autosaveDelayMs);
      }
      return true;
    }
    setSaveStatus?.("saved");
    return false;
  }

  function retryNow() {
    clearRetryTimer();
    return flushSave({ force: false });
  }

  return {
    resetForNote,
    markDirty,
    scheduleAutoSave,
    flushSave,
    resumePendingSave,
    retryNow,
    clearAutosaveTimer,
    clearRetryTimer,
    isDirty,
    hasInFlight,
    getSaveEpoch,
    onSaveSettled,
    hasPendingRetry: () => retryTimer !== null,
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
 * Coordinates desktop window close, hide-to-tray and page unload so in-flight saves and
 * newer edit revisions flush cleanly first. Rust only asks; the window closes or hides
 * only after this guard confirms. A blocked request tells Rust to forget the request.
 */
export function createCloseGuard({
  saveCoordinator,
  hasConflict,
  onConflictBlocked,
  onCloseBlocked,
  onFlushPrefs,
  onConfirmClose,
  onConfirmHideToTray,
  onCancelClose,
  onAckCloseRequest,
}) {
  let closingAllowed = false;
  let closePromise = null;

  async function runTransition({ isQuit }) {
    try {
      onAckCloseRequest?.();
    } catch {
      // Acknowledgement is best effort
    }
    onFlushPrefs?.();
    const cancel = async () => {
      try {
        await onCancelClose?.();
      } catch {
        // Rust resets its own flags on timeout
      }
    };
    if (hasConflict?.()) {
      onConflictBlocked?.();
      await cancel();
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
        await cancel();
        return false;
      }
    }
    if (isQuit) {
      closingAllowed = true;
      try {
        await onConfirmClose?.();
        return true;
      } catch (err) {
        closingAllowed = false;
        onCloseBlocked?.(err);
        await cancel();
        return false;
      }
    }
    try {
      await onConfirmHideToTray?.();
      return true;
    } catch (err) {
      onCloseBlocked?.(err);
      await cancel();
      return false;
    }
  }

  function request(isQuit) {
    if (closePromise) return closePromise;
    closePromise = runTransition({ isQuit }).finally(() => {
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

  async function prepareForUpdate() {
    onFlushPrefs?.();
    if (hasConflict?.()) {
      return { ok: false, reason: "conflict" };
    }
    while (saveCoordinator.isDirty() || saveCoordinator.hasInFlight()) {
      const ok = await saveCoordinator.flushSave({ drainNewer: true });
      if (!ok || hasConflict?.()) {
        return { ok: false, reason: hasConflict?.() ? "conflict" : "save_failed" };
      }
    }
    return { ok: true, reason: null };
  }

  return {
    requestClose: () => request(true),
    requestHideToTray: () => request(false),
    prepareForUpdate,
    allowUpdateExit: () => {
      closingAllowed = true;
    },
    disallowUpdateExit: () => {
      closingAllowed = false;
    },
    handleBeforeUnload,
    isClosingAllowed: () => closingAllowed,
  };
}