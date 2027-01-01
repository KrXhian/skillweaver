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

import { clearLoadedBase } from "./block-base.js";

const FOLDER_ICON_SVG =
  '<svg class="workspace-item-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M1.5 3.5h4.2l1.4 1.5h7.4v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z"/></svg>';

const OPEN_FOLDER_ICON_SVG =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M1.5 4h4l1.3 1.3h7.7v7.2H1.5z"/><path d="M8 7v3.5M6.2 8.7L8 7l1.8 1.7"/></svg>';

function isWindowsStylePath(s) {
  return /^[a-zA-Z]:/.test(s) || s.startsWith("\\\\");
}

/**
 * Strips Windows extended-length prefixes and trims redundant trailing separators
 * while preserving drive or filesystem roots (e.g. `C:\` or `/`).
 */
export function normalizeWorkspacePath(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.startsWith("\\\\?\\UNC\\")) {
    s = `\\\\${s.slice(8)}`;
  } else if (s.startsWith("\\\\?\\")) {
    s = s.slice(4);
  }
  if (/^[a-zA-Z]:[\\/]?$/.test(s)) {
    return `${s[0]}:\\`;
  }
  while (s.length > 1 && (s.endsWith("/") || s.endsWith("\\"))) {
    if (/^[a-zA-Z]:[\\/]$/.test(s)) break;
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * Canonical deduplication key matching Rust `prefs::workspace_key`.
 */
export function workspaceKey(raw) {
  const cleaned = normalizeWorkspacePath(raw);
  if (!cleaned) return "";
  if (isWindowsStylePath(cleaned)) {
    let s = cleaned.replace(/\//g, "\\");
    if (/^[a-zA-Z]:$/.test(s)) {
      s = `${s}\\`;
    }
    return s.toLowerCase();
  }
  return cleaned;
}

/**
 * Returns the short display name (basename) for a workspace folder path.
 */
export function workspaceDisplayName(raw) {
  const cleaned = normalizeWorkspacePath(raw);
  if (!cleaned) return "";
  if (/^[a-zA-Z]:\\?$/.test(cleaned) || cleaned === "/") {
    return cleaned;
  }
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : cleaned;
}

function workspaceParentHint(raw) {
  const cleaned = normalizeWorkspacePath(raw);
  if (!cleaned) return "";
  const sep = isWindowsStylePath(cleaned) ? "\\" : "/";
  const parts = cleaned.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 1) return "";
  return parts.slice(Math.max(0, parts.length - 3), parts.length - 1).join(sep);
}

/**
 * Deduplicates saved workspace paths, marks the active one, and computes parent
 * directory hints whenever two entries share the same display name.
 */
export function formatWorkspaceEntries(workspaces, activePath = "") {
  const activeKey = workspaceKey(activePath);
  const seen = new Set();
  const entries = [];

  const pushPath = (raw) => {
    const cleaned = normalizeWorkspacePath(raw);
    const key = workspaceKey(cleaned);
    if (!key || seen.has(key)) return;
    seen.add(key);
    entries.push({
      path: cleaned,
      key,
      name: workspaceDisplayName(cleaned),
      parentHint: "",
      isActive: Boolean(activeKey && key === activeKey),
    });
  };

  for (const raw of Array.isArray(workspaces) ? workspaces : []) {
    pushPath(raw);
  }
  if (activeKey && !seen.has(activeKey)) {
    entries.unshift({
      path: normalizeWorkspacePath(activePath),
      key: activeKey,
      name: workspaceDisplayName(activePath),
      parentHint: "",
      isActive: true,
    });
  }

  const nameCounts = new Map();
  for (const e of entries) {
    const nk = e.name.toLowerCase();
    nameCounts.set(nk, (nameCounts.get(nk) || 0) + 1);
  }
  for (const e of entries) {
    if ((nameCounts.get(e.name.toLowerCase()) || 0) > 1) {
      e.parentHint = workspaceParentHint(e.path);
    }
  }
  return entries;
}

/**
 * Popover switcher for saved/recent workspace folders anchored under the sidebar vault button.
 */
export class WorkspaceMenuController {
  constructor(
    { triggerBtn, menuEl },
    {
      getWorkspaces = () => [],
      getActivePath = () => "",
      onSelectWorkspace = () => {},
      onRemoveWorkspace = () => {},
      onOpenFolder = () => {},
    } = {}
  ) {
    this.triggerBtn = triggerBtn;
    this.menuEl = menuEl;
    this.getWorkspaces = getWorkspaces;
    this.getActivePath = getActivePath;
    this.onSelectWorkspace = onSelectWorkspace;
    this.onRemoveWorkspace = onRemoveWorkspace;
    this.onOpenFolder = onOpenFolder;

    this.triggerBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggle();
    });

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("click", (e) => {
        if (!this.isOpen()) return;
        if (!this.menuEl?.contains?.(e.target) && !this.triggerBtn?.contains?.(e.target)) {
          this.close();
        }
      });
    }

    this.menuEl?.addEventListener("keydown", (e) => {
      if (!this.isOpen()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close({ restoreFocus: true });
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(this.menuEl.querySelectorAll(".workspace-menu-item"));
        if (!items.length) return;
        e.preventDefault();
        e.stopPropagation();
        const cur = items.indexOf(document.activeElement);
        const step = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx =
          cur < 0
            ? step > 0
              ? 0
              : items.length - 1
            : (cur + step + items.length) % items.length;
        items[nextIdx]?.focus?.();
      }
    });
  }

  isOpen() {
    return Boolean(this.menuEl && !this.menuEl.hidden);
  }

  open() {
    if (!this.menuEl || !this.triggerBtn) return;
    this.render();
    this.menuEl.hidden = false;
    this.triggerBtn.setAttribute("aria-expanded", "true");
    this.triggerBtn.classList?.add?.("active");
  }

  close({ restoreFocus = false } = {}) {
    if (!this.menuEl || !this.triggerBtn) return;
    if (this.menuEl.hidden) return;
    this.menuEl.hidden = true;
    this.triggerBtn.setAttribute("aria-expanded", "false");
    this.triggerBtn.classList?.remove?.("active");
    if (restoreFocus && this.triggerBtn.isConnected !== false) {
      this.triggerBtn.focus?.();
    }
  }

  toggle() {
    if (this.isOpen()) this.close();
    else this.open();
  }

  render() {
    if (!this.menuEl) return;
    this.menuEl.innerHTML = "";

    const header = document.createElement("div");
    header.className = "workspace-menu-header";

    const title = document.createElement("span");
    title.className = "workspace-menu-title";
    title.textContent = "Workspaces";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "workspace-menu-open-btn icon-btn";
    openBtn.title = "Open folder (Ctrl+O)";
    openBtn.setAttribute("aria-label", "Open folder");
    openBtn.innerHTML = OPEN_FOLDER_ICON_SVG;
    openBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.close();
      this.onOpenFolder();
    });

    header.appendChild(title);
    header.appendChild(openBtn);
    this.menuEl.appendChild(header);

    const list = document.createElement("div");
    list.className = "workspace-menu-list";

    const entries = formatWorkspaceEntries(this.getWorkspaces(), this.getActivePath());
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "workspace-menu-empty";
      const emptyText = document.createElement("span");
      emptyText.textContent = "No saved workspaces yet.";
      const emptyBtn = document.createElement("button");
      emptyBtn.type = "button";
      emptyBtn.className = "workspace-menu-empty-btn";
      emptyBtn.textContent = "Open folder...";
      emptyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.close();
        this.onOpenFolder();
      });
      empty.appendChild(emptyText);
      empty.appendChild(emptyBtn);
      list.appendChild(empty);
      this.menuEl.appendChild(list);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement("div");
      row.className = `workspace-menu-row${entry.isActive ? " is-active" : ""}`;

      const itemBtn = document.createElement("button");
      itemBtn.type = "button";
      itemBtn.className = "workspace-menu-item";
      itemBtn.setAttribute("role", "menuitem");
      itemBtn.title = entry.path;
      itemBtn.innerHTML = FOLDER_ICON_SVG;

      const textWrap = document.createElement("span");
      textWrap.className = "workspace-menu-text";

      const nameEl = document.createElement("span");
      nameEl.className = "workspace-menu-name";
      nameEl.textContent = entry.name;
      textWrap.appendChild(nameEl);

      if (entry.parentHint) {
        const subEl = document.createElement("span");
        subEl.className = "workspace-menu-sub";
        subEl.textContent = entry.parentHint;
        textWrap.appendChild(subEl);
      }

      itemBtn.appendChild(textWrap);

      if (entry.isActive) {
        const check = document.createElement("span");
        check.className = "workspace-menu-check";
        check.setAttribute("aria-label", "Current workspace");
        check.textContent = "✓";
        itemBtn.appendChild(check);
      }

      itemBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.close();
        if (!entry.isActive) {
          this.onSelectWorkspace(entry.path);
        }
      });

      row.appendChild(itemBtn);

      if (!entry.isActive) {
        const remBtn = document.createElement("button");
        remBtn.type = "button";
        remBtn.className = "workspace-menu-remove";
        remBtn.title = "Remove from list (keeps files on disk)";
        remBtn.setAttribute("aria-label", `Remove ${entry.name} from workspaces`);
        remBtn.textContent = "×";
        remBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.onRemoveWorkspace(entry.path);
          if (this.isOpen()) {
            this.render();
          }
        });
        row.appendChild(remBtn);
      }

      list.appendChild(row);
    }

    this.menuEl.appendChild(list);
  }
}

