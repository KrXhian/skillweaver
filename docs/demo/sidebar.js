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

import { escapeHtml } from "./inline.js";

const IMAGE_ASSET_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const ROW_HEIGHT = 27;
const OVERSCAN = 12;

const SVG_CHEVRON =
  '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2.5L7.5 6L4 9.5"/></svg>';
const SVG_FOLDER =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M1.5 3.5h4.2l1.3 1.4h7.5v7.6h-13z"/></svg>';
const SVG_IMAGE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><circle cx="5.5" cy="6" r="1.1"/><path d="M2.5 11.5l3.2-3.2 2.4 2.3 2.1-2.1 3.3 3"/></svg>';
const SVG_FILE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3.5 2h6l3 3v9h-9z"/><path d="M9.5 2v3h3"/></svg>';
const SVG_NOTE =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"><path d="M3.15 1.6h6.15L13 5.15V14.4H3.15z" fill="currentColor" fill-opacity="0.16"/><path d="M9.2 1.7V5.2H13"/><path d="M5.05 8.05h5.9M5.05 10.25h4.35M5.05 12.45h2.9" stroke-linecap="round"/></svg>';

const SIDEBAR_MENU_ICONS = {
  folderOpen:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 4.2a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.4H13a1.2 1.2 0 0 1 1.2 1.2v1.2H1.8z"/><path d="M1.8 6.8h12.4l-1 5.1a1.2 1.2 0 0 1-1.2 1H4a1.2 1.2 0 0 1-1.2-1z"/></svg>',
  filePlus:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 2h5.8L12.5 5.2V14h-9z"/><path d="M9.2 2v3.2h3.3M8 7.5v4M6 9.5h4"/></svg>',
  folderPlus:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 3.6h4.1l1.3 1.4h7v7.6H1.8z"/><path d="M8 7.2v3.6M6.2 9h3.6"/></svg>',
  image:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.6" width="12" height="10.8" rx="1.6"/><circle cx="5.4" cy="6" r="1"/><path d="M2.5 11.4l3.1-3 2.3 2.2 2-2 3.4 2.8"/></svg>',
  link:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.8 9.2a3 3 0 0 0 4.3 0l1.9-1.9a3 3 0 0 0-4.3-4.3L7.6 4.1"/><path d="M9.2 6.8a3 3 0 0 0-4.3 0L3 8.7A3 3 0 0 0 7.3 13l1.1-1.1"/></svg>',
  copyPath:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.2 12.6L9.8 3.4"/><path d="M4.2 5.8L2 8l2.2 2.2M11.8 5.8L14 8l-2.2 2.2"/></svg>',
  cut:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="4.2" cy="4.4" r="1.9"/><circle cx="4.2" cy="11.6" r="1.9"/><path d="M5.7 5.7L13 12.2M5.7 10.3L13 3.8"/></svg>',
  copy:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.6" y="5.6" width="8" height="8" rx="1.4"/><path d="M10.4 5.6V3.8A1.4 1.4 0 0 0 9 2.4H3.8a1.4 1.4 0 0 0-1.4 1.4V9a1.4 1.4 0 0 0 1.4 1.4h1.8"/></svg>',
  paste:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3.2" width="10" height="10.8" rx="1.5"/><path d="M6 2h4a.8.8 0 0 1 .8.8v1.4H5.2V2.8A.8.8 0 0 1 6 2z"/><path d="M5.6 8h4.8M5.6 10.6h3.2"/></svg>',
  rename:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.9 2.6l2.5 2.5-7.4 7.4-3.1.6.6-3.1z"/><path d="M9.4 4.1l2.5 2.5"/></svg>',
  trash:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.6 4.2h10.8M6 4.2V2.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4"/><path d="M4.1 4.2l.6 8.8a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.6-8.8"/><path d="M6.8 7v4.2M9.2 7v4.2"/></svg>',
};

function isImageRelPath(relPath) {
  return IMAGE_ASSET_RE.test(String(relPath || ""));
}

function isAssetsRelPath(relPath, assetsDir = "_assets") {
  const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!clean) return false;
  const cfg = String(assetsDir || "_assets").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  if (cfg && (clean === cfg || clean.startsWith(`${cfg}/`))) {
    return true;
  }
  return clean.split("/").some((s) => s === "assets");
}

function isAssetsDir(node, assetsDir = "_assets") {
  if (!node?.is_dir) return false;
  return isAssetsRelPath(node.rel_path, assetsDir);
}

/**
 * Custom lightweight modal dialog (replaces native prompt/confirm in WebView2).
 */
