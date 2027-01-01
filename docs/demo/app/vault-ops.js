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


import { IMAGE_ASSET_EXT_RE } from "./assets.js";
import { clearLoadedBase } from "./block-base.js";

/**
 * Note/folder CRUD, rename, duplicate, move, delete, and link-navigation handlers.
 */
export function createVaultOpsHandlers(ctx) {
  function currentVaultRoot() {
    return ctx.state.vault?.root_path || null;
  }

  function assertSameVault(expectedVaultRoot) {
    if (!expectedVaultRoot || currentVaultRoot() !== expectedVaultRoot) {
      throw new Error("Active folder changed before operation completed");
    }
  }

  async function promptCreateNote(folderRel = "", templateFileName = null) {
    if (ctx.state.activatingVault) return;
    if (!ctx.state.vault) {
      ctx.showToast("Open a folder first", true);
      return;
    }
    if (ctx.state.externalConflict) {
      ctx.showToast("Resolve the disk conflict first", true);
      return;
    }
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot) return;
    const prefix = folderRel ? `${folderRel}/` : "";
    const tplLabel = templateFileName
      ? ` using template "${templateFileName.replace(/\.md$/i, "")}"`
      : "";
    const input = await ctx.modal.prompt({
      title: "New note",
      description: `${folderRel ? `Inside "${folderRel}"` : "Name your note"}${tplLabel}`,
      defaultValue: "",
      placeholder: "e.g. meeting-notes",
      confirmLabel: "Create",
      fieldLabel: "Note name",
    });
    if (!input || !input.trim() || ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) {
      return;
    }

    const clean = input.trim().replace(/^[\\/]+/, "");
    const relPath = clean.includes("/") || !prefix ? clean : `${prefix}${clean}`;

    try {
      assertSameVault(targetVaultRoot);
      const saved = await ctx.flushSave();
      if (!saved) return;
      assertSameVault(targetVaultRoot);
      const res =
        !clean.includes("/")
          ? await ctx.invoke("create_note_from_template", {
              folderRel: folderRel || "",
              noteName: clean,
              templateFileName: templateFileName || null,
              expectedVaultRoot: targetVaultRoot,
            })
          : await ctx.invoke("create_note", {
              relPath,
              expectedVaultRoot: targetVaultRoot,
            });
      assertSameVault(targetVaultRoot);
      ctx.state.currentFolderView = null;
      await ctx.applyVaultSnapshot(res.vault, false);
      if (currentVaultRoot() !== targetVaultRoot) return;
      await ctx.openNote(res.rel_path);
      if (currentVaultRoot() === targetVaultRoot) {
        const warnParts = [];
        if (res.sidecar_error) warnParts.push(`block anchor sync failed (${res.sidecar_error})`);
        if (res.publish_warning) warnParts.push(res.publish_warning);
        if (warnParts.length) {
          ctx.showToast(`Note created with warning: ${warnParts.join("; ")}`, true);
        }
        ctx.editor.focusBottomOrCreate();
      }
    } catch (err) {
      ctx.showToast(`Could not create note: ${err}`, true);
    }
  }

  async function createPageFromAutocomplete(name) {
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot || ctx.state.activatingVault) return null;
    const clean = name.trim().replace(/^[\\/]+/, "");
    if (!clean) return null;
    try {
      const res = await ctx.invoke("create_note", {
        relPath: clean,
        expectedVaultRoot: targetVaultRoot,
      });
      if (currentVaultRoot() !== targetVaultRoot) return null;
      await ctx.applyVaultSnapshot(res.vault, false);
      if (currentVaultRoot() !== targetVaultRoot) return null;
      const warnParts = [];
      if (res.sidecar_error) warnParts.push(`block anchor sync failed (${res.sidecar_error})`);
      if (res.publish_warning) warnParts.push(res.publish_warning);
      if (warnParts.length) {
        ctx.showToast(`Page created with warning: ${warnParts.join("; ")}`, true);
      }
      return res.rel_path;
    } catch (err) {
      ctx.showToast(`Could not create page: ${err}`, true);
      return null;
    }
  }

  async function promptCreateFolder(parentRel = "") {
    if (ctx.state.activatingVault) return;
    if (!ctx.state.vault) {
      ctx.showToast("Open a folder first", true);
      return;
    }
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot) return;
    const input = await ctx.modal.prompt({
      title: "New Folder",
      description: parentRel ? `Inside "${parentRel}"` : "Name your folder",
      defaultValue: "",
      placeholder: "e.g. projects",
      confirmLabel: "Create",
      fieldLabel: "Folder name",
    });
    if (!input || !input.trim() || ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) {
      return;
    }

    const clean = input.trim().replace(/^[\\/]+/, "");
    const relPath = parentRel && !clean.includes("/") ? `${parentRel}/${clean}` : clean;

    try {
      assertSameVault(targetVaultRoot);
      const snap = await ctx.invoke("create_folder", {
        relPath,
        expectedVaultRoot: targetVaultRoot,
      });
      assertSameVault(targetVaultRoot);
      await ctx.applyVaultSnapshot(snap, false);
      if (currentVaultRoot() === targetVaultRoot && ctx.state.currentFolderView !== null) {
        await ctx.refreshCurrentFolderView();
      }
    } catch (err) {
      ctx.showToast(`Could not create folder: ${err}`, true);
    }
  }

  async function promptRenameEntry(node) {
    if (ctx.state.activatingVault) return;
    if (ctx.state.externalConflict) {
      ctx.showToast("Resolve the disk conflict before renaming", true);
      return;
    }
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot) return;
    const isDir = node.is_dir;
    const isAsset = !isDir && !/\.md$/i.test(node.rel_path);
    const assetsRootLabel = ctx.state.vault?.assets_dir || "_assets";
    const normalizedRel = node.rel_path.replace(/\\/g, "/");
    const lastSlash = normalizedRel.lastIndexOf("/");
    const parentDir = lastSlash >= 0 ? normalizedRel.slice(0, lastSlash) : "";
    const baseSegment = lastSlash >= 0 ? normalizedRel.slice(lastSlash + 1) : normalizedRel;
    const currentName = isDir || isAsset ? baseSegment : baseSegment.replace(/\.md$/i, "");
    const input = await ctx.modal.prompt({
      title: isDir ? "Rename Folder" : isAsset ? "Rename Asset" : "Rename Note",
      description: isAsset
        ? `Updates the filename on disk inside ${assetsRootLabel}/.`
        : "Links across other markdown files update automatically.",
      defaultValue: currentName,
      confirmLabel: "Rename",
      fieldLabel: isDir ? "Folder name" : isAsset ? "Asset name" : "Note name",
    });
    if (ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) return;
    const trimmed = (input || "").trim();
    if (!trimmed) return;
    const nextName = isDir || isAsset ? trimmed : trimmed.replace(/\.md$/i, "").trim();
    if (!nextName || nextName === currentName) return;
    if (/[\\/]/.test(nextName)) {
      ctx.showToast("Name cannot contain / or \\. Drag in the sidebar to move between folders", true);
      return;
    }
    const newRel = parentDir ? `${parentDir}/${nextName}` : nextName;

    try {
      assertSameVault(targetVaultRoot);
      const saved = await ctx.flushSave();
      if (!saved) return;
      assertSameVault(targetVaultRoot);
      const oldFoldKey = ctx.foldKey(node.rel_path);
      const res = await ctx.invoke("rename_entry", {
        oldRel: node.rel_path,
        newRel,
        expectedVaultRoot: targetVaultRoot,
      });
      if (currentVaultRoot() !== targetVaultRoot) return;

      if (ctx.state.prefs.collapsed_headings[oldFoldKey]) {
        ctx.state.prefs.collapsed_headings[ctx.foldKey(res.new_rel)] =
          ctx.state.prefs.collapsed_headings[oldFoldKey];
        delete ctx.state.prefs.collapsed_headings[oldFoldKey];
        ctx.persistPrefs();
      }

      if (isDir && ctx.state.currentFolderView !== null) {
        if (ctx.state.currentFolderView === normalizedRel) {
          ctx.state.currentFolderView = res.new_rel;
        } else if (ctx.state.currentFolderView.startsWith(`${normalizedRel}/`)) {
          ctx.state.currentFolderView = `${res.new_rel}${ctx.state.currentFolderView.slice(normalizedRel.length)}`;
        }
        ctx.sidebar.setActiveFolder(ctx.state.currentFolderView);
      }

      if (isAsset) {
        ctx.assets.invalidateAssetEntry(node.name, node.rel_path);
      }

      const wasCurrent = ctx.state.currentFile === node.rel_path;
      const childPrefix = isDir ? `${normalizedRel}/` : null;
      const renamedActiveChild =
        childPrefix && ctx.state.currentFile && ctx.state.currentFile.startsWith(childPrefix)
          ? `${res.new_rel}${ctx.state.currentFile.slice(normalizedRel.length)}`
          : null;
      await ctx.applyVaultSnapshot(res.vault, false);
      if (currentVaultRoot() !== targetVaultRoot) return;
      ctx.onHistoryInvalidate?.("Note or folder renamed");
      if (Array.isArray(res.warnings) && res.warnings.length) {
        ctx.showToast(`Renamed with warning: ${res.warnings.join("; ")}`, true);
      }
      if (wasCurrent) {
        await ctx.openNote(res.new_rel);
      } else if (renamedActiveChild) {
        await ctx.openNote(renamedActiveChild);
      } else if (!isAsset && ctx.state.currentFile) {
        await ctx.openNote(ctx.state.currentFile);
      }
    } catch (err) {
      ctx.showToast(`Rename failed: ${err}`, true);
    }
  }

  function absoluteVaultPath(relPath) {
    const root = String(ctx.state.vault?.root_path || "").replace(/[\\/]+$/, "");
    const rel = String(relPath || "")
      .replace(/[\\/]+/g, "\\")
      .replace(/^\\/, "");
    if (!root) return rel;
    if (!rel) return root;
    return `${root}\\${rel}`;
  }

  async function copyEntryPath(node) {
    const full = absoluteVaultPath(node.rel_path);
    try {
      await navigator.clipboard.writeText(full);
      ctx.showToast(`Copied path ${full}`);
    } catch {
      ctx.showToast(full);
    }
  }

  function clipboardName(stem, index) {
    return index === 0 ? `${stem} copy` : `${stem} copy ${index + 1}`;
  }

  async function noteRelIsFree(relPath) {
    const disk = await ctx.invoke("check_note_on_disk", { relPath });
    return !disk?.exists;
  }

  async function duplicateNoteFile(sourceRel, destRel, expectedVaultRoot = currentVaultRoot()) {
    const targetVaultRoot = expectedVaultRoot ?? currentVaultRoot();
    assertSameVault(targetVaultRoot);
    const disk = await ctx.invoke("check_note_on_disk", { relPath: sourceRel });
    assertSameVault(targetVaultRoot);
    if (!disk?.exists) throw new Error(`Note not found: ${sourceRel}`);
    const created = await ctx.invoke("create_note", {
      relPath: destRel,
      initialMd: disk.raw_md || "",
      expectedVaultRoot: targetVaultRoot,
    });
    assertSameVault(targetVaultRoot);
    return {
      relPath: created.rel_path,
      sidecarError: created.sidecar_error || null,
      publishWarning: created.publish_warning || null,
    };
  }

  async function collectFolderCopyEntries(rootDirRel, targetVaultRoot) {
    const subdirs = [];
    const files = [];
    const queue = [rootDirRel];
    while (queue.length > 0) {
      const dirRel = queue.shift();
      const children = await ctx.invoke("list_dir_children", { relDir: dirRel });
      assertSameVault(targetVaultRoot);
      for (const child of children || []) {
        if (child.is_dir) {
          subdirs.push(child.rel_path);
          queue.push(child.rel_path);
        } else if (/\.md$/i.test(child.rel_path)) {
          files.push(child);
        }
      }
    }
    return { subdirs, files };
  }

  async function duplicateEntryInto(clip, targetFolder) {
    if (ctx.state.activatingVault) return;
    const targetVaultRoot = currentVaultRoot();
    assertSameVault(targetVaultRoot);
    const saved = await ctx.flushSave();
    if (!saved) return;
    assertSameVault(targetVaultRoot);
    if (!clip.is_dir && !/\.md$/i.test(clip.rel_path)) {
      ctx.showToast("Copy is available for notes and folders. Cut still moves other files.", true);
      return;
    }
    if (clip.is_dir) {
      const { subdirs, files } = await collectFolderCopyEntries(clip.rel_path, targetVaultRoot);
      const stem = clip.name;
      let destFolder = null;
      for (let i = 0; i < 100; i++) {
        const name = clipboardName(stem, i);
        const rel = targetFolder ? `${targetFolder}/${name}` : name;
        try {
          await ctx.invoke("create_folder", {
            relPath: rel,
            expectedVaultRoot: targetVaultRoot,
          });
          assertSameVault(targetVaultRoot);
          destFolder = rel;
          break;
        } catch (err) {
          assertSameVault(targetVaultRoot);
          if (!String(err).includes("already exists")) throw err;
        }
      }
      if (!destFolder) throw new Error("Could not find a free folder name");
      const prefix = `${clip.rel_path}/`;
      for (const dirRel of subdirs) {
        if (!dirRel.startsWith(prefix)) continue;
        const rest = dirRel.slice(prefix.length);
        try {
          await ctx.invoke("create_folder", {
            relPath: `${destFolder}/${rest}`,
            expectedVaultRoot: targetVaultRoot,
          });
        } catch (err) {
          if (!String(err).includes("already exists")) throw err;
        }
        assertSameVault(targetVaultRoot);
      }
      const copyWarnings = [];
      for (const file of files) {
        if (!file.rel_path.startsWith(prefix)) continue;
        const rest = file.rel_path.slice(prefix.length);
        const copied = await duplicateNoteFile(
          file.rel_path,
          `${destFolder}/${rest}`,
          targetVaultRoot
        );
        if (copied.sidecarError) {
          copyWarnings.push(`${copied.relPath}: ${copied.sidecarError}`);
        }
        if (copied.publishWarning) {
          copyWarnings.push(`${copied.relPath}: ${copied.publishWarning}`);
        }
        assertSameVault(targetVaultRoot);
      }
      const snapshot = await ctx.invoke("refresh_vault");
      assertSameVault(targetVaultRoot);
      await ctx.applyVaultSnapshot(snapshot, false);
      if (copyWarnings.length > 0) {
        ctx.showToast(
          `Copied folder to "${destFolder}", with ${copyWarnings.length} warning(s): ${copyWarnings.join("; ")}`,
          true
        );
      } else {
        ctx.showToast(`Copied folder to "${destFolder}"`);
      }
      return;
    }

    const stem = clip.name.replace(/\.md$/i, "");
    let destRel = null;
    for (let i = 0; i < 100; i++) {
      const name = clipboardName(stem, i);
      const rel = targetFolder ? `${targetFolder}/${name}.md` : `${name}.md`;
      const isFree = await noteRelIsFree(rel);
      assertSameVault(targetVaultRoot);
      if (isFree) {
        destRel = rel;
        break;
      }
    }
    if (!destRel) throw new Error("Could not find a free note name");
    const copied = await duplicateNoteFile(clip.rel_path, destRel, targetVaultRoot);
    assertSameVault(targetVaultRoot);
    const snapshot = await ctx.invoke("refresh_vault");
    assertSameVault(targetVaultRoot);
    await ctx.applyVaultSnapshot(snapshot, false);
    const copyWarnings = [];
    if (copied.sidecarError) {
      copyWarnings.push(`block anchor sync failed: ${copied.sidecarError}`);
    }
    if (copied.publishWarning) {
      copyWarnings.push(copied.publishWarning);
    }
    if (copyWarnings.length) {
      ctx.showToast(
        `Copied note to "${copied.relPath}", but ${copyWarnings.join("; ")}`,
        true
      );
    } else {
      ctx.showToast(`Copied note to "${copied.relPath}"`);
    }
  }

  async function pasteEntryInto(folderNode) {
    const clip = ctx.sidebar.entryClipboard;
    if (!clip) {
      ctx.showToast("Nothing to paste", true);
      return;
    }
    if (
      clip.is_dir &&
      (folderNode.rel_path === clip.rel_path || folderNode.rel_path.startsWith(`${clip.rel_path}/`))
    ) {
      ctx.showToast("Cannot paste a folder into itself", true);
      return;
    }
    try {
      if (clip.mode === "cut") {
        await handleMoveEntry(
          { rel_path: clip.rel_path, name: clip.name, is_dir: clip.is_dir },
          folderNode.rel_path
        );
        ctx.sidebar.entryClipboard = null;
        return;
      }
      await duplicateEntryInto(clip, folderNode.rel_path);
    } catch (err) {
      ctx.showToast(`Paste failed: ${err}`, true);
    }
  }

  async function handleMoveEntry(node, targetFolder) {
    if (ctx.state.activatingVault) return;
    if (ctx.state.externalConflict) {
      ctx.showToast("Resolve the disk conflict before moving entries", true);
      return;
    }
    const baseName = node.name;
    const newRel = targetFolder ? `${targetFolder}/${baseName}` : baseName;
    if (newRel === node.rel_path) return;

    try {
      const targetVaultRoot = currentVaultRoot();
      assertSameVault(targetVaultRoot);
      const saved = await ctx.flushSave();
      if (!saved) return;
      assertSameVault(targetVaultRoot);
      const res = await ctx.invoke("rename_entry", {
        oldRel: node.rel_path,
        newRel,
        expectedVaultRoot: targetVaultRoot,
      });
      if (currentVaultRoot() !== targetVaultRoot) return;

      // Migrate persisted collapsed header indices for moved file or files inside moved folder
      let prefsChanged = false;
      if (!node.is_dir) {
        const oldKey = ctx.foldKey(node.rel_path);
        if (ctx.state.prefs.collapsed_headings[oldKey]) {
          ctx.state.prefs.collapsed_headings[ctx.foldKey(res.new_rel)] =
            ctx.state.prefs.collapsed_headings[oldKey];
          delete ctx.state.prefs.collapsed_headings[oldKey];
          prefsChanged = true;
        }
      } else {
        const oldPrefix = `${ctx.state.vault?.root_path || ""}::${node.rel_path}/`;
        const newPrefix = `${ctx.state.vault?.root_path || ""}::${res.new_rel}/`;
        for (const k of Object.keys(ctx.state.prefs.collapsed_headings)) {
          if (k.startsWith(oldPrefix)) {
            const rest = k.slice(oldPrefix.length);
            ctx.state.prefs.collapsed_headings[`${newPrefix}${rest}`] =
              ctx.state.prefs.collapsed_headings[k];
            delete ctx.state.prefs.collapsed_headings[k];
            prefsChanged = true;
          }
        }
      }
      if (prefsChanged) ctx.persistPrefs();

      if (node.is_dir && ctx.state.currentFolderView !== null) {
        if (ctx.state.currentFolderView === node.rel_path) {
          ctx.state.currentFolderView = res.new_rel;
        } else if (ctx.state.currentFolderView.startsWith(`${node.rel_path}/`)) {
          ctx.state.currentFolderView = `${res.new_rel}/${ctx.state.currentFolderView.slice(node.rel_path.length + 1)}`;
        }
        ctx.sidebar.setActiveFolder(ctx.state.currentFolderView);
      }

      let nextCurrent = ctx.state.currentFile;
      if (ctx.state.currentFile === node.rel_path) {
        nextCurrent = res.new_rel;
      } else if (node.is_dir && ctx.state.currentFile?.startsWith(`${node.rel_path}/`)) {
        nextCurrent = `${res.new_rel}/${ctx.state.currentFile.slice(node.rel_path.length + 1)}`;
      }

      await ctx.applyVaultSnapshot(res.vault, false);
      if (currentVaultRoot() !== targetVaultRoot) return;
      ctx.onHistoryInvalidate?.("Note or folder moved");
      if (nextCurrent) {
        await ctx.openNote(nextCurrent);
      }
      if (Array.isArray(res.warnings) && res.warnings.length) {
        ctx.showToast(`Moved with warning: ${res.warnings.join("; ")}`, true);
      } else {
        ctx.showToast(`Moved to "${targetFolder || "root"}"`);
      }
    } catch (err) {
      ctx.showToast(`Move failed: ${err}`, true);
    }
  }

  async function promptDeleteEntry(node) {
    if (ctx.state.activatingVault) return;
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot) return;
    const isAsset = !node.is_dir && IMAGE_ASSET_EXT_RE.test(node.rel_path);
    const displayName =
      !node.is_dir && !isAsset ? String(node.name || node.rel_path).replace(/\.md$/i, "") : node.name || node.rel_path;
    let description;
    if (node.is_dir) {
      let noteCount = 0;
      try {
        noteCount = Number(await ctx.invoke("count_folder_notes", { relPath: node.rel_path })) || 0;
      } catch {
        const prefix = `${node.rel_path}/`;
        noteCount = (ctx.state.vault?.pages || []).filter((p) =>
          String(p.rel_path || "").startsWith(prefix)
        ).length;
      }
      const countText =
        noteCount === 1 ? "1 note inside" : `${noteCount} notes inside`;
      description = `Move folder "${node.rel_path}" (${countText}) to Deleted Notes? You can restore it later.`;
    } else {
      description = `Move "${node.rel_path}" to Deleted Notes? You can restore it later.`;
    }
    const confirmed = await ctx.modal.confirm({
      title: `Delete ${node.is_dir ? "Folder" : isAsset ? "Asset" : "Note"}?`,
      description,
      confirmLabel: "Delete",
      danger: true,
      focusCancel: true,
    });
    if (!confirmed || ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) {
      return;
    }

    try {
      assertSameVault(targetVaultRoot);
      let snap;
      try {
        snap = await ctx.invoke("delete_entry", {
          relPath: node.rel_path,
          expectedVaultRoot: targetVaultRoot,
        });
      } catch (err) {
        const errMsg = String(err || "");
        if (!errMsg.includes("DELETE_MISSING_HISTORY:")) {
          throw err;
        }
        const detail = errMsg.replace(/^.*DELETE_MISSING_HISTORY:\s*/i, "");
        const proceed = await ctx.modal.confirm({
          title: "Delete Without Recovery Copy?",
          description: `${detail} Delete "${node.rel_path}" anyway?`,
          confirmLabel: "Delete Permanently",
          danger: true,
          focusCancel: true,
        });
        if (!proceed || ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) {
          return;
        }
        assertSameVault(targetVaultRoot);
        snap = await ctx.invoke("delete_entry", {
          relPath: node.rel_path,
          expectedVaultRoot: targetVaultRoot,
          allowMissingHistory: true,
        });
      }
      if (currentVaultRoot() !== targetVaultRoot) return;
      if (isAsset) {
        ctx.assets.invalidateAssetEntry(node.name, node.rel_path);
      } else if (
        node.is_dir &&
        (node.name.toLowerCase() === "assets" ||
          node.name.toLowerCase() === String(ctx.state.vault?.assets_dir || "_assets").toLowerCase())
      ) {
        ctx.assets.imageCacheClear();
        ctx.assets.closeAssetPreview();
      }
      const deletingCurrent =
        ctx.state.currentFile === node.rel_path ||
        (node.is_dir && ctx.state.currentFile?.startsWith(`${node.rel_path}/`));

      if (deletingCurrent) {
        ctx.clearConflictBanner();
        ctx.invalidateNav?.();
        ctx.state.currentFile = null;
        ctx.resetDirty?.();
        ctx.state.lastKnownDiskHash = null;
        ctx.state.lastKnownMtimeMs = null;
        ctx.state.lastKnownDiskMd = null;
        clearLoadedBase(ctx.state);
        if (ctx.rawEditor) ctx.rawEditor.setValue("");
        else if (ctx.el?.rawTextarea) ctx.el.rawTextarea.value = "";
      }

      if (
        node.is_dir &&
        ctx.state.currentFolderView !== null &&
        (ctx.state.currentFolderView === node.rel_path ||
          ctx.state.currentFolderView.startsWith(`${node.rel_path}/`))
      ) {
        ctx.state.currentFolderView = null;
        ctx.sidebar.setActiveFolder(null);
      }

      const deleteWarnings = Array.isArray(snap?.warnings) ? snap.warnings : [];
      const trashId = snap?.trash_id || null;
      const snapshotPayload = snap?.vault ?? snap;
      ctx.onHistoryInvalidate?.("Note or folder deleted");
      await ctx.applyVaultSnapshot(snapshotPayload, false);
      ctx.updateViewVisibility();
      if (deleteWarnings.length) {
        ctx.showToast(`Deleted with warning: ${deleteWarnings.join("; ")}`, true);
      } else if (trashId) {
        ctx.showToast(`${displayName} deleted`, false, {
          actionLabel: "Undo",
          durationMs: 7000,
          onAction: async () => {
            if (currentVaultRoot() !== targetVaultRoot) return;
            const restored = await ctx.invoke("restore_trashed_entry", {
              trashId,
              expectedVaultRoot: targetVaultRoot,
            });
            if (currentVaultRoot() !== targetVaultRoot) return;
            await ctx.applyVaultSnapshot(restored.vault, false);
            if (!restored.is_dir && /\.md$/i.test(restored.restored_rel)) {
              await ctx.openNote(restored.restored_rel);
            }
            ctx.updateViewVisibility();
            ctx.showToast(`Restored ${restored.restored_rel}`);
          },
        });
      } else {
        ctx.showToast(`${displayName} deleted`);
      }
    } catch (err) {
      ctx.showToast(`Delete failed: ${err}`, true);
    }
  }

  async function copyBlockLink(bid) {
    if (!ctx.state.currentFile || !bid) return;
    const pageTarget = ctx.state.currentFile.replace(/\.md$/i, "");
    const wikilink = `[[${pageTarget}#^${bid}]]`;
    try {
      await navigator.clipboard.writeText(wikilink);
      ctx.markDirty?.();
      await ctx.flushSave();
      ctx.showToast(`Copied block link ${wikilink}`);
    } catch {
      ctx.showToast(`Block link: ${wikilink}`);
    }
  }

  async function handleOpenLink(target) {
    if (!ctx.state.vault || ctx.state.activatingVault) return;
    const targetVaultRoot = currentVaultRoot();
    if (!targetVaultRoot) return;
    const hashIdx = target.indexOf("#");
    const pagePart = hashIdx === -1 ? target.trim() : target.slice(0, hashIdx).trim();
    const anchorPart = hashIdx === -1 ? "" : target.slice(hashIdx + 1).trim();

    if (!pagePart && anchorPart && ctx.state.currentFile) {
      if (!ctx.editor.scrollToAnchor(anchorPart) && anchorPart.startsWith("^")) {
        try {
          const res = await ctx.invoke("resolve_block_reference", {
            currentRel: ctx.state.currentFile,
            targetRef: `${ctx.state.currentFile}#${anchorPart}`,
          });
          if (currentVaultRoot() !== targetVaultRoot) return;
          if (typeof res?.block_index === "number") {
            ctx.editor.scrollToBlockIndex(res.block_index);
          }
        } catch {
          // Ignore unresolved sidecar block anchor
        }
      }
      return;
    }

    try {
      const resolved = await ctx.invoke("resolve_link", {
        currentRel: ctx.state.currentFile,
        target: pagePart || target,
      });
      if (currentVaultRoot() !== targetVaultRoot || ctx.state.activatingVault) return;
      if (resolved) {
        await ctx.openNote(resolved);
        if (currentVaultRoot() !== targetVaultRoot) return;
        if (anchorPart) {
          if (!ctx.editor.scrollToAnchor(anchorPart) && anchorPart.startsWith("^")) {
            try {
              const res = await ctx.invoke("resolve_block_reference", {
                currentRel: ctx.state.currentFile,
                targetRef: `${resolved}#${anchorPart}`,
              });
              if (currentVaultRoot() !== targetVaultRoot) return;
              if (typeof res?.block_index === "number") {
                ctx.editor.scrollToBlockIndex(res.block_index);
              }
            } catch {
              // Ignore unresolved sidecar block anchor
            }
          }
        }
        return;
      }

      const cleanTarget = pagePart || target.split("#")[0].trim();
      const confirmed = await ctx.modal.confirm({
        title: "Create Linked Page?",
        description: `"${cleanTarget}.md" does not exist yet in this folder. Create and open it?`,
        confirmLabel: "Create Note",
        danger: false,
      });
      if (!confirmed || ctx.state.activatingVault || currentVaultRoot() !== targetVaultRoot) {
        return;
      }

      if (ctx.state.externalConflict) {
        ctx.showToast("Resolve the disk conflict before creating a linked note", true);
        return;
      }
      assertSameVault(targetVaultRoot);
      const saved = await ctx.flushSave();
      if (!saved) return;
      assertSameVault(targetVaultRoot);
      const res = await ctx.invoke("create_note", {
        relPath: cleanTarget,
        expectedVaultRoot: targetVaultRoot,
      });
      assertSameVault(targetVaultRoot);
      await ctx.applyVaultSnapshot(res.vault, false);
      if (currentVaultRoot() !== targetVaultRoot) return;
      await ctx.openNote(res.rel_path);
      if (currentVaultRoot() === targetVaultRoot) {
        const linkWarnings = [];
        if (res.sidecar_error) linkWarnings.push(`block anchor sync failed (${res.sidecar_error})`);
        if (res.publish_warning) linkWarnings.push(res.publish_warning);
        if (linkWarnings.length) {
          ctx.showToast(`Note created with warning: ${linkWarnings.join("; ")}`, true);
        }
        ctx.editor.focusBottomOrCreate();
      }
    } catch (err) {
      ctx.showToast(`Failed to open link: ${err}`, true);
    }
  }

  return {
    promptCreateNote,
    createPageFromAutocomplete,
    promptCreateFolder,
    promptRenameEntry,
    absoluteVaultPath,
    copyEntryPath,
    clipboardName,
    noteRelIsFree,
    duplicateNoteFile,
    duplicateEntryInto,
    pasteEntryInto,
    handleMoveEntry,
    promptDeleteEntry,
    copyBlockLink,
    handleOpenLink,
  };
}