/**
 * Switches the active vault folder inside a guarded navigation transaction,
 * resets per-vault UI state, applies the new snapshot, and offers any waiting
 * recovery drafts for the newly opened folder.
 */
export async function activateWorkspaceFolder(
  folderPath,
  { fromSavedList = false } = {},
  deps = {}
) {
  const {
    state,
    invoke,
    runGuardedNavigation,
    navTracker,
    saveCoordinator,
    dismissTransientDialogs,
    setVaultActivationLocked,
    noteScrollPositions,
    resetNavHistory,
    conflict,
    sidebar,
    assets,
    clearMathCache,
    clearMermaidCache,
    rawEditor,
    graphView,
    rememberWorkspaceInPrefs,
    removeWorkspaceFromPrefs,
    applyVaultSnapshot,
    offerRecoveryDrafts,
    showToast,
  } = deps;
  if (!folderPath || state.activatingVault) return false;
  if (fromSavedList && workspaceKey(folderPath) === workspaceKey(state.vault?.root_path || "")) {
    return false;
  }
  return runGuardedNavigation({
    navTracker,
    saveCoordinator,
    hasConflict: () => Boolean(state.externalConflict),
    onConflictBlocked: () => showToast("Resolve the disk conflict before opening another folder", true),
    load: () => Promise.resolve(folderPath),
    apply: async (targetPath) => {
      saveCoordinator.clearAutosaveTimer();
      dismissTransientDialogs();
      let snapshot = null;
      setVaultActivationLocked(true);
      try {
        snapshot = await invoke("open_folder", { folderPath: targetPath });
        navTracker.invalidate();
        noteScrollPositions.clear();
        resetNavHistory();
        conflict.clearConflictBanner();
        sidebar.entryClipboard = null;
        assets.imageCacheClear();
        clearMathCache();
        clearMermaidCache();
        state.currentFile = null;
        state.currentFolderView = null;
        saveCoordinator.resetForNote(snapshot.root_path, null);
        sidebar.setActiveFolder(null);
        state.lastKnownDiskHash = null;
        state.lastKnownMtimeMs = null;
        state.lastKnownDiskMd = null;
        clearLoadedBase(state);
        state.rawMode = false;
        rawEditor.setValue("");
        state.graphDisplayMode = "closed";
        graphView.clearData();
        state.prefs.last_folder = snapshot.root_path;
        state.prefs.last_file = snapshot.initial_file || null;
        rememberWorkspaceInPrefs(snapshot.root_path, snapshot.initial_file || undefined);
      } finally {
        setVaultActivationLocked(false);
      }
      await applyVaultSnapshot(snapshot, true);
      if (snapshot?.root_path && typeof offerRecoveryDrafts === "function") {
        Promise.resolve(offerRecoveryDrafts(snapshot.root_path)).catch(() => {});
      }
    },
    onError: (err) => {
      const msg = String(err || "");
      if (fromSavedList && /does not exist|not found/i.test(msg)) {
        showToast(`Workspace folder not found: ${folderPath}`, true, {
          actionLabel: "Remove",
          onAction: () => removeWorkspaceFromPrefs(folderPath),
          durationMs: 6500,
        });
        return;
      }
      showToast(`Failed to open folder: ${err}`, true);
    },
  });
}