export class ModalDialog {
  constructor(backdropEl, titleEl, descEl, fieldEl, cancelBtn, confirmBtn, altBtn = null) {
    this.backdropEl = backdropEl;
    this.titleEl = titleEl;
    this.descEl = descEl;
    this.fieldEl = fieldEl;
    this.cancelBtn = cancelBtn;
    this.confirmBtn = confirmBtn;
    this.altBtn = altBtn;
    this.panelEl = this.backdropEl?.querySelector?.(".modal-panel") || null;
    this.resolver = null;
    this._prevFocus = null;
    this._suspendedBackdrops = [];

    this.cancelBtn.addEventListener("click", () => this.finish(null));
    this.altBtn?.addEventListener("click", () => this.finish("alt"));
    this.confirmBtn.addEventListener("click", () => this.submit());
    this.backdropEl.addEventListener("mousedown", (e) => {
      if (e.target === this.backdropEl) this.finish(null);
    });
    this.fieldEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        this.finish(null);
      }
    });
    document.addEventListener(
      "keydown",
      (e) => {
        if (!this.isOpen()) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          this.finish(null);
          return;
        }
        if (e.key === "Tab" && this.panelEl?.querySelectorAll) {
          const focusables = Array.from(
            this.panelEl.querySelectorAll(
              'button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])'
            )
          ).filter((node) => !node.hidden && node.offsetParent !== null);
          if (!focusables.length) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement;
          if (e.shiftKey) {
            if (active === first || !this.panelEl.contains(active)) {
              e.preventDefault();
              last.focus();
            }
          } else if (active === last || !this.panelEl.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      },
      { capture: true }
    );
  }

  _suspendBackgroundLayers() {
    this._restoreBackgroundLayers();
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const allBackdrops = Array.from(document.querySelectorAll(".modal-backdrop"));
    for (const el of allBackdrops) {
      if (el === this.backdropEl || el.hidden) continue;
      if (!el.inert) {
        el.inert = true;
        this._suspendedBackdrops.push(el);
      }
    }
  }

  _restoreBackgroundLayers() {
    while (this._suspendedBackdrops.length) {
      const el = this._suspendedBackdrops.pop();
      if (el) el.inert = false;
    }
  }

  isOpen() {
    return Boolean(this.resolver) || !this.backdropEl.hidden;
  }

  dismiss() {
    if (this.isOpen()) {
      this.finish(null);
    }
  }

  submit() {
    if (this.fieldEl.hidden) {
      this.finish(true);
    } else {
      this.finish(this.fieldEl.value);
    }
  }

  finish(value) {
    this.backdropEl.hidden = true;
    this._restoreBackgroundLayers();
    const res = this.resolver;
    this.resolver = null;
    const prev = this._prevFocus;
    this._prevFocus = null;
    if (prev && typeof prev.focus === "function" && prev.isConnected !== false) {
      try {
        prev.focus();
      } catch {
        // Ignore focus restoration error
      }
    }
    if (res) res(value);
  }

  prompt({
    title,
    description = "",
    defaultValue = "",
    placeholder = "",
    confirmLabel = "Confirm",
    fieldLabel = "",
  }) {
    if (this.resolver) this.finish(null);
    return new Promise((resolve) => {
      this._prevFocus =
        typeof document !== "undefined" ? document.activeElement : null;
      this._suspendBackgroundLayers();
      this.resolver = resolve;
      this.titleEl.textContent = title;
      if (description) {
        this.descEl.textContent = description;
        this.descEl.hidden = false;
        this.panelEl?.setAttribute("aria-describedby", "input-modal-desc");
      } else {
        this.descEl.hidden = true;
        this.panelEl?.removeAttribute("aria-describedby");
      }
      this.fieldEl.hidden = false;
      this.fieldEl.setAttribute("aria-label", fieldLabel || title || "Input");
      this.fieldEl.value = defaultValue;
      this.fieldEl.placeholder = placeholder;
      this.confirmBtn.textContent = confirmLabel;
      this.confirmBtn.style.background = "";
      this.confirmBtn.classList.remove("is-danger");
      this.cancelBtn.hidden = false;
      this.cancelBtn.textContent = "Cancel";
      if (this.altBtn) {
        this.altBtn.hidden = true;
        this.altBtn.classList.remove("history-danger-btn");
      }
      this.backdropEl.hidden = false;
      this.fieldEl.focus();
      this.fieldEl.select();
    });
  }

  confirm({
    title,
    description = "",
    confirmLabel = "Delete",
    cancelLabel = "Cancel",
    hideCancel = false,
    altLabel = "",
    altDanger = false,
    danger = false,
    focusCancel = false,
  }) {
    if (this.resolver) this.finish(null);
    return new Promise((resolve) => {
      this._prevFocus =
        typeof document !== "undefined" ? document.activeElement : null;
      this._suspendBackgroundLayers();
      this.resolver = resolve;
      this.titleEl.textContent = title;
      if (description) {
        this.descEl.textContent = description;
        this.descEl.hidden = false;
        this.panelEl?.setAttribute("aria-describedby", "input-modal-desc");
      } else {
        this.descEl.hidden = true;
        this.panelEl?.removeAttribute("aria-describedby");
      }
      this.fieldEl.hidden = true;
      this.cancelBtn.hidden = Boolean(hideCancel);
      this.cancelBtn.textContent = cancelLabel || "Cancel";
      if (this.altBtn) {
        if (altLabel) {
          this.altBtn.textContent = altLabel;
          this.altBtn.hidden = false;
          this.altBtn.classList.toggle("history-danger-btn", Boolean(altDanger));
        } else {
          this.altBtn.hidden = true;
          this.altBtn.classList.remove("history-danger-btn");
        }
      }
      this.confirmBtn.textContent = confirmLabel;
      this.confirmBtn.style.background = "";
      this.confirmBtn.classList.toggle("is-danger", Boolean(danger));
      this.backdropEl.hidden = false;
      if ((focusCancel || danger) && !hideCancel) {
        this.cancelBtn.focus();
      } else {
        this.confirmBtn.focus();
      }
    });
  }
}

