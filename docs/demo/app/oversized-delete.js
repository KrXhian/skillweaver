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

import { BASE_ID_MISSING_SAVE_TOAST, isBaseIdMissingError } from "./block-base.js";

export const HISTORY_NOTE_CAP_BYTES = 4 * 1024 * 1024;
export const HISTORY_PACK_OVERHEAD_BYTES = 72; // 24 header + 4 frame len + 36 meta + 8 checksum
export const HISTORY_PRECHECK_OVERHEAD_BYTES = 68; // 24 header + 44 min record body (history.rs:2938)
export const HISTORY_EFFECTIVE_NOTE_CAP_BYTES = HISTORY_NOTE_CAP_BYTES - HISTORY_PACK_OVERHEAD_BYTES;
export const HISTORY_HARD_SKIP_NOTE_BYTES = HISTORY_NOTE_CAP_BYTES - HISTORY_PRECHECK_OVERHEAD_BYTES;

export function utf8ByteLength(str) {
  const s = String(str ?? "");
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function buildBackupRelPath(relPath, now = new Date()) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const slash = norm.lastIndexOf("/");
  const dir = slash === -1 ? "" : norm.slice(0, slash + 1);
  const fileName = slash === -1 ? norm : norm.slice(slash + 1);
  const stem = fileName.replace(/\.md$/i, "") || "note";
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}` +
    `-${pad(now.getUTCMilliseconds(), 3)}`;
  return `${dir}${stem}-backup-${stamp}.md`;
}

function defaultIsStale(snap, cur) {
  if (!snap || !cur) return true;
  if (cur.activatingVault || cur.hasConflict) return true;
  return (
    cur.vaultRoot !== snap.vaultRoot ||
    cur.relPath !== snap.relPath ||
    cur.rawMode !== snap.rawMode ||
    cur.docGen !== snap.docGen ||
    cur.docRevision !== snap.docRevision ||
    cur.saveEditRev !== snap.saveEditRev ||
    cur.expectedHash !== snap.expectedHash ||
    cur.targetKey !== snap.targetKey
  );
}

/**
 * Race-safe confirmation guard for oversized edits/deletions that exceed the
 * in-memory undo budget. Never uses forced saves, binds approval to the exact
 * reviewed revision and disk hash, discloses missing recovery honestly, and
 * optionally creates an atomic backup note before proceeding.
 */
export function createOversizedDeleteGuard({
  getSnapshot,
  isStale = defaultIsStale,
  checkNoteOnDisk,
  showConflictBanner,
  isDirtyOrInFlight,
  flushSaveChecked,
  getHistorySettings,
  serializeCurrentNote,
  createBackupNote,
  confirmModal,
  showToast,
  refreshAfterBackup = null,
  getCurrentNoteBytes = null,
}) {
  return async function confirmOversizedDelete({
    estimatedBytes,
    limitBytes,
    blockCount = 1,
    action = "delete",
    targetIds = null,
    noteBytes = null,
  } = {}) {
    const snap = {
      ...(getSnapshot?.() || {}),
      targetKey: Array.isArray(targetIds) ? targetIds.join("\0") : "",
    };

    if (snap.activatingVault) {
      return false;
    }
    if (snap.hasConflict) {
      showToast?.("Resolve the external disk conflict before deleting oversized content.", true);
      return false;
    }

    let historyEligible = false;
    let historySentence =
      "Version History recovery is not guaranteed (Version History status could not be checked), and autosave will overwrite the file on disk.";
    try {
      const cfg = await getHistorySettings?.();
      if (cfg && cfg.enabled === false) {
        historySentence =
          "No Version History recovery snapshot will be created (Version History is disabled for this folder), and autosave will overwrite the file on disk.";
      } else if (cfg && cfg.enabled === true) {
        let resolvedNoteBytes =
          typeof noteBytes === "number" && Number.isFinite(noteBytes) ? noteBytes : null;
        if (resolvedNoteBytes === null && typeof getCurrentNoteBytes === "function") {
          try {
            const measured = await getCurrentNoteBytes();
            if (typeof measured === "number" && Number.isFinite(measured)) {
              resolvedNoteBytes = measured;
            }
          } catch {
            resolvedNoteBytes = null;
          }
        }
        if (resolvedNoteBytes !== null) {
          const capBytes =
            typeof cfg.max_bytes_per_note === "number" &&
            Number.isFinite(cfg.max_bytes_per_note) &&
            cfg.max_bytes_per_note > 0
              ? cfg.max_bytes_per_note
              : HISTORY_NOTE_CAP_BYTES;
          const singleMax = Math.max(0, capBytes - HISTORY_PACK_OVERHEAD_BYTES);
          const hardSkip = Math.max(0, capBytes - HISTORY_PRECHECK_OVERHEAD_BYTES);
          if (resolvedNoteBytes > hardSkip) {
            historySentence =
              "No Version History recovery snapshot will be created (Version History skips snapshots over the 4 MiB per-note cap), and autosave will overwrite the file on disk.";
          } else if (resolvedNoteBytes <= singleMax) {
            historyEligible = true;
            historySentence =
              "Version History is enabled for this folder and this note is within the 4 MiB per-note cap, so a history snapshot may be available, though recovery is not guaranteed before autosave overwrites the file on disk. Save a backup copy for guaranteed recovery.";
          } else {
            historySentence =
              "Version History is enabled for this folder, but this note is right at the 4 MiB per-note cap (including pack metadata overhead), so a history snapshot may be skipped and recovery is not guaranteed before autosave overwrites the file on disk. Save a backup copy for guaranteed recovery.";
          }
        } else {
          historySentence =
            "Version History is enabled for this folder, though recovery is not guaranteed (snapshots over the 4 MiB per-note cap are skipped) before autosave will overwrite the file on disk.";
        }
      }
    } catch {
      historySentence =
        "Version History recovery is not guaranteed (Version History status could not be checked), and autosave will overwrite the file on disk.";
    }

    if (isStale(snap, { ...(getSnapshot?.() || {}), targetKey: snap.targetKey })) {
      showToast?.("Deletion cancelled because the note changed before confirmation.", true);
      return false;
    }

    const isReplace = action === "replace_text";
    const sizeMb = (Math.max(0, Number(estimatedBytes) || 0) / (1024 * 1024)).toFixed(1);
    const limitMb = (Math.max(1, Number(limitBytes) || 8 * 1024 * 1024) / (1024 * 1024)).toFixed(0);
    const target =
      action === "delete_text" || action === "cut_text" || isReplace
        ? "this selection"
        : blockCount === 1
          ? "this block"
          : `these ${blockCount} blocks`;

    const choice = await confirmModal?.({
      title: isReplace ? "Replace oversized content?" : "Delete oversized content?",
      description:
        `${isReplace ? "Replacing" : "Deleting"} ${target} (~${sizeMb} MiB) exceeds the ${limitMb} MiB in-memory undo limit. ` +
        `Ctrl+Z cannot undo this ${isReplace ? "replacement" : "deletion"} and prior undo history will be cleared. ` +
        historySentence,
      altLabel: snap.relPath
        ? isReplace
          ? "Save Backup & Replace"
          : "Save Backup & Delete"
        : "",
      confirmLabel: historyEligible
        ? isReplace
          ? "Replace Without Undo"
          : "Delete Without Undo"
        : isReplace
          ? "Replace Without Recovery"
          : "Delete Without Recovery",
      danger: true,
    });

    if (choice !== true && choice !== "alt") {
      return false;
    }

    const staleMsg = "Deletion cancelled because the note changed while the dialog was open.";
    const checkStale = () => {
      const cur = { ...(getSnapshot?.() || {}), targetKey: snap.targetKey };
      if (isStale(snap, cur)) {
        showToast?.(staleMsg, true);
        return true;
      }
      return false;
    };

    if (checkStale()) return false;

    const verifyDiskMatches = async () => {
      if (!snap.relPath) return true;
      let disk;
      try {
        disk = await checkNoteOnDisk?.(snap.relPath);
      } catch (err) {
        showToast?.(`Deletion cancelled: could not verify note on disk (${err}).`, true);
        return false;
      }
      if (checkStale()) return false;
      if (!disk?.exists) {
        showConflictBanner?.({
          kind: "deleted",
          relPath: snap.relPath,
          diskMd: null,
          diskBlocks: null,
          diskBacklinks: [],
          diskHash: "",
          mtimeMs: null,
        });
        showToast?.("Deletion cancelled: note was deleted on disk by another program.", true);
        return false;
      }
      if (snap.expectedHash && disk.disk_hash !== snap.expectedHash) {
        showConflictBanner?.({
          kind: "modified",
          relPath: snap.relPath,
          diskMd: disk.raw_md ?? "",
          diskBlocks: disk.blocks ?? [],
          diskBacklinks: disk.backlinks ?? [],
          diskHash: disk.disk_hash || "",
          mtimeMs: disk.mtime_ms ?? null,
        });
        showToast?.("Deletion cancelled: note was modified on disk by another program.", true);
        return false;
      }
      return true;
    };

    if (!(await verifyDiskMatches())) {
      return false;
    }

    if (isDirtyOrInFlight?.()) {
      let flushed = false;
      try {
        flushed = Boolean(await flushSaveChecked?.());
      } catch (err) {
        showToast?.(
          isBaseIdMissingError(err)
            ? BASE_ID_MISSING_SAVE_TOAST
            : `Deletion cancelled: pending save failed (${err}).`,
          true
        );
        return false;
      }
      if (!flushed) {
        return false;
      }
      const afterFlush = { ...(getSnapshot?.() || {}), targetKey: snap.targetKey };
      if (
        afterFlush.activatingVault ||
        afterFlush.hasConflict ||
        afterFlush.vaultRoot !== snap.vaultRoot ||
        afterFlush.relPath !== snap.relPath ||
        afterFlush.rawMode !== snap.rawMode ||
        afterFlush.docGen !== snap.docGen ||
        afterFlush.docRevision !== snap.docRevision
      ) {
        showToast?.(staleMsg, true);
        return false;
      }
      snap.expectedHash = afterFlush.expectedHash;
      snap.saveEditRev = afterFlush.saveEditRev;
    }

    if (choice === "alt" && snap.relPath) {
      let backupMd;
      try {
        backupMd = await serializeCurrentNote?.();
      } catch (err) {
        showToast?.(
          isBaseIdMissingError(err)
            ? BASE_ID_MISSING_SAVE_TOAST
            : `Backup failed: could not serialize note (${err}). Deletion cancelled.`,
          true
        );
        return false;
      }
      if (checkStale()) return false;

      let backupRes;
      try {
        const backupRelPath = buildBackupRelPath(snap.relPath);
        backupRes = await createBackupNote?.({
          relPath: backupRelPath,
          vaultRoot: snap.vaultRoot,
          content: String(backupMd ?? ""),
        });
      } catch (err) {
        showToast?.(`Backup failed (${err}). Deletion cancelled.`, true);
        return false;
      }
      if (!backupRes || backupRes.ok === false) {
        showToast?.("Backup could not be created. Deletion cancelled.", true);
        return false;
      }
      if (!(await verifyDiskMatches())) {
        return false;
      }
      try {
        await refreshAfterBackup?.();
      } catch {
        // Backup already succeeded on disk; tree refresh failure must not block or corrupt deletion.
      }
      const savedPath = backupRes.rel_path || backupRes.relPath || "backup note";
      showToast?.(`Backup saved to ${savedPath}`);
    }

    return true;
  };
}
