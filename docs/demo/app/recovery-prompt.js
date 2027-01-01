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
 * Presents crash-recovery drafts with separate Recover, Later, and confirmed Discard actions.
 * Dismissal (Later, Escape, or backdrop click) always keeps the draft on disk.
 */
export async function offerRecoveryDraftsWith({
  drafts,
  vaultRoot,
  isCurrentVault = () => true,
  modal,
  createNote,
  applyVaultSnapshot,
  openNote,
  clearDraft,
  showToast = () => {},
}) {
  const summary = { recovered: 0, discarded: 0, deferred: 0 };
  if (!vaultRoot || !Array.isArray(drafts) || !drafts.length) {
    return summary;
  }

  let recoverSeq = 0;
  for (const draft of drafts) {
    if (!isCurrentVault(vaultRoot)) return summary;
    const when = draft.saved_at_ms ? new Date(draft.saved_at_ms).toLocaleString() : "recently";
    const reasonLabel =
      draft.reason === "conflict" ? "an unresolved conflict" : "a failed save";
    const draftId = draft.draft_id || null;
    const choice = await modal.confirm({
      title: "Recover Unsaved Text?",
      description: `Unsaved edits for "${draft.rel_path}" were saved during ${reasonLabel} (${when}). Recover them into a new note?`,
      confirmLabel: "Recover as New Note",
      cancelLabel: "Later",
      altLabel: "Discard",
      altDanger: true,
      danger: false,
      focusCancel: false,
    });

    if (choice === true) {
      const stem = String(draft.rel_path || "Note").replace(/\.md$/i, "");
      const suffix = recoverSeq > 0 ? `-${recoverSeq}` : "";
      recoverSeq += 1;
      const backupRel = `${stem} (recovered ${Date.now().toString(36)}${suffix}).md`;
      try {
        const created = await createNote({
          relPath: backupRel,
          initialMd: draft.content,
          expectedVaultRoot: vaultRoot,
        });
        if (!created || !created.rel_path) {
          throw new Error("Recovery note could not be verified after creation");
        }
        await applyVaultSnapshot?.(created.vault, false);
        await openNote?.(created.rel_path);
        await clearDraft({ vaultRoot, relPath: draft.rel_path, draftId }).catch(() => {});
        summary.recovered += 1;
        showToast(`Recovered unsaved text to "${created.rel_path}"`);
      } catch (err) {
        summary.deferred += 1;
        showToast(`Recovery failed (draft kept): ${err}`, true);
      }
      continue;
    }

    if (choice === "alt") {
      const discardConfirmed = await modal.confirm({
        title: "Discard Unsaved Draft?",
        description: `Permanently delete the unsaved recovery draft for "${draft.rel_path}"? This cannot be undone.`,
        confirmLabel: "Discard Permanently",
        cancelLabel: "Keep Draft",
        danger: true,
        focusCancel: true,
      });
      if (discardConfirmed === true) {
        try {
          await clearDraft({ vaultRoot, relPath: draft.rel_path, draftId });
          summary.discarded += 1;
          showToast(`Discarded unsaved draft for "${draft.rel_path}"`);
        } catch (err) {
          summary.deferred += 1;
          showToast(`Could not discard draft: ${err}`, true);
        }
      } else {
        summary.deferred += 1;
      }
      continue;
    }

    // Later, Escape, or backdrop click: keep draft untouched for future restarts.
    summary.deferred += 1;
  }

  return summary;
}

export async function offerRecoveryDraftsForVault(vaultRoot, deps) {
  if (!vaultRoot) return null;
  const drafts = await deps.invoke("list_recovery_drafts", { vaultRoot });
  if (!Array.isArray(drafts) || !drafts.length) return null;
  return offerRecoveryDraftsWith({
    drafts,
    vaultRoot,
    isCurrentVault: deps.isCurrentVault,
    modal: deps.modal,
    createNote: (args) => deps.invoke("create_note", args),
    applyVaultSnapshot: deps.applyVaultSnapshot,
    openNote: deps.openNote,
    clearDraft: (args) => deps.invoke("clear_recovery_draft", args),
    showToast: deps.showToast,
  });
}

export function createRecoveryDraftPrompter(deps) {
  return (vaultRoot) => offerRecoveryDraftsForVault(vaultRoot, deps);
}