/**
 * Sidebar file tree, context menus, and resizable divider controller.
 */
export class SidebarController {
  constructor(
    { treeEl, contextMenuEl, sidebarEl, resizerEl, vaultHeaderEl },
    {
      onOpenFile,
      onOpenAsset,
      onCopyAssetMarkdown,
      onOpenFolder,
      onNewNote,
      onNewFolder,
      onRename,
      onDelete,
      onMoveEntry,
      onResizeEnd,
      onCopyPath,
      onPasteEntry,
      onClipboardNotice,
      onLoadDirChildren,
    }
  ) {
    this.treeEl = treeEl;
    this.contextMenuEl = contextMenuEl;
    this.sidebarEl = sidebarEl;
    this.resizerEl = resizerEl;
    this.vaultHeaderEl = vaultHeaderEl;

    this.onOpenFile = onOpenFile;
    this.onOpenAsset = onOpenAsset;
    this.onCopyAssetMarkdown = onCopyAssetMarkdown;
    this.onOpenFolder = onOpenFolder;
    this.onNewNote = onNewNote;
    this.onNewFolder = onNewFolder;
    this.onRename = onRename;
    this.onDelete = onDelete;
    this.onMoveEntry = onMoveEntry;
    this.onResizeEnd = onResizeEnd;
    this.onCopyPath = onCopyPath;
    this.onPasteEntry = onPasteEntry;
    this.onClipboardNotice = onClipboardNotice;
    this.onLoadDirChildren = onLoadDirChildren;
    this.entryClipboard = null;
    this._loadingDirs = new Set();

    this.tree = [];
    this.flatRows = [];
    this.rowIndexByRel = new Map();
    this.assetsDir = "_assets";
    this.activeFile = null;
    this.activeFolder = null;
    this.focusedRelPath = null;
    this.expandedDirs = new Set();
    this.treeDrag = null;
    this.suppressNextClick = false;
    this._spacerEl = null;
    this._viewportEl = null;
    this._lastRange = null;
    this._scrollRaf = null;

    document.addEventListener("mousedown", (e) => {
      if (!this.contextMenuEl.hidden && !this.contextMenuEl.contains(e.target)) {
        this.closeContextMenu();
      }
    });

    this.treeEl.addEventListener(
      "scroll",
      () => {
        if (this._scrollRaf) return;
        this._scrollRaf = requestAnimationFrame(() => {
          this._scrollRaf = null;
          this.renderVisibleSlice(false);
        });
      },
      { passive: true }
    );

    this.treeEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".tree-mini-btn")) return;
      const row = e.target.closest(".tree-row");
      if (!row) return;
      const item = this.flatRows[Number(row.dataset.flatIdx)];
      if (!item || item.isImage || item.isAssetFile) return;
      this.cleanupTreeDrag();
      this.treeDrag = {
        node: item.node,
        sourceRelPath: item.node.rel_path,
        sourceRow: row,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        ghostEl: null,
        targetFolder: null,
        autoExpandTimer: null,
        lastHoverDir: null,
      };
    });

    this.treeEl.addEventListener("click", (e) => {
      if (this.suppressNextClick) {
        this.suppressNextClick = false;
        return;
      }
      const row = e.target.closest(".tree-row");
      if (!row) return;
      const item = this.flatRows[Number(row.dataset.flatIdx)];
      if (!item) return;
      const { node, isImage, isAssetFile } = item;

      const miniBtn = e.target.closest(".tree-mini-btn");
      if (miniBtn) {
        e.stopPropagation();
        if (miniBtn.dataset.act === "new") {
          this.expandedDirs.add(node.rel_path);
          this.onNewNote(node.rel_path);
        } else if (miniBtn.dataset.act === "more") {
          const rect = miniBtn.getBoundingClientRect();
          this.openContextMenu(rect.left, rect.bottom + 4, node);
        }
        return;
      }

      if (node.is_dir) {
        this.focusedRelPath = node.rel_path;
        this.toggleDir(node.rel_path);
      } else if (isImage) {
        this.focusedRelPath = node.rel_path;
        this.onOpenAsset?.(node.rel_path);
      } else if (isAssetFile) {
        this.focusedRelPath = node.rel_path;
        this.onCopyAssetMarkdown?.(node.rel_path);
      } else {
        this.focusedRelPath = node.rel_path;
        this.onOpenFile(node.rel_path);
      }
    });

    this.treeEl.addEventListener("focus", (e) => {
      if (e.target === this.treeEl && this.flatRows.length > 0) {
        const idx = this.resolveFocusedIndex();
        if (idx >= 0) {
          this.focusRowAtIndex(idx);
        }
      }
    });

    this.treeEl.addEventListener("keydown", (e) => this.handleTreeKeyDown(e));

    this.treeEl.addEventListener("dblclick", (e) => {
      const row = e.target.closest(".tree-row");
      if (!row || e.target.closest(".tree-mini-btn")) return;
      const item = this.flatRows[Number(row.dataset.flatIdx)];
      if (!item?.node.is_dir || item.inAssets || !this.onOpenFolder) return;
      e.preventDefault();
      this.expandedDirs.add(item.node.rel_path);
      this.rebuildFlatRows();
      this.render(true);
      this.onOpenFolder(item.node.rel_path);
    });

    this.treeEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const row = e.target.closest(".tree-row");
      if (!row) {
        this.openRootContextMenu(e.clientX, e.clientY);
        return;
      }
      const item = this.flatRows[Number(row.dataset.flatIdx)];
      if (!item) {
        this.openRootContextMenu(e.clientX, e.clientY);
        return;
      }
      this.openContextMenu(e.clientX, e.clientY, item.node);
    });

    this._resizeObserver = new ResizeObserver(() => {
      if (this.flatRows.length > 0) {
        this.renderVisibleSlice(false);
      }
    });
    this._resizeObserver.observe(this.treeEl);

    window.addEventListener("pointermove", (e) => this.handleTreePointerMove(e));
    window.addEventListener("pointerup", () => this.handleTreePointerUp());
    window.addEventListener("pointercancel", () => this.cleanupTreeDrag());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.treeDrag?.started) {
        e.preventDefault();
        this.cleanupTreeDrag();
      }
    });

    this.initResizer();
  }

  initResizer() {
    let dragging = false;
    let startX = 0;
    let startWidth = 240;

    this.resizerEl.addEventListener("mousedown", (e) => {
      if (this.sidebarEl.classList.contains("collapsed")) return;
      dragging = true;
      startX = e.clientX;
      startWidth = this.sidebarEl.getBoundingClientRect().width;
      this.resizerEl.classList.add("dragging");
      document.body.style.cursor = "col-resize";
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const next = Math.min(480, Math.max(160, Math.round(startWidth + (e.clientX - startX))));
      this.sidebarEl.style.width = `${next}px`;
      this._syncSidebarWidthVar(next);
    });

    window.addEventListener("mouseup", () => {
      if (!dragging) return;
      dragging = false;
      this.resizerEl.classList.remove("dragging");
      document.body.style.cursor = "";
      const width = Math.round(this.sidebarEl.getBoundingClientRect().width);
      this._syncSidebarWidthVar(width);
      this.onResizeEnd(width);
    });
  }

  _syncSidebarWidthVar(width) {
    if (typeof document === "undefined") return;
    document.getElementById("app")?.style?.setProperty?.("--sw-sidebar-width", `${width}px`);
  }

  setWidth(width) {
    const clamped = Math.min(480, Math.max(160, Number(width) || 240));
    this.sidebarEl.style.width = `${clamped}px`;
    this._syncSidebarWidthVar(clamped);
  }

  setCollapsed(collapsed) {
    this.sidebarEl.classList.toggle("collapsed", Boolean(collapsed));
    this.resizerEl.hidden = Boolean(collapsed);
  }

  setTree(tree, activeFile) {
    this.tree = tree || [];
    this.setActiveFile(activeFile, { forceRebuild: true });
  }

  setActiveFile(relPath, { forceRebuild = false } = {}) {
    this.activeFile = relPath || null;
    let expandedChanged = false;
    if (this.activeFile) {
      this.activeFolder = null;
      const parts = this.activeFile.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (!this.expandedDirs.has(dir)) {
          this.expandedDirs.add(dir);
          expandedChanged = true;
        }
        this.ensureDirLoaded(dir);
      }
    }
    if (forceRebuild || expandedChanged || !this._viewportEl) {
      this.rebuildFlatRows();
      this.render(true);
    } else {
      this.syncActiveRowInPlace();
    }
  }

  setActiveFolder(relDir) {
    this.activeFolder = relDir === null || relDir === undefined ? null : relDir;
    let expandedChanged = false;
    if (this.activeFolder !== null) {
      this.activeFile = null;
      if (this.activeFolder) {
        const parts = this.activeFolder.split("/");
        for (let i = 1; i <= parts.length; i++) {
          const dir = parts.slice(0, i).join("/");
          if (!this.expandedDirs.has(dir)) {
            this.expandedDirs.add(dir);
            expandedChanged = true;
          }
        }
      }
    }
    if (expandedChanged || !this._viewportEl) {
      this.rebuildFlatRows();
      this.render(true);
    } else {
      this.syncActiveRowInPlace();
    }
  }

  syncActiveRowInPlace() {
    if (!this._viewportEl) return;
    const targetRel = this.activeFolder !== null ? this.activeFolder : this.activeFile;
    const targetIsDir = this.activeFolder !== null;
    const rows = this._viewportEl.querySelectorAll(".tree-row");
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const match =
        Boolean(targetRel !== null) &&
        r.dataset.relPath === targetRel &&
        (r.dataset.isDir === "true") === targetIsDir;
      r.classList.toggle("active", match);
      r.setAttribute("aria-selected", match ? "true" : "false");
    }
    if (targetRel) {
      const idx = this.rowIndexByRel.get(targetRel);
      if (idx !== undefined) {
        const top = idx * ROW_HEIGHT;
        const bottom = top + ROW_HEIGHT;
        const viewTop = this.treeEl.scrollTop;
        const viewH = this.treeEl.clientHeight || 0;
        if (viewH > 0) {
          if (top < viewTop) {
            this.treeEl.scrollTop = top;
          } else if (bottom > viewTop + viewH) {
            this.treeEl.scrollTop = bottom - viewH;
          }
        }
      }
    }
  }

  setAssetsDir(assetsDir) {
    const clean = String(assetsDir || "_assets").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    this.assetsDir = clean || "_assets";
  }

  rebuildFlatRows() {
    const flat = [];
    const byRel = new Map();
    const walk = (nodes, depth) => {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const isImage = !node.is_dir && isImageRelPath(node.rel_path);
        const inAssets = isAssetsDir(node, this.assetsDir);
        const isAssetFile =
          !node.is_dir && !/\.md$/i.test(node.rel_path) && (isImage || isAssetsRelPath(node.rel_path, this.assetsDir));
        const isExpanded = Boolean(node.is_dir && this.expandedDirs.has(node.rel_path));
        byRel.set(node.rel_path, flat.length);
        flat.push({ node, depth, isImage, isAssetFile, inAssets, isExpanded });
        if (isExpanded && node.children?.length) {
          walk(node.children, depth + 1);
        }
      }
    };
    walk(this.tree, 0);
    this.flatRows = flat;
    this.rowIndexByRel = byRel;
  }

  findNodeByRel(relPath, nodes = this.tree) {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.rel_path === relPath) return node;
      if (node.is_dir && node.children?.length) {
        const found = this.findNodeByRel(relPath, node.children);
        if (found) return found;
      }
    }
    return null;
  }

  ensureDirLoaded(relPath) {
    if (!relPath || !this.onLoadDirChildren || this._loadingDirs.has(relPath)) return;
    const node = this.findNodeByRel(relPath);
    if (!node || !node.is_dir || !node.has_children || (node.children && node.children.length > 0)) {
      return;
    }
    this._loadingDirs.add(relPath);
    Promise.resolve(this.onLoadDirChildren(relPath))
      .then((children) => {
        node.children = Array.isArray(children) ? children : [];
        node.has_children = node.children.length > 0;
        if (this.expandedDirs.has(relPath)) {
          for (const child of node.children) {
            if (child.is_dir && child.has_children && this.expandedDirs.has(child.rel_path)) {
              this.ensureDirLoaded(child.rel_path);
            }
          }
          this.rebuildFlatRows();
          this.render(true);
        }
      })
      .catch(() => {})
      .finally(() => {
        this._loadingDirs.delete(relPath);
      });
  }

  toggleDir(relPath) {
    if (this.expandedDirs.has(relPath)) {
      this.expandedDirs.delete(relPath);
    } else {
      this.expandedDirs.add(relPath);
      this.ensureDirLoaded(relPath);
    }
    this.rebuildFlatRows();
    this.render(true);
  }

  rememberEntry(mode, node) {
    this.entryClipboard = {
      mode,
      rel_path: node.rel_path,
      name: node.name,
      is_dir: Boolean(node.is_dir),
      children: node.children || [],
    };
  }

  closeContextMenu() {
    this.contextMenuEl.hidden = true;
    this.contextMenuEl.innerHTML = "";
  }

  openRootContextMenu(x, y) {
    const items = [
      { label: "New Note", icon: "filePlus", action: () => this.onNewNote?.("") },
      { label: "New Folder", icon: "folderPlus", action: () => this.onNewFolder?.("") },
    ];
    if (this.entryClipboard) {
      items.push({ divider: true });
      items.push({
        label: "Paste",
        icon: "paste",
        action: () => this.onPasteEntry?.({ rel_path: "", name: "", is_dir: true }),
      });
    }
    this.renderContextMenu(items, x, y);
  }

  openContextMenu(x, y, node) {
    const items = [];
    const isImage = !node.is_dir && isImageRelPath(node.rel_path);
    const isAssetFile =
      !node.is_dir && !/\.md$/i.test(node.rel_path) && (isImage || isAssetsRelPath(node.rel_path, this.assetsDir));
    const inAssets = isAssetsDir(node, this.assetsDir);
    if (node.is_dir && !inAssets) {
      items.push({
        label: "Open Folder View",
        icon: "folderOpen",
        action: () => this.onOpenFolder?.(node.rel_path),
      });
      items.push({ label: "New Note Here", icon: "filePlus", action: () => this.onNewNote(node.rel_path) });
      items.push({ label: "New Subfolder", icon: "folderPlus", action: () => this.onNewFolder(node.rel_path) });
      items.push({ divider: true });
    } else if (isImage) {
      items.push({ label: "Preview Image", icon: "image", action: () => this.onOpenAsset?.(node.rel_path) });
      items.push({
        label: "Copy Markdown Link",
        icon: "link",
        action: () => this.onCopyAssetMarkdown?.(node.rel_path),
      });
      items.push({ divider: true });
    } else if (isAssetFile) {
      items.push({
        label: "Copy Markdown Link",
        icon: "link",
        action: () => this.onCopyAssetMarkdown?.(node.rel_path),
      });
      items.push({ divider: true });
    }
    items.push({ label: "Copy path", icon: "copyPath", action: () => this.onCopyPath?.(node) });
    items.push({
      label: "Cut",
      icon: "cut",
      action: () => {
        this.rememberEntry("cut", node);
        this.onClipboardNotice?.("cut", node);
      },
    });
    items.push({
      label: "Copy",
      icon: "copy",
      action: () => {
        this.rememberEntry("copy", node);
        this.onClipboardNotice?.("copy", node);
      },
    });
    if (node.is_dir && !inAssets && this.entryClipboard) {
      items.push({ label: "Paste", icon: "paste", action: () => this.onPasteEntry?.(node) });
    }
    items.push({ label: "Rename", icon: "rename", action: () => this.onRename(node) });
    items.push({ label: "Delete", icon: "trash", danger: true, action: () => this.onDelete(node) });

    this.renderContextMenu(items, x, y);
  }

  renderContextMenu(rawItems, x, y) {
    const items = [];
    for (const item of rawItems) {
      if (item.divider) {
        if (!items.length || items[items.length - 1].divider) continue;
        items.push(item);
      } else {
        items.push(item);
      }
    }
    while (items.length && items[items.length - 1].divider) {
      items.pop();
    }

    this.contextMenuEl.innerHTML = items
      .map((item, idx) => {
        if (item.divider) return `<div class="popover-divider"></div>`;
        const cls = item.danger ? "popover-item danger" : "popover-item";
        const svg = SIDEBAR_MENU_ICONS[item.icon] || "";
        const iconHtml = svg
          ? `<span class="popover-item-icon" aria-hidden="true">${svg}</span>`
          : "";
        return `<button class="${cls}" data-idx="${idx}" role="menuitem"><span class="popover-item-main">${iconHtml}<span class="popover-item-title">${escapeHtml(item.label)}</span></span></button>`;
      })
      .join("");

    this.contextMenuEl.hidden = false;
    const rect = this.contextMenuEl.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    this.contextMenuEl.style.left = `${Math.max(8, left)}px`;
    this.contextMenuEl.style.top = `${Math.max(8, top)}px`;

    this.contextMenuEl.querySelectorAll(".popover-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = items[Number(btn.dataset.idx)];
        this.closeContextMenu();
        if (item?.action) item.action();
      });
    });
  }

  render(forceFull = true) {
    if (!this.flatRows.length) {
      this._spacerEl = null;
      this._viewportEl = null;
      this._lastRange = null;
      this.treeEl.innerHTML = `<div class="tree-empty">No markdown files yet.</div>`;
      return;
    }

    if (!this._spacerEl || !this._viewportEl || !this.treeEl.contains(this._spacerEl)) {
      this.treeEl.innerHTML = "";
      this._spacerEl = document.createElement("div");
      this._spacerEl.className = "tree-virtual-spacer";
      this._spacerEl.style.position = "relative";
      this._viewportEl = document.createElement("div");
      this._viewportEl.className = "tree-virtual-viewport";
      this._viewportEl.style.position = "absolute";
      this._viewportEl.style.left = "0";
      this._viewportEl.style.right = "0";
      this._spacerEl.appendChild(this._viewportEl);
      this.treeEl.appendChild(this._spacerEl);
    }

    this._spacerEl.style.height = `${this.flatRows.length * ROW_HEIGHT}px`;
    this.renderVisibleSlice(forceFull);
  }

  renderVisibleSlice(force = false) {
    if (!this._viewportEl || !this.flatRows.length) return;
    const scrollTop = this.treeEl.scrollTop;
    const viewH = this.treeEl.clientHeight || 600;
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(this.flatRows.length, Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + OVERSCAN);

    if (!force && this._lastRange && this._lastRange.start === start && this._lastRange.end === end) {
      return;
    }
    this._lastRange = { start, end };
    this._viewportEl.style.top = `${start * ROW_HEIGHT}px`;

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const hadTreeFocus = Boolean(activeEl && this.treeEl.contains(activeEl));
    const focusIdx = this.resolveFocusedIndex();
    if (focusIdx >= 0 && !this.focusedRelPath) {
      this.focusedRelPath = this.flatRows[focusIdx]?.node.rel_path || null;
    }
    this.treeEl.tabIndex = focusIdx >= 0 && (focusIdx < start || focusIdx >= end) ? 0 : -1;

    const frag = document.createDocumentFragment();
    const draggingRel = this.treeDrag?.started ? this.treeDrag.sourceRelPath : null;

    for (let i = start; i < end; i++) {
      const { node, depth, isImage, isAssetFile, inAssets, isExpanded } = this.flatRows[i];
      const isActive = node.is_dir
        ? this.activeFolder === node.rel_path
        : this.activeFile === node.rel_path;

      const row = document.createElement("div");
      row.className = `tree-row${isActive ? " active" : ""}${draggingRel === node.rel_path ? " dragging" : ""}`;
      row.style.paddingLeft = `${8 + depth * 14}px`;
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-level", String(depth + 1));
      row.setAttribute("aria-selected", isActive ? "true" : "false");
      if (node.is_dir) {
        row.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      }
      row.tabIndex = i === focusIdx ? 0 : -1;
      row.dataset.flatIdx = String(i);
      row.dataset.relPath = node.rel_path;
      row.dataset.isDir = String(Boolean(node.is_dir));
      row.title = node.rel_path;

      if (node.is_dir) {
        const chev = document.createElement("span");
        chev.className = `tree-chevron${isExpanded ? " expanded" : ""}`;
        chev.innerHTML = SVG_CHEVRON;
        row.appendChild(chev);

        const icon = document.createElement("span");
        icon.className = "tree-icon";
        icon.innerHTML = SVG_FOLDER;
        row.appendChild(icon);
      } else {
        const spacer = document.createElement("span");
        spacer.className = "tree-spacer";
        row.appendChild(spacer);

        const icon = document.createElement("span");
        icon.className = "tree-icon";
        if (isImage) {
          icon.innerHTML = SVG_IMAGE;
        } else if (isAssetFile) {
          icon.innerHTML = SVG_FILE;
        } else {
          icon.classList.add("tree-icon-note");
          icon.innerHTML = SVG_NOTE;
        }
        row.appendChild(icon);
      }

      const label = document.createElement("span");
      label.className = "tree-label";
      label.textContent =
        node.is_dir || isImage || isAssetFile ? node.name : node.name.replace(/\.md$/i, "");
      row.appendChild(label);

      const actions = document.createElement("div");
      actions.className = "tree-row-actions";

      if (node.is_dir && !inAssets) {
        const addBtn = document.createElement("button");
        addBtn.className = "tree-mini-btn";
        addBtn.tabIndex = -1;
        addBtn.dataset.act = "new";
        addBtn.title = "New Note in Folder";
        addBtn.textContent = "+";
        actions.appendChild(addBtn);
      }

      const moreBtn = document.createElement("button");
      moreBtn.className = "tree-mini-btn";
      moreBtn.tabIndex = -1;
      moreBtn.dataset.act = "more";
      moreBtn.title = "Actions";
      moreBtn.textContent = "⋯";
      actions.appendChild(moreBtn);
      row.appendChild(actions);

      frag.appendChild(row);
    }

    this._viewportEl.replaceChildren(frag);
    if (hadTreeFocus && this.focusedRelPath) {
      const targetRow = this.findRenderedRowByRel(this.focusedRelPath);
      targetRow?.focus?.({ preventScroll: true });
    }
  }

  resolveFocusedIndex() {
    if (!this.flatRows.length) return -1;
    if (this.focusedRelPath) {
      const focusedIdx = this.rowIndexByRel.get(this.focusedRelPath);
      if (focusedIdx !== undefined) return focusedIdx;
    }
    const activeRel = this.activeFolder !== null ? this.activeFolder : this.activeFile;
    if (activeRel) {
      const activeIdx = this.rowIndexByRel.get(activeRel);
      if (activeIdx !== undefined) return activeIdx;
    }
    return 0;
  }

  findRenderedRowByRel(relPath) {
    if (!this._viewportEl || !relPath) return null;
    const rows = this._viewportEl.querySelectorAll(".tree-row");
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].dataset.relPath === relPath) return rows[i];
    }
    return null;
  }

  scrollRowIntoView(idx) {
    if (idx < 0 || idx >= this.flatRows.length) return;
    const top = idx * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    const viewTop = this.treeEl.scrollTop || 0;
    const viewH = this.treeEl.clientHeight || 0;
    if (viewH > 0) {
      if (top < viewTop) {
        this.treeEl.scrollTop = top;
      } else if (bottom > viewTop + viewH) {
        this.treeEl.scrollTop = bottom - viewH;
      }
    }
  }

  focusRowAtIndex(idx) {
    if (idx < 0 || idx >= this.flatRows.length) return;
    const item = this.flatRows[idx];
    if (!item) return;
    this.focusedRelPath = item.node.rel_path;
    this.scrollRowIntoView(idx);
    this.renderVisibleSlice(true);
    const row = this.findRenderedRowByRel(item.node.rel_path);
    row?.focus?.({ preventScroll: true });
  }

  handleTreeKeyDown(e) {
    if (!this.flatRows.length || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target?.closest?.("input, textarea")) return;

    const targetRow = e.target?.closest?.(".tree-row");
    const rawIdx = targetRow ? Number(targetRow.dataset.flatIdx) : NaN;
    const idx = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < this.flatRows.length
      ? rawIdx
      : this.resolveFocusedIndex();
    if (idx < 0) return;

    const item = this.flatRows[idx];
    if (!item) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.focusRowAtIndex(Math.min(this.flatRows.length - 1, idx + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.focusRowAtIndex(Math.max(0, idx - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      this.focusRowAtIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      this.focusRowAtIndex(this.flatRows.length - 1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (item.node.is_dir) {
        if (!this.expandedDirs.has(item.node.rel_path)) {
          this.focusedRelPath = item.node.rel_path;
          this.toggleDir(item.node.rel_path);
          this.focusRowAtIndex(this.rowIndexByRel.get(item.node.rel_path) ?? idx);
        } else if (
          idx + 1 < this.flatRows.length &&
          this.flatRows[idx + 1].depth > item.depth
        ) {
          this.focusRowAtIndex(idx + 1);
        }
      }
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (item.node.is_dir && this.expandedDirs.has(item.node.rel_path)) {
        this.focusedRelPath = item.node.rel_path;
        this.toggleDir(item.node.rel_path);
        this.focusRowAtIndex(this.rowIndexByRel.get(item.node.rel_path) ?? idx);
      } else {
        const parentRel = this.parentDir(item.node.rel_path);
        if (parentRel) {
          const parentIdx = this.rowIndexByRel.get(parentRel);
          if (parentIdx !== undefined) {
            this.focusRowAtIndex(parentIdx);
          }
        }
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.focusedRelPath = item.node.rel_path;
      if (item.node.is_dir) {
        this.toggleDir(item.node.rel_path);
        this.focusRowAtIndex(this.rowIndexByRel.get(item.node.rel_path) ?? idx);
      } else if (item.isImage) {
        this.onOpenAsset?.(item.node.rel_path);
      } else if (item.isAssetFile) {
        this.onCopyAssetMarkdown?.(item.node.rel_path);
      } else {
        this.onOpenFile?.(item.node.rel_path);
      }
    }
  }

  parentDir(relPath) {
    const idx = relPath.lastIndexOf("/");
    return idx === -1 ? "" : relPath.slice(0, idx);
  }

  isValidMoveTarget(node, targetFolder) {
    if (targetFolder === null || targetFolder === undefined) return false;
    const currentParent = this.parentDir(node.rel_path);
    if (currentParent === targetFolder) return false;
    if (node.is_dir) {
      if (targetFolder === node.rel_path || targetFolder.startsWith(`${node.rel_path}/`)) {
        return false;
      }
    }
    return true;
  }

  clearDropHighlights() {
    this.treeEl
      .querySelectorAll(".tree-drop-target")
      .forEach((el) => el.classList.remove("tree-drop-target"));
    this.treeEl.classList.remove("tree-drop-root");
  }

  handleTreePointerMove(e) {
    const drag = this.treeDrag;
    if (!drag) return;

    if (!drag.started) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 5) {
        return;
      }
      drag.started = true;
      this.suppressNextClick = true;
      this.closeContextMenu();
      drag.sourceRow.classList.add("dragging");
      document.body.classList.add("is-dragging-tree");

      const ghost = document.createElement("div");
      ghost.className = "tree-drag-ghost";
      ghost.textContent = drag.node.is_dir
        ? drag.node.name
        : drag.node.name.replace(/\.md$/i, "");
      document.body.appendChild(ghost);
      drag.ghostEl = ghost;
    }

    if (drag.ghostEl) {
      drag.ghostEl.style.left = `${Math.min(window.innerWidth - 160, e.clientX + 12)}px`;
      drag.ghostEl.style.top = `${Math.max(8, Math.min(window.innerHeight - 36, e.clientY - 12))}px`;
    }

    this.clearDropHighlights();

    const elUnder = document.elementFromPoint(e.clientX, e.clientY);
    const hoverRow = elUnder?.closest?.(".tree-row");
    let targetFolder = null;

    if (hoverRow && this.treeEl.contains(hoverRow)) {
      const rel = hoverRow.dataset.relPath || "";
      const isDir = hoverRow.dataset.isDir === "true";
      targetFolder = isDir ? rel : this.parentDir(rel);

      if (isDir && rel !== drag.lastHoverDir) {
        clearTimeout(drag.autoExpandTimer);
        drag.lastHoverDir = rel;
        if (!this.expandedDirs.has(rel) && this.isValidMoveTarget(drag.node, rel)) {
          drag.autoExpandTimer = setTimeout(() => {
            if (this.treeDrag?.started && this.treeDrag.lastHoverDir === rel) {
              this.expandedDirs.add(rel);
              this.rebuildFlatRows();
              this.render(true);
            }
          }, 550);
        }
      }
    } else if (
      (elUnder && this.treeEl.contains(elUnder)) ||
      (this.vaultHeaderEl && elUnder && this.vaultHeaderEl.contains(elUnder))
    ) {
      targetFolder = "";
      clearTimeout(drag.autoExpandTimer);
      drag.lastHoverDir = null;
    } else {
      clearTimeout(drag.autoExpandTimer);
      drag.lastHoverDir = null;
    }

    if (!this.isValidMoveTarget(drag.node, targetFolder)) {
      drag.targetFolder = null;
      return;
    }

    drag.targetFolder = targetFolder;
    if (targetFolder === "") {
      this.treeEl.classList.add("tree-drop-root");
    } else {
      const folderRow = this.treeEl.querySelector(
        `.tree-row[data-rel-path="${CSS.escape(targetFolder)}"]`
      );
      if (folderRow) {
        folderRow.classList.add("tree-drop-target");
      }
    }
  }

  handleTreePointerUp() {
    const drag = this.treeDrag;
    if (!drag) return;

    if (!drag.started) {
      this.cleanupTreeDrag();
      return;
    }

    const { node, targetFolder } = drag;
    this.cleanupTreeDrag();
    setTimeout(() => {
      this.suppressNextClick = false;
    }, 0);

    if (targetFolder !== null && this.isValidMoveTarget(node, targetFolder)) {
      if (targetFolder) {
        this.expandedDirs.add(targetFolder);
      }
      this.onMoveEntry?.(node, targetFolder);
    }
  }

  cleanupTreeDrag() {
    const drag = this.treeDrag;
    if (!drag) return;
    clearTimeout(drag.autoExpandTimer);
    if (drag.ghostEl) drag.ghostEl.remove();
    drag.sourceRow?.classList.remove("dragging");
    this.treeEl
      .querySelectorAll(".tree-row.dragging")
      .forEach((el) => el.classList.remove("dragging"));
    document.body.classList.remove("is-dragging-tree");
    this.clearDropHighlights();
    this.treeDrag = null;
  }
}
