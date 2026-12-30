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

import { AiPanel, resolveAiToolPermissions } from "./ai.js";
import { DiffModal } from "./diff.js";
import { BlockEditor } from "./editor.js";
import { EditorFindController } from "./editor/find.js";
import { classifyAiEditOps } from "./editor/slash.js";
import { FolderView } from "./folder.js";
import { GraphView } from "./graph.js";
import { HistoryModal } from "./history.js";
import { escapeHtml } from "./inline.js";
import { QuickSwitcher } from "./links.js";
import { clearMathCache } from "./math.js";
import { clearMermaidCache, refreshMermaidTheme } from "./mermaid.js";
import { createAssetHandlers } from "./app/assets.js";
import { createConflictHandlers } from "./app/conflict.js";
import { FrobblyFabController, PondFrogController } from "./app/frobbly-fab.js";
import { createImageViewer } from "./app/image-viewer.js";
import { createToastController } from "./app/toast.js";
import {
  formatFullDateTime,
  formatRelativeTime,
} from "./app/relative-time.js";
import {
  createCloseGuard,
  createNavigationTracker,
  createSaveCoordinator,
  runGuardedNavigation,
} from "./app/save-queue.js";
import { initAutoScrollbars } from "./app/scrollbars.js";
import { SettingsModal, resolveUiDisplayPrefs } from "./app/settings.js";
import { createStatusHandlers } from "./app/status.js";
import {
  TimeOfDaySliderController,
  isLightTheme,
  normalizeTheme,
  themeWindowBgColor,
} from "./app/theme.js";
import { TitlebarController } from "./app/titlebar.js";
import { RawEditorController } from "./app/raw-window.js";
import { createOversizedDeleteGuard, utf8ByteLength } from "./app/oversized-delete.js";
import { offerRecoveryDraftsWith } from "./app/recovery-prompt.js";
import { createVaultOpsHandlers } from "./app/vault-ops.js";
import {
  WorkspaceMenuController,
  normalizeWorkspacePath,
  workspaceKey,
} from "./app/workspaces.js";
import { DocOutline } from "./outline.js";
import { ModalDialog, SidebarController } from "./sidebar.js";
import { TerminalPanel } from "./terminal.js";

function invoke(cmd, args = {}) {
  const tauriInvoke = window.__TAURI__?.core?.invoke;
  if (!tauriInvoke) {
    return Promise.reject(new Error("Tauri runtime API is unavailable"));
  }
  return tauriInvoke(cmd, args);
}

function serializeActiveBlocks(blocks) {
  return invoke("serialize_blocks_to_md", {
    blocks,
    relPath: state.currentFile || null,
    baseMd: typeof state.lastKnownDiskMd === "string" ? state.lastKnownDiskMd : null,
  });
}

function tauriListen(eventName, handler) {
  const listenFn = window.__TAURI__?.event?.listen;
  if (!listenFn) return Promise.resolve(() => {});
  return listenFn(eventName, handler);
}

const el = {
  appEl: document.getElementById("app"),
  vaultName: document.getElementById("vault-name"),
  btnVaultName: document.getElementById("btn-vault-name"),
  btnOpenFolder: document.getElementById("btn-open-folder"),
  btnNewNote: document.getElementById("btn-new-note"),
  btnNewFolder: document.getElementById("btn-new-folder"),
  btnRefreshVault: document.getElementById("btn-refresh-vault"),
  btnQuickOpen: document.getElementById("btn-quick-open"),
  btnToggleSidebar: document.getElementById("btn-toggle-sidebar"),
  btnNavBack: document.getElementById("btn-nav-back"),
  btnNavForward: document.getElementById("btn-nav-forward"),
  btnOpenSettings: document.getElementById("btn-open-settings"),
  btnToggleFormatBar: document.getElementById("btn-toggle-format-bar"),
  btnToggleWidth: document.getElementById("btn-toggle-width"),
  btnToggleFold: document.getElementById("btn-toggle-fold"),
  btnToggleRaw: document.getElementById("btn-toggle-raw"),
  btnHistory: document.getElementById("btn-history"),
  btnToggleReadMode: document.getElementById("btn-toggle-read-mode"),
  btnToggleGraph: document.getElementById("btn-toggle-graph"),
  btnToggleTerminal: document.getElementById("btn-toggle-terminal"),
  btnToggleAi: document.getElementById("btn-toggle-ai"),
  btnToggleTheme: document.getElementById("btn-toggle-theme"),
  frobblyWrap: document.getElementById("frobbly-wrap"),
  frobblyFrogSvg: document.getElementById("frobbly-frog-svg"),
  btnWelcomeStart: document.getElementById("btn-welcome-start"),
  btnWelcomeOpen: document.getElementById("btn-welcome-open"),
  btnWelcomeNew: document.getElementById("btn-welcome-new"),
  welcomeSubtitle: document.getElementById("welcome-subtitle"),
  welcomeView: document.getElementById("welcome-view"),
  folderView: document.getElementById("folder-view"),
  editorStage: document.getElementById("editor-stage"),
  editorFormatBar: document.getElementById("editor-format-bar"),
  editorScroll: document.getElementById("editor-scroll"),
  rawEditorView: document.getElementById("raw-editor-view"),
  workspaceBody: document.querySelector(".workspace-body"),
  titlebar: document.getElementById("titlebar"),
  canvasFrame: document.querySelector(".canvas-frame"),
  graphResizer: document.getElementById("graph-resizer"),
  graphSideHost: document.getElementById("graph-side-host"),
  graphView: document.getElementById("graph-view"),
  aiResizer: document.getElementById("ai-resizer"),
  aiPanel: document.getElementById("ai-panel"),
  workspace: document.querySelector(".workspace"),
  statusBar: document.getElementById("status-bar"),
  rawTextarea: document.getElementById("raw-textarea"),
  breadcrumb: document.getElementById("breadcrumb"),
  saveHistoryWrap: document.getElementById("save-history-wrap"),
  saveStatus: document.getElementById("save-status"),
  saveStatusTime: document.getElementById("btn-save-history"),
  docTitle: document.getElementById("doc-title"),
  blocksContainer: document.getElementById("blocks-container"),
  bottomClickZone: document.getElementById("bottom-click-zone"),
  backlinksSection: document.getElementById("backlinks-section"),
  backlinksToggle: document.getElementById("backlinks-toggle"),
  backlinksCount: document.getElementById("backlinks-count"),
  backlinksList: document.getElementById("backlinks-list"),
  conflictBanner: document.getElementById("external-conflict-banner"),
  conflictBannerText: document.getElementById("conflict-banner-text"),
  btnConflictDiff: document.getElementById("btn-conflict-diff"),
  btnConflictKeep: document.getElementById("btn-conflict-keep"),
  btnConflictReload: document.getElementById("btn-conflict-reload"),
  statusGitBranch: document.getElementById("status-git-branch"),
  statusGitBranchName: document.getElementById("status-git-branch-name"),
  statusModeBtn: document.getElementById("status-mode-btn"),
  statusSelectionBadge: document.getElementById("status-selection-badge"),
  statusWords: document.getElementById("status-words"),
  statusChars: document.getElementById("status-chars"),
  statusTokens: document.getElementById("status-tokens"),
  statusReadtime: document.getElementById("status-readtime"),
  assetPreviewModal: document.getElementById("asset-preview-modal"),
  assetPreviewTitle: document.getElementById("asset-preview-title"),
  assetPreviewImg: document.getElementById("asset-preview-img"),
  assetPreviewCopy: document.getElementById("asset-preview-copy"),
  assetPreviewClose: document.getElementById("asset-preview-close"),
  assetPreviewDone: document.getElementById("asset-preview-done"),
  imageViewerOverlay: document.getElementById("image-viewer-overlay"),
  toast: document.getElementById("toast"),
};

const ZOOM_MIN_PERCENT = 50;
const ZOOM_MAX_PERCENT = 200;
const ZOOM_STEP_PERCENT = 10;
const ZOOM_DEFAULT_PERCENT = 100;
const FORMAT_BAR_STORAGE_KEY = "skillweaver.formatBarVisible";
const EDITOR_WIDTH_STORAGE_KEY = "skillweaver.editorWidthMode";
const REDUCE_ANIMATIONS_STORAGE_KEY = "skillweaver.reduceAnimations";
const LEGACY_PERFORMANCE_MODE_STORAGE_KEY = "skillweaver.performanceMode";

function loadFormatBarVisible() {
  try {
    return localStorage.getItem(FORMAT_BAR_STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

function loadEditorWidthMode() {
  try {
    return localStorage.getItem(EDITOR_WIDTH_STORAGE_KEY) === "wide" ? "wide" : "default";
  } catch {
    return "default";
  }
}

function loadPerformanceMode() {
  try {
    const next = localStorage.getItem(REDUCE_ANIMATIONS_STORAGE_KEY);
    if (next !== null) return next === "true";
    return localStorage.getItem(LEGACY_PERFORMANCE_MODE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const state = {
  prefs: {
    last_folder: null,
    last_file: null,
    theme: "morning",
    sidebar_width: 240,
    sidebar_collapsed: false,
    outline_width: 236,
    terminal_height: 240,
    ai_panel_width: 340,
    ai_panel_open: false,
    zoom_percent: ZOOM_DEFAULT_PERCENT,
    zoom_schema_version: 1,
    close_to_tray: true,
    launch_at_login: false,
    ai_enable_vault_tools: null,
    ai_enable_web_search: null,
    format_bar_visible: null,
    editor_width_mode: null,
    reduce_animations: null,
    read_mode: false,
    workspaces: [],
    last_files_by_workspace: {},
    collapsed_headings: {},
  },
  vault: null,
  currentFile: null,
  currentFolderView: null,
  rawMode: false,
  readMode: false,
  readModeHintTimer: null,
  formatBarVisible: loadFormatBarVisible(),
  editorWidthMode: loadEditorWidthMode(),
  performanceMode: loadPerformanceMode(),
  graphDisplayMode: "closed", // "closed" | "side" | "fullscreen"
  activatingVault: false,
  isDirty: false,
  statusMetricsTimer: null,
  statusSelectionTimer: null,
  lastKnownDiskHash: null,
  lastKnownMtimeMs: null,
  lastKnownDiskMd: null,
  externalConflict: null,
  cachedDocMetrics: null,
  docMetricsDirty: true,
  saveTimer: null,
  syncStatusTimer: null,
  zoomSaveTimer: null,
  toastTimer: null,
  fsEventQueueRunning: false,
  pendingFsEvent: null,
  deferredHotReloadTimer: null,
  deferredAiRefreshTimer: null,
  backlinksRequestSeq: 0,
};

const navTracker = createNavigationTracker(() => state.vault?.root_path || "");

function isGraphOpen() {
  return state.graphDisplayMode === "side" || state.graphDisplayMode === "fullscreen";
}

function isGraphSide() {
  return state.graphDisplayMode === "side";
}

function isGraphFullscreen() {
  return state.graphDisplayMode === "fullscreen";
}

const MIN_READABLE_NOTE_PANE_PX = 420;
const MIN_SIDE_GRAPH_PX = 260;
const SIDE_GRAPH_RESIZER_PX = 4;

function syncSideGraphLayout() {
  if (!el.graphSideHost) return;
  if (!isGraphSide() || !state.vault || el.graphSideHost.hidden) {
    el.graphSideHost.classList.remove("is-overlay");
    return;
  }
  const desired = Math.min(560, Math.max(MIN_SIDE_GRAPH_PX, Number(state.prefs.ai_panel_width) || 340));
  const frameW =
    el.canvasFrame?.clientWidth ||
    (typeof window !== "undefined" ? window.innerWidth : 1180) ||
    1180;
  const availForGraph = frameW - MIN_READABLE_NOTE_PANE_PX - SIDE_GRAPH_RESIZER_PX;
  const wasOverlay = el.graphSideHost.classList.contains("is-overlay");
  const prevWidth = el.graphSideHost.style.width;
  if (availForGraph < MIN_SIDE_GRAPH_PX) {
    const overlayW = Math.min(desired, Math.max(MIN_SIDE_GRAPH_PX, Math.floor(frameW * 0.88)));
    el.graphSideHost.classList.add("is-overlay");
    el.graphSideHost.style.width = `${overlayW}px`;
    if (el.graphResizer) el.graphResizer.hidden = true;
  } else {
    const dockedW = Math.min(desired, availForGraph);
    el.graphSideHost.classList.remove("is-overlay");
    el.graphSideHost.style.width = `${dockedW}px`;
    if (el.graphResizer) el.graphResizer.hidden = false;
  }
  const nowOverlay = el.graphSideHost.classList.contains("is-overlay");
  if (
    typeof graphView !== "undefined" &&
    graphView.isOpen &&
    (wasOverlay !== nowOverlay || prevWidth !== el.graphSideHost.style.width)
  ) {
    graphView.resizeCanvas();
    graphView.scheduleDraw();
  }
}

function syncAiPanelLayout() {
  if (!el.aiPanel) return;
  if (typeof aiPanel === "undefined" || !aiPanel.isOpen() || el.aiPanel.hidden) {
    el.aiPanel.classList.remove("is-overlay");
    return;
  }
  const desired = Math.min(560, Math.max(MIN_SIDE_GRAPH_PX, Number(state.prefs.ai_panel_width) || 340));
  const frameW =
    el.canvasFrame?.clientWidth ||
    (typeof window !== "undefined" ? window.innerWidth : 1180) ||
    1180;
  const availForPanel = frameW - MIN_READABLE_NOTE_PANE_PX - SIDE_GRAPH_RESIZER_PX;
  if (availForPanel < MIN_SIDE_GRAPH_PX) {
    const overlayW = Math.min(desired, Math.max(MIN_SIDE_GRAPH_PX, Math.floor(frameW * 0.88)));
    el.aiPanel.classList.add("is-overlay");
    el.aiPanel.style.width = `${overlayW}px`;
    if (el.aiResizer) el.aiResizer.hidden = true;
  } else {
    const dockedW = Math.min(desired, availForPanel);
    el.aiPanel.classList.remove("is-overlay");
    el.aiPanel.style.width = `${dockedW}px`;
    if (el.aiResizer) el.aiResizer.hidden = false;
  }
  if (typeof toastController !== "undefined" && toastController.isVisible()) {
    toastController.syncPosition();
  }
}

function setRightDrawerWidth(width) {
  const clamped = Math.min(560, Math.max(MIN_SIDE_GRAPH_PX, Number(width) || 340));
  if (el.graphSideHost && !isGraphSide()) {
    el.graphSideHost.style.width = `${clamped}px`;
  }
  if (typeof aiPanel !== "undefined" && aiPanel.isOpen()) {
    syncAiPanelLayout();
  } else {
    aiPanel.setWidth(clamped);
  }
  if (isGraphSide()) {
    syncSideGraphLayout();
  }
}

const toastController = createToastController({
  toastEl: el.toast,
  frobblyWrapEl: el.frobblyWrap,
  frobblyBtnEl: el.btnToggleAi,
  workspaceBodyEl: document.querySelector(".workspace-body"),
  workspaceEl: el.workspace,
  statusBarEl: el.statusBar,
  aiPanelEl: el.aiPanel,
  graphSideHostEl: el.graphSideHost,
  graphViewEl: el.graphView,
});

function showToast(message, isError = false, opts = null) {
  toastController.show(message, isError, opts);
}

let lastSaveStatusKey = null;
let lastSaveTimeHtml = null;
let lastSaveTimeTitle = null;

function updateSaveStatusTimestamp() {
  if (!el.saveStatusTime) return;
  if (!state.currentFile || lastSaveStatusKey !== "saved" || !state.lastKnownMtimeMs) {
    el.saveStatusTime.hidden = true;
    if (lastSaveTimeHtml !== "") {
      el.saveStatusTime.innerHTML = "";
      lastSaveTimeHtml = "";
    }
    lastSaveTimeTitle = null;
    return;
  }
  const full = formatRelativeTime(state.lastKnownMtimeMs);
  const short = formatRelativeTime(state.lastKnownMtimeMs, Date.now(), { short: true });
  const fullDate = formatFullDateTime(state.lastKnownMtimeMs);
  if (!full) {
    el.saveStatusTime.hidden = true;
    if (lastSaveTimeHtml !== "") {
      el.saveStatusTime.innerHTML = "";
      lastSaveTimeHtml = "";
    }
    lastSaveTimeTitle = null;
    return;
  }
  const nextHtml = `<span class="save-time-full">&middot; ${escapeHtml(full)}</span><span class="save-time-short">&middot; ${escapeHtml(short)}</span>`;
  const nextTitle = fullDate ? `${fullDate} · See older versions (Alt+H)` : "See older versions (Alt+H)";
  if (nextHtml !== lastSaveTimeHtml) {
    el.saveStatusTime.innerHTML = nextHtml;
    lastSaveTimeHtml = nextHtml;
  }
  if (nextTitle !== lastSaveTimeTitle) {
    el.saveStatusTime.title = nextTitle;
    lastSaveTimeTitle = nextTitle;
  }
  el.saveStatusTime.hidden = false;
}

function setSaveStatus(mode) {
  const nextKey = state.currentFile ? mode : "__empty__";
  if (nextKey === lastSaveStatusKey && state.syncStatusTimer === null && mode !== "synced") {
    if (mode === "saved") updateSaveStatusTimestamp();
    return;
  }
  lastSaveStatusKey = nextKey;
  clearTimeout(state.syncStatusTimer);
  state.syncStatusTimer = null;
  el.saveStatus.classList.remove("unsaved", "saving", "synced", "conflict", "failed");

  if (el.saveHistoryWrap) {
    el.saveHistoryWrap.hidden = !state.currentFile && !state.vault;
  }

  if (!state.currentFile) {
    el.saveStatus.innerHTML = "";
    if (el.saveStatusTime) {
      if (state.vault) {
        el.saveStatusTime.innerHTML = "Older versions";
        el.saveStatusTime.title = "See older versions (Alt+H)";
        el.saveStatusTime.hidden = false;
      } else {
        el.saveStatusTime.hidden = true;
        el.saveStatusTime.innerHTML = "";
      }
    }
    return;
  }
  const setLabel = (text) => {
    el.saveStatus.innerHTML = `<span class="save-status-dot" aria-hidden="true"></span><span>${escapeHtml(text)}</span>`;
  };
  if (mode === "unsaved") {
    setLabel("Unsaved");
    el.saveStatus.classList.add("unsaved");
    updateSaveStatusTimestamp();
  } else if (mode === "saving") {
    setLabel("Saving...");
    el.saveStatus.classList.add("saving");
    updateSaveStatusTimestamp();
  } else if (mode === "conflict") {
    setLabel("Conflict");
    el.saveStatus.classList.add("conflict");
    updateSaveStatusTimestamp();
  } else if (mode === "failed") {
    el.saveStatus.innerHTML = `<span class="save-status-dot" aria-hidden="true"></span><span>Not saved</span><button type="button" class="save-retry-btn" data-action="retry-save">Retry now</button>`;
    el.saveStatus.classList.add("failed");
    updateSaveStatusTimestamp();
  } else if (mode === "synced") {
    setLabel("Synced from disk");
    el.saveStatus.classList.add("synced");
    updateSaveStatusTimestamp();
    state.syncStatusTimer = setTimeout(() => {
      state.syncStatusTimer = null;
      if (state.currentFile && !state.isDirty && !state.externalConflict) {
        lastSaveStatusKey = null;
        setSaveStatus("saved");
      }
    }, 2400);
  } else {
    setLabel("Saved");
    updateSaveStatusTimestamp();
  }
}

function foldKey(relPath) {
  const root = state.vault?.root_path || "";
  return `${root}::${relPath}`;
}

async function persistPrefs() {
  try {
    await invoke("save_ui_prefs", { prefs: state.prefs });
  } catch (err) {
    console.error("Failed to save prefs:", err);
  }
}

function applyTheme(theme, { syncNativeBg = true } = {}) {
  const normalized = normalizeTheme(theme);
  const baseMode = isLightTheme(normalized) ? "light" : "dark";
  state.prefs.theme = normalized;
  document.documentElement.setAttribute("data-time", normalized);
  document.documentElement.setAttribute("data-theme", baseMode);
  if (typeof todSlider !== "undefined") {
    todSlider.setTheme(normalized);
  }
  if (typeof settingsModal !== "undefined") {
    settingsModal.syncState();
  }
  if (syncNativeBg) {
    try {
      const win = window.__TAURI__?.window?.getCurrentWindow?.();
      if (win && typeof win.setBackgroundColor === "function") {
        win.setBackgroundColor(themeWindowBgColor(normalized)).catch(() => {});
      }
    } catch {
      // Ignore native background sync errors outside Tauri runtime
    }
  }
  refreshMermaidTheme();
  if (typeof graphView !== "undefined") {
    graphView._cachedThemeKey = null;
    if (isGraphOpen()) {
      graphView.renderLegend();
      graphView.renderSideFooter();
      graphView.draw();
    }
  }
}

function clampZoomPercent(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return ZOOM_DEFAULT_PERCENT;
  return Math.min(ZOOM_MAX_PERCENT, Math.max(ZOOM_MIN_PERCENT, n));
}

function schedulePersistZoom() {
  clearTimeout(state.zoomSaveTimer);
  state.zoomSaveTimer = setTimeout(() => {
    state.zoomSaveTimer = null;
    persistPrefs();
  }, 200);
}

function applyNoteZoomCss(percent) {
  const next = clampZoomPercent(percent);
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.style?.setProperty?.("--sw-note-zoom", String(next / 100));
    if (next === 100) {
      delete document.documentElement.dataset.noteZoomed;
    } else {
      document.documentElement.dataset.noteZoomed = "1";
    }
  }
  if (typeof editor !== "undefined" && editor?.handleNoteZoomChange) {
    editor.handleNoteZoomChange();
  }
  if (typeof docOutline !== "undefined" && docOutline?.invalidateOffsets) {
    docOutline.invalidateOffsets();
  }
  return next;
}

async function applyZoom(percent, { persist = true, toast = true, toastLabel = null } = {}) {
  const next = applyNoteZoomCss(percent);
  state.prefs.zoom_percent = next;
  try {
    await invoke("set_window_zoom", { zoomPercent: next });
    if (toast) {
      showToast(toastLabel || `Zoom: ${next}%`);
    }
    if (persist) {
      schedulePersistZoom();
    }
  } catch (err) {
    if (toast) showToast(`Zoom failed: ${err}`, true);
  }
}

function stepZoom(delta) {
  const current = clampZoomPercent(state.prefs.zoom_percent);
  const next = clampZoomPercent(current + delta);
  if (next === current) {
    const edge = next <= ZOOM_MIN_PERCENT ? "Min" : "Max";
    showToast(`Zoom: ${next}% (${edge})`);
    return;
  }
  applyZoom(next, { persist: true, toast: true });
}

function resetZoom() {
  applyZoom(ZOOM_DEFAULT_PERCENT, {
    persist: true,
    toast: true,
    toastLabel: `Zoom: ${ZOOM_DEFAULT_PERCENT}% (Reset)`,
  });
}


const assets = createAssetHandlers({ state, el, invoke, showToast });
assets.bindAssetPreviewListeners();

const modal = new ModalDialog(
  document.getElementById("input-modal"),
  document.getElementById("input-modal-title"),
  document.getElementById("input-modal-desc"),
  document.getElementById("input-modal-field"),
  document.getElementById("input-modal-cancel"),
  document.getElementById("input-modal-confirm"),
  document.getElementById("input-modal-alt")
);

const sidebar = new SidebarController(
  {
    treeEl: document.getElementById("file-tree"),
    contextMenuEl: document.getElementById("context-menu"),
    sidebarEl: document.getElementById("sidebar"),
    resizerEl: document.getElementById("sidebar-resizer"),
    vaultHeaderEl: document.querySelector(".sidebar-header"),
  },
  {
    onOpenFile: (relPath) => openNote(relPath),
    onOpenAsset: (relPath) => assets.openAssetPreview(relPath),
    onCopyAssetMarkdown: (relPath) => assets.copyAssetMarkdown(relPath),
    onOpenFolder: (relDir) => openFolderView(relDir),
    onNewNote: (folderRel) => vaultOps.promptCreateNote(folderRel),
    onNewFolder: (folderRel) => vaultOps.promptCreateFolder(folderRel),
    onRename: (node) => vaultOps.promptRenameEntry(node),
    onDelete: (node) => vaultOps.promptDeleteEntry(node),
    onMoveEntry: (node, targetFolder) => vaultOps.handleMoveEntry(node, targetFolder),
    onCopyPath: (node) => vaultOps.copyEntryPath(node),
    onPasteEntry: (node) => vaultOps.pasteEntryInto(node),
    onClipboardNotice: (mode, node) =>
      showToast(mode === "cut" ? `Cut ${node.rel_path}` : `Copied ${node.rel_path}. Right-click empty space to paste.`),
    onLoadDirChildren: (relDir) => invoke("list_dir_children", { relDir }),
    onResizeEnd: (width) => {
      state.prefs.sidebar_width = width;
      status.fitBreadcrumb?.();
      persistPrefs();
    },
  }
);

const folderView = new FolderView(
  {
    containerEl: el.folderView,
  },
  {
    onOpenNote: (relPath) => openNote(relPath),
    onOpenFolder: (relDir) => openFolderView(relDir),
    onCreateNote: (folderRel, templateFile) => vaultOps.promptCreateNote(folderRel, templateFile),
    onCreateFolder: (folderRel) => vaultOps.promptCreateFolder(folderRel),
    onSaveProperties: (folderRel, properties) =>
      invoke("save_folder_properties", { folderRel, properties }),
    onSaveTemplate: async ({ folderRel, fileName, name, description, body }) => {
      await invoke("save_folder_template", {
        folderRel,
        fileName,
        name,
        description,
        body,
      });
      await refreshCurrentFolderView();
      showToast(`Saved template "${name}"`);
    },
    onDeleteTemplate: async (folderRel, fileName) => {
      await invoke("delete_folder_template", { folderRel, fileName });
      await refreshCurrentFolderView();
      showToast("Deleted template");
    },
    onShowToast: (msg, isError) => showToast(msg, isError),
  }
);

const imageViewer = createImageViewer({
  overlayEl: el.imageViewerOverlay,
  scrollContainerEl: el.editorScroll,
});

const editor = new BlockEditor(
  {
    containerEl: el.blocksContainer,
    selectionToolbarEl: document.getElementById("selection-toolbar"),
    boldBtn: document.getElementById("btn-sel-bold"),
    italicBtn: document.getElementById("btn-sel-italic"),
    strikeBtn: document.getElementById("btn-sel-strike"),
    inlineCodeBtn: document.getElementById("btn-sel-code"),
    highlightBtn: document.getElementById("btn-sel-highlight"),
    colorSelBtn: document.getElementById("btn-sel-color"),
    inlineAiSelBtn: document.getElementById("btn-sel-inline-ai"),
    askAiSelBtn: document.getElementById("btn-sel-ai"),
    formatBarEl: el.editorFormatBar,
    fmtUndoBtn: document.getElementById("fmt-undo"),
    fmtRedoBtn: document.getElementById("fmt-redo"),
    fmtHeadingBtn: document.getElementById("fmt-heading-btn"),
    fmtHeadingLabel: document.getElementById("fmt-heading-label"),
    fmtBoldBtn: document.getElementById("fmt-bold"),
    fmtItalicBtn: document.getElementById("fmt-italic"),
    fmtStrikeBtn: document.getElementById("fmt-strike"),
    fmtHighlightBtn: document.getElementById("fmt-highlight"),
    fmtColorBtn: document.getElementById("fmt-color"),
    fmtCodeBtn: document.getElementById("fmt-code"),
    fmtMathBtn: document.getElementById("fmt-math"),
    fmtLinkBtn: document.getElementById("fmt-link"),
    fmtBulletBtn: document.getElementById("fmt-bullet"),
    fmtNumberedBtn: document.getElementById("fmt-numbered"),
    fmtTodoBtn: document.getElementById("fmt-todo"),
    fmtCodeBlockBtn: document.getElementById("fmt-code-block"),
    fmtMathBlockBtn: document.getElementById("fmt-math-block"),
    fmtTableBtn: document.getElementById("fmt-table"),
    fmtImageBtn: document.getElementById("fmt-image"),
    fmtImageInput: document.getElementById("fmt-image-input"),
    fmtMoreBtn: document.getElementById("fmt-more-btn"),
    mathPopoverEl: document.getElementById("math-popover"),
    mathPopoverInput: document.getElementById("math-popover-input"),
    mathPopoverPreview: document.getElementById("math-popover-preview"),
    mathPopoverApply: document.getElementById("math-popover-apply"),
    mathPopoverCancel: document.getElementById("math-popover-cancel"),
    mathPopoverDelete: document.getElementById("math-popover-delete"),
    linkPopoverEl: document.getElementById("link-popover"),
    slashPopoverEl: document.getElementById("slash-popover"),
    blockMenuEl: document.getElementById("block-menu"),
    blockSelectionBarEl: document.getElementById("block-selection-bar"),
    blockSelectionCountEl: document.getElementById("block-sel-count"),
    blocksInlineAiBtn: document.getElementById("btn-blocks-inline-ai"),
    blocksAskAiBtn: document.getElementById("btn-blocks-ask-ai"),
    blocksColorBtn: document.getElementById("btn-blocks-color"),
    blocksOutdentBtn: document.getElementById("btn-blocks-outdent"),
    blocksDupBtn: document.getElementById("btn-blocks-dup"),
    blocksDelBtn: document.getElementById("btn-blocks-del"),
    blocksClearBtn: document.getElementById("btn-blocks-clear"),
    blockMarqueeEl: document.getElementById("block-marquee"),
  },
  {
    getPages: () => state.vault?.pages || [],
    onParseMarkdown: (rawMd) => invoke("parse_raw_markdown", { rawMd }),
    onDirty: (source = "auto", meta = null) => {
      if (state.activatingVault) return;
      state.docMetricsDirty = true;
      historyModal?.invalidatePreview?.("Note edited in the editor. Click Refresh before restoring.");
      scheduleAutoSave(source);
      const largeNote = editor.blocks.length > 300;
      status.scheduleStatusMetricsUpdate(largeNote ? 240 : 120, meta);
      docOutline.scheduleRefresh(largeNote ? 300 : 180, meta);
    },
    onOpenLink: (target) => vaultOps.handleOpenLink(target),
    onCreatePage: (name) => vaultOps.createPageFromAutocomplete(name),
    onCollapseChange: (indices) => {
      if (!state.currentFile) return;
      const key = foldKey(state.currentFile);
      if (indices.length) {
        state.prefs.collapsed_headings[key] = indices;
      } else {
        delete state.prefs.collapsed_headings[key];
      }
      status.syncFoldButton();
      docOutline.refresh();
      persistPrefs();
    },
    onSavePastedImage: async (dataUrl) => {
      try {
        const res = await invoke("save_pasted_image", {
          currentRel: state.currentFile,
          dataUrl,
        });
        assets.imageCacheRemember(assets.imageCacheKey(res.src), res.data_url);
        if (Array.isArray(res.tree) && state.vault) {
          state.vault.tree = res.tree;
          sidebar.setTree(res.tree, state.currentFile);
        }
        return res.src;
      } catch (err) {
        showToast(`Failed to paste image: ${err}`, true);
        return null;
      }
    },
    onResolveImageUrl: async (src) => {
      if (!src) return "";
      const s = String(src).trim();
      const lower = s.toLowerCase();
      if (
        lower.startsWith("https://") ||
        lower.startsWith("http://") ||
        s.startsWith("//")
      ) {
        return "";
      }
      if (lower.startsWith("data:")) {
        return /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,/i.test(s) ? s : "";
      }
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
        return "";
      }
      const key = assets.imageCacheKey(s);
      const cached = assets.imageCacheRead(key);
      if (cached) return cached;
      await assets.waitAssetOpQueue();
      const dataUrl = await invoke("read_image_data_url", {
        currentRel: state.currentFile,
        src: s,
      });
      assets.imageCacheRemember(key, dataUrl);
      return dataUrl;
    },
    onLoadRemoteImage: async (url) => invoke("fetch_remote_image", { url }),
    getCachedImageUrl: (src) => {
      if (!src) return "";
      const s = String(src).trim();
      const lower = s.toLowerCase();
      if (
        lower.startsWith("https://") ||
        lower.startsWith("http://") ||
        s.startsWith("//") ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)
      ) {
        return "";
      }
      return assets.imageCacheRead(assets.imageCacheKey(s)) || "";
    },
    onImagesRemoved: (srcs) => {
      const noteRel = state.currentFile;
      if (!state.vault || !srcs?.length) return;
      assets.enqueueAssetOp(async () => {
        let latestTree = null;
        for (const src of srcs) {
          try {
            const res = await invoke("trash_unused_asset", { currentRel: noteRel, src });
            if (res?.changed && Array.isArray(res.tree)) {
              latestTree = res.tree;
            }
          } catch {
            // Ignore missing or external assets
          }
        }
        if (latestTree && state.vault) {
          state.vault.tree = latestTree;
          sidebar.setTree(latestTree, state.currentFile);
        }
      });
    },
    onImagesRestored: (srcs) => {
      const noteRel = state.currentFile;
      if (!state.vault || !srcs?.length) return;
      assets.enqueueAssetOp(async () => {
        let latestTree = null;
        for (const src of srcs) {
          try {
            const res = await invoke("restore_trashed_asset", { currentRel: noteRel, src });
            if (res?.changed && Array.isArray(res.tree)) {
              latestTree = res.tree;
            }
          } catch {
            // Ignore restore miss
          }
        }
        if (latestTree && state.vault) {
          state.vault.tree = latestTree;
          sidebar.setTree(latestTree, state.currentFile);
        }
      });
    },
    searchPagesRemote: (q) => invoke("search_pages_quick", { query: q, limit: 25 }),
    invoke,
    getCurrentFile: () => state.currentFile,
    onOpenAiSettings: async () => {
      await aiPanel.open();
      aiPanel.toggleSettings(true);
    },
    ensureBulkAiRollbackReady: () => ensureBulkAiRollbackReady(),
    onConfirmOversizedDelete: (info) => confirmOversizedDelete(info),
    getDocContext: () => ({
      vaultRoot: state.vault?.root_path || null,
      currentFile: state.currentFile || null,
      rawMode: Boolean(state.rawMode),
      activatingVault: Boolean(state.activatingVault),
      hasConflict: Boolean(state.externalConflict),
    }),
    onReadOnlyBlocked: (msg) => notifyReadModeBlocked(msg || undefined),
    onOpenImageViewer: (payload) => imageViewer.open(payload),
    onContinueInlineAiInSidebar: (payload) => aiPanel.continueFromInlineAi(payload),
    isAiSidebarStreaming: () => aiPanel.isStreaming,
    onAskAiBlock: (block) => aiPanel.attachBlock(block),
    onAskAiBlocks: (blocks) => aiPanel.focusOnHighlightedBlocks(blocks),
    onAskAiSelection: (selCtx) => aiPanel.attachSelection(selCtx),
    onCopyBlockLink: (bid) => vaultOps.copyBlockLink(bid),
    onToast: (msg, isErr) => showToast(msg, isErr),
    onBlockSelectionChange: (blocks) => {
      aiPanel.syncLiveSelection(blocks);
      status.updateStatusBarMetrics();
    },
  }
);

const editorFind = new EditorFindController(editor, {
  barEl: document.getElementById("editor-find-bar"),
  inputEl: document.getElementById("editor-find-input"),
  countEl: document.getElementById("editor-find-count"),
  prevBtn: document.getElementById("editor-find-prev"),
  nextBtn: document.getElementById("editor-find-next"),
  closeBtn: document.getElementById("editor-find-close"),
  isRawMode: () => Boolean(state.rawMode),
  getRawEditor: () => rawEditor,
});

const rawEditor = new RawEditorController({
  textarea: el.rawTextarea,
  barEl: document.getElementById("raw-window-bar"),
  infoEl: document.getElementById("raw-window-info"),
  prevBtn: document.getElementById("raw-window-prev"),
  nextBtn: document.getElementById("raw-window-next"),
  onGuardReject: () => !state.rawMode || state.activatingVault,
  onReadOnlyBlocked: (msg) => notifyReadModeBlocked(msg || undefined),
  onConfirmOversizedDelete: (info) => confirmOversizedDelete(info),
  onToast: (msg, isErr) => showToast(msg, isErr),
  writeClipboardText: async (text) => {
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(String(text ?? ""));
  },
  getDocContext: () => ({
    vaultRoot: state.vault?.root_path || null,
    currentFile: state.currentFile || null,
    rawMode: Boolean(state.rawMode),
    activatingVault: Boolean(state.activatingVault),
    hasConflict: Boolean(state.externalConflict),
  }),
  onChange: () => {
    state.docMetricsDirty = true;
    historyModal?.invalidatePreview?.("Note edited in raw mode. Click Refresh before restoring.");
    scheduleAutoSave();
    status.scheduleStatusMetricsUpdate();
  },
});

const docOutline = new DocOutline(
  {
    minimapEl: document.getElementById("doc-outline-minimap"),
    ticksEl: document.getElementById("doc-outline-ticks"),
    popoverEl: document.getElementById("doc-outline-popover"),
    panelEl: document.getElementById("doc-outline-panel"),
    resizerEl: document.getElementById("outline-resizer"),
    scrollEl: el.editorScroll,
    blocksContainerEl: el.blocksContainer,
  },
  {
    getBlocks: () => editor.getBlocksReadOnly(),
    getCollapsedIds: () => editor.collapsedIds,
    getCachedMetrics: () => state.cachedDocMetrics,
    getTopVisibleBlockIndex: () => editor.getTopVisibleBlockIndex?.(),
    onJumpToBlock: (idx) => editor.scrollToBlockIndex(idx),
    onToggleHeadingCollapse: (blockId) => editor.toggleHeadingCollapse(blockId),
    onResizeEnd: (width) => {
      state.prefs.outline_width = width;
      persistPrefs();
    },
  }
);

el.welcomeView?.addEventListener("contextmenu", (e) => {
  if (!state.vault || el.welcomeView.hidden) return;
  e.preventDefault();
  sidebar.openRootContextMenu(e.clientX, e.clientY);
});

const aiPanel = new AiPanel(
  {
    panelEl: document.getElementById("ai-panel"),
    resizerEl: document.getElementById("ai-resizer"),
    toggleBtn: el.btnToggleAi,
    historyBtn: document.getElementById("ai-btn-history"),
    historyDrawerEl: document.getElementById("ai-history-drawer"),
    newChatBtn: document.getElementById("ai-btn-new-chat"),
    historySearchEl: document.getElementById("ai-history-search"),
    historyListEl: document.getElementById("ai-history-list"),
    skillsBtn: document.getElementById("ai-btn-skills"),
    skillsDrawerEl: document.getElementById("ai-skills-drawer"),
    modelBadgeEl: document.getElementById("ai-model-badge"),
    modelPopoverEl: document.getElementById("ai-model-popover"),
    settingsBtn: document.getElementById("ai-btn-settings"),
    clearBtn: document.getElementById("ai-btn-clear"),
    closeBtn: document.getElementById("ai-btn-close"),
    settingsDrawerEl: document.getElementById("ai-settings-drawer"),
    profilesListEl: document.getElementById("ai-profiles-list"),
    addProfileBtn: document.getElementById("ai-btn-add-profile"),
    profileFormEl: document.getElementById("ai-profile-form"),
    profileNameInput: document.getElementById("ai-profile-name"),
    providerSelect: document.getElementById("ai-provider"),
    apiKeyInput: document.getElementById("ai-api-key"),
    toggleKeyVisBtn: document.getElementById("ai-toggle-key"),
    baseUrlInput: document.getElementById("ai-base-url"),
    modelInput: document.getElementById("ai-model"),
    pickModelBtn: document.getElementById("ai-btn-pick-model"),
    fetchModelsBtn: document.getElementById("ai-btn-fetch-models"),
    cancelProfileBtn: document.getElementById("ai-cancel-profile"),
    saveSettingsBtn: document.getElementById("ai-save-settings"),
    webSearchProviderSelect: document.getElementById("ai-web-search-provider"),
    webSearchKeyField: document.getElementById("ai-web-search-key-field"),
    webSearchApiKeyInput: document.getElementById("ai-web-search-api-key"),
    toggleWebSearchKeyBtn: document.getElementById("ai-toggle-web-search-key"),
    webSearchUrlField: document.getElementById("ai-web-search-url-field"),
    webSearchBaseUrlInput: document.getElementById("ai-web-search-base-url"),
    testWebSearchBtn: document.getElementById("ai-test-web-search"),
    saveWebSearchBtn: document.getElementById("ai-save-web-search"),
    webSearchStatusEl: document.getElementById("ai-web-search-status"),
    vaultBannerEl: document.getElementById("ai-vault-banner"),
    turnRailEl: document.getElementById("ai-turn-rail"),
    turnPreviewEl: document.getElementById("ai-turn-preview"),
    messagesEl: document.getElementById("ai-messages"),
    chipsEl: document.getElementById("ai-context-chips"),
    mentionPopoverEl: document.getElementById("ai-mention-popover"),
    inputEl: document.getElementById("ai-input"),
    sendBtn: document.getElementById("ai-send-btn"),
    stopBtn: document.getElementById("ai-stop-btn"),
  },
  {
    invoke,
    getCurrentContext: () => ({
      vaultPath: state.vault?.root_path || "",
      vaultName: state.vault?.root_name || "",
      pages: state.vault?.pages || [],
      currentFile: state.currentFile,
      blocks: state.currentFile ? editor.getBlocks() : [],
      selectedBlocks: state.currentFile ? editor.getSelectedBlocksForAi() : [],
    }),
    onResizeEnd: (width) => {
      state.prefs.ai_panel_width = width;
      if (el.graphSideHost) {
        el.graphSideHost.style.width = `${width}px`;
      }
      persistPrefs();
    },
    onApplyEdits: async (ops, sourceFile = null) => {
      if (state.readMode) {
        notifyReadModeBlocked("Read Mode is on. Frobbly cannot edit this note until you turn Read Mode off.");
        return { ok: false, blocked: true };
      }
      const targetVault = state.vault?.root_path || "";
      if (state.activatingVault) {
        return { ok: false, cancelled: true };
      }
      if (sourceFile && state.currentFile !== sourceFile) {
        const targetLower = sourceFile.toLowerCase();
        let matchedPage = (state.vault?.pages || []).find(
          (p) => (p.rel_path || "").toLowerCase() === targetLower
        );
        if (!matchedPage && state.vault?.tree_lazy) {
          const candidates = await invoke("search_pages_quick", { query: sourceFile, limit: 10 }).catch(() => []);
          if (state.activatingVault || (state.vault?.root_path || "") !== targetVault) {
            return { ok: false, cancelled: true };
          }
          matchedPage = candidates.find((p) => (p.rel_path || "").toLowerCase() === targetLower);
        }
        if (!matchedPage) {
          showToast(`Target note "${sourceFile}" no longer exists`, true);
          return { ok: false };
        }
        const confirmed = await modal.confirm({
          title: "Switch Note to Apply Edits?",
          description: `These edits were generated for "${matchedPage.rel_path}", while "${state.currentFile || "no note"}" is currently open. Switch to "${matchedPage.rel_path}" and apply them?`,
          confirmLabel: "Switch & Apply",
          danger: false,
        });
        if (!confirmed || state.activatingVault || (state.vault?.root_path || "") !== targetVault) {
          return { ok: false, cancelled: true };
        }
        await openNote(matchedPage.rel_path);
        if ((state.vault?.root_path || "") !== targetVault || state.currentFile !== matchedPage.rel_path) {
          return { ok: false };
        }
        if (state.rawMode) {
          state.rawMode = false;
          updateViewVisibility();
        }
      }
      if (!state.currentFile || state.rawMode || isGraphFullscreen()) {
        showToast("Switch to a note in block view to apply edits", true);
        return { ok: false };
      }
      const { isBulk } = classifyAiEditOps(ops, editor.blocks);
      const targetFile = state.currentFile;
      const startRev = editor.getDocRevision();
      if (isBulk) {
        const ready = await ensureBulkAiRollbackReady();
        if (
          !ready ||
          state.activatingVault ||
          (state.vault?.root_path || "") !== targetVault ||
          state.currentFile !== targetFile ||
          state.rawMode ||
          editor.getDocRevision() !== startRev
        ) {
          return { ok: false, cancelled: true };
        }
      }
      const res = editor.applyAiEdits(ops);
      if (!res?.ok && res?.error) {
        showToast(res.error, true);
      }
      return res;
    },
    onInsertMarkdown: async (md) => {
      if (state.readMode) {
        notifyReadModeBlocked("Read Mode is on. Frobbly cannot edit this note until you turn Read Mode off.");
        return { ok: false, blocked: true };
      }
      const targetVault = state.vault?.root_path || "";
      const targetFile = state.currentFile || null;
      if (!targetFile || state.rawMode) {
        showToast("Open a note in block view first", true);
        return;
      }
      const startRev = editor.getDocRevision();
      try {
        const blocks = await invoke("parse_raw_markdown", { rawMd: md });
        if (
          !Array.isArray(blocks) ||
          !blocks.length ||
          state.activatingVault ||
          (state.vault?.root_path || "") !== targetVault ||
          state.currentFile !== targetFile ||
          state.rawMode ||
          editor.getDocRevision() !== startRev
        ) {
          return;
        }
        const isBulk = blocks.length > 1;
        if (isBulk) {
          const ready = await ensureBulkAiRollbackReady();
          if (
            !ready ||
            state.activatingVault ||
            (state.vault?.root_path || "") !== targetVault ||
            state.currentFile !== targetFile ||
            state.rawMode ||
            editor.getDocRevision() !== startRev
          ) {
            return;
          }
        }
        editor.appendBlocks(blocks, { trigger: isBulk ? "ai_rollback" : "ai" });
      } catch (err) {
        showToast(`Failed to insert response: ${err}`, true);
      }
    },
    onOpenLink: (target) => vaultOps.handleOpenLink(target),
    onOpenRawFile: async (relPath) => {
      await openNote(relPath);
      if (state.currentFile === relPath && !state.rawMode) {
        await toggleRawMode();
      }
    },
    onVaultChanged: () => handleRefreshVault(),
    onConfirmDeleteSkill: (skill) =>
      modal.confirm({
        title: `Delete Skill @${skill.slug}?`,
        description:
          skill.scope === "vault"
            ? `Delete "${skill.rel_path || `skills/${skill.slug}/SKILL.md`}" from this folder?`
            : `Delete global skill "@${skill.slug}" from ~/.skillweaver/skills/?`,
        confirmLabel: "Delete",
        danger: true,
      }),
    onToast: (msg, isErr) => showToast(msg, isErr),
    onClearEditorSelection: () => editor.clearBlockSelection(),
    onPromptRenameChat: (chat) =>
      modal.prompt({
        title: "Rename Conversation",
        description: "Set a title for this AI conversation:",
        defaultValue: chat.title || "",
        placeholder: "Conversation title...",
        confirmLabel: "Save",
      }),
    onBeforeOpen: () => {
      if (isGraphSide()) {
        setGraphDisplayMode("closed");
      }
    },
    onOpenStateChange: (isOpen) => {
      if (state.prefs.ai_panel_open !== Boolean(isOpen)) {
        state.prefs.ai_panel_open = Boolean(isOpen);
        persistPrefs();
      }
      syncAiPanelLayout();
      if (typeof frobblyFab !== "undefined") {
        frobblyFab.updateVisibility();
      }
      if (toastController.isVisible()) {
        toastController.syncPosition();
      }
    },
    onToolPermissionsChange: ({ enableVaultTools, enableWebSearch }) => {
      state.prefs.ai_enable_vault_tools = Boolean(enableVaultTools);
      state.prefs.ai_enable_web_search = Boolean(enableWebSearch);
      persistPrefs();
      if (typeof settingsModal !== "undefined") {
        settingsModal.syncState();
      }
    },
  }
);

const quickSwitcher = new QuickSwitcher(
  document.getElementById("quick-switcher"),
  document.getElementById("quick-switcher-input"),
  document.getElementById("quick-switcher-list"),
  {
    getPages: () => state.vault?.pages || [],
    searchPagesRemote: (q) => invoke("search_pages_quick", { query: q, limit: 25 }),
    searchContentRemote: (q) => invoke("search_vault", { query: q, maxFiles: 20 }),
    onSelect: async (relPath, opts) => {
      await openNote(relPath);
      if (opts?.isContentMatch && opts?.query && state.currentFile === relPath && !state.rawMode) {
        editor.jumpToTextMatch?.(opts.query);
      }
    },
  }
);

const terminal = new TerminalPanel(
  {
    panelEl: document.getElementById("terminal-panel"),
    resizerEl: document.getElementById("terminal-resizer"),
    cwdBadgeEl: document.getElementById("terminal-cwd-badge"),
    outputEl: document.getElementById("terminal-output"),
    scrollEl: document.getElementById("terminal-scroll"),
    promptPrefixEl: document.getElementById("terminal-prompt-prefix"),
    inputEl: document.getElementById("terminal-input"),
    clearBtn: document.getElementById("btn-term-clear"),
    restartBtn: document.getElementById("btn-term-restart"),
    closeBtn: document.getElementById("btn-term-close"),
    toggleBtn: el.btnToggleTerminal,
  },
  {
    invoke,
    onResizeEnd: (height) => {
      state.prefs.terminal_height = height;
      persistPrefs();
    },
    onCommandFinished: () => {
      if (state.vault) {
        handleRefreshVault();
        status.refreshGitBranch();
      }
    },
    onOpenChange: () => {
      syncPageMenuState();
    },
  }
);

const graphView = new GraphView(
  {
    viewEl: document.getElementById("graph-view"),
    canvasWrapEl: document.querySelector("#graph-view .graph-canvas-wrap"),
    glCanvasEl: document.getElementById("graph-gl-canvas"),
    canvasEl: document.getElementById("graph-canvas"),
    filterInputEl: document.getElementById("graph-filter"),
    scopeLocalBtn: document.getElementById("graph-scope-local"),
    scopeWholeBtn: document.getElementById("graph-scope-whole"),
    emptyOverlayEl: document.getElementById("graph-empty-overlay"),
    localToggleBtn: document.getElementById("graph-local-toggle"),
    clusterToggleBtn: document.getElementById("graph-cluster-toggle"),
    orphansToggleBtn: document.getElementById("graph-orphans-toggle"),
    ghostsToggleBtn: document.getElementById("graph-ghosts-toggle"),
    arrowsToggleBtn: document.getElementById("graph-arrows-toggle"),
    skillsToggleBtn: document.getElementById("graph-skills-toggle"),
    refreshBtn: document.getElementById("graph-refresh"),
    statsEl: document.getElementById("graph-stats"),
    sideStatsEl: document.getElementById("graph-side-stats"),
    sideLocalToggleBtn: document.getElementById("graph-side-local-toggle"),
    sideClusterToggleBtn: document.getElementById("graph-side-cluster-toggle"),
    sideFilterToggleBtn: document.getElementById("graph-side-filter-toggle"),
    sideRefreshBtn: document.getElementById("graph-side-refresh"),
    expandBtn: document.getElementById("graph-expand-btn"),
    dockBtn: document.getElementById("graph-dock-btn"),
    closeBtn: document.getElementById("graph-close-btn"),
    sideCloseBtn: document.getElementById("graph-side-close-btn"),
    legendEl: document.getElementById("graph-legend"),
    inspectorEl: document.getElementById("graph-inspector"),
    sideFooterEl: document.getElementById("graph-side-footer"),
    zoomLocateBtn: document.getElementById("graph-zoom-locate"),
    zoomInBtn: document.getElementById("graph-zoom-in"),
    zoomOutBtn: document.getElementById("graph-zoom-out"),
    zoomFitBtn: document.getElementById("graph-zoom-fit"),
  },
  {
    invoke,
    getCurrentFile: () => state.currentFile,
    onOpenNode: async (node) => {
      if (node.exists && node.rel_path) {
        await openNote(node.rel_path);
      } else {
        await vaultOps.handleOpenLink(node.label);
      }
    },
    onAskAiNode: async (node) => {
      if (isGraphFullscreen()) {
        await setGraphDisplayMode("closed");
      }
      await aiPanel.askAboutGraphNodes({ primaryNode: node, neighborNodes: [] });
    },
    onAskAiCluster: async (node, neighbors) => {
      if (isGraphFullscreen()) {
        await setGraphDisplayMode("closed");
      }
      await aiPanel.askAboutGraphNodes({ primaryNode: node, neighborNodes: neighbors });
    },
    onExpand: () => setGraphDisplayMode("fullscreen"),
    onDock: () => setGraphDisplayMode("side"),
    onClose: () => setGraphDisplayMode("closed"),
    onToast: (msg, isErr) => showToast(msg, isErr),
  }
);

const diffModal = new DiffModal(
  {
    backdropEl: document.getElementById("diff-modal"),
    subtitleEl: document.getElementById("diff-modal-subtitle"),
    bodyEl: document.getElementById("diff-modal-body"),
    closeBtn: document.getElementById("diff-modal-close"),
    cancelBtn: document.getElementById("diff-btn-cancel"),
    keepBtn: document.getElementById("diff-btn-keep"),
    reloadBtn: document.getElementById("diff-btn-reload"),
  },
  {
    onKeepMine: () => conflict.resolveConflictKeepMine(),
    onReload: () => conflict.resolveConflictReload(),
  }
);

const historyModal = new HistoryModal(
  {
    backdropEl: document.getElementById("history-modal"),
    subtitleEl: document.getElementById("history-modal-subtitle"),
    closeBtn: document.getElementById("history-modal-close"),
    tabNoteBtn: document.getElementById("history-tab-note"),
    tabDeletedBtn: document.getElementById("history-tab-deleted"),
    settingsToggleBtn: document.getElementById("history-btn-settings"),
    settingsPanelEl: document.getElementById("history-settings-panel"),
    enabledToggleEl: document.getElementById("history-toggle-enabled"),
    shareGitToggleEl: document.getElementById("history-toggle-share-git"),
    purgeNoteBtn: document.getElementById("history-purge-note"),
    purgeVaultBtn: document.getElementById("history-purge-vault"),
    introBannerEl: document.getElementById("history-intro-banner"),
    introEnableBtn: document.getElementById("history-intro-enable"),
    introDismissBtn: document.getElementById("history-intro-dismiss"),
    warningBannerEl: document.getElementById("history-warning-banner"),
    warningTextEl: document.getElementById("history-warning-text"),
    warningRefreshBtn: document.getElementById("history-warning-refresh"),
    listEl: document.getElementById("history-rev-list"),
    previewMetaEl: document.getElementById("history-preview-meta"),
    viewPreviewBtn: document.getElementById("history-view-preview"),
    viewDiffBtn: document.getElementById("history-view-diff"),
    copyBtn: document.getElementById("history-btn-copy"),
    restoreBtn: document.getElementById("history-btn-restore"),
    bodyEl: document.getElementById("history-preview-body"),
  },
  {
    invoke,
    modal,
    getState: () => state,
    getCurrentMarkdown: async () => {
      if (!state.currentFile) return "";
      if (state.rawMode) return rawEditor.getValue();
      return serializeActiveBlocks(editor.getBlocks());
    },
    flushSave: (...args) => flushSave(...args),
    hasConflict: () => Boolean(state.externalConflict),
    isDirty: () => saveCoordinator.isDirty(),
    isReadMode: () => Boolean(state.readMode),
    onReadOnlyBlocked: (msg) => notifyReadModeBlocked(msg || undefined),
    showToast,
    onRestored: async (outcome) => {
      if (outcome.created_new) {
        await handleRefreshVault();
      }
      if (outcome.rel_path) {
        await openNote(outcome.rel_path);
      }
    },
  }
);

async function ensureBulkAiRollbackReady(
  description = "This AI edit modifies multiple blocks or rewrites the note and requires a verified rollback checkpoint before changing disk."
) {
  const vaultRoot = state.vault?.root_path || null;
  if (!vaultRoot) return false;
  let cfg;
  try {
    cfg = await invoke("history_get_settings");
  } catch (err) {
    showToast(`Could not check version history settings: ${err}`, true);
    return false;
  }
  if ((state.vault?.root_path || null) !== vaultRoot) return false;
  if (cfg?.enabled) return true;

  const warningNote = cfg?.warning ? `${cfg.warning} ` : "";
  const confirmed = await modal.confirm({
    title: "Enable Version History for Bulk AI Edit?",
    description: `${warningNote}${description} Enable local version history for this folder and apply these edits?`,
    confirmLabel: "Enable & Apply",
    danger: false,
  });
  if (!confirmed || (state.vault?.root_path || null) !== vaultRoot) {
    return false;
  }
  try {
    await invoke("history_update_settings", {
      enabled: true,
      shareInGit: Boolean(cfg?.share_in_git),
      expectedVaultRoot: vaultRoot,
    });
    return true;
  } catch (err) {
    showToast(`Could not enable version history: ${err}`, true);
    return false;
  }
}

const status = createStatusHandlers({
  invoke,
  el,
  state,
  isGraphFullscreen,
  folderView,
  editor,
  rawEditor,
  openFolderView: (...args) => openFolderView(...args),
  openNote: (...args) => openNote(...args),
});

const SESSION_DRAFT_PREFIX = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let sessionDraftSeq = 0;
const sessionRecoveryDraftIds = new Map();

function sessionDraftKey(vaultRoot, relPath) {
  return `${vaultRoot}\0${relPath}`;
}

function getOrCreateSessionDraftId(vaultRoot, relPath) {
  const key = sessionDraftKey(vaultRoot, relPath);
  let draftId = sessionRecoveryDraftIds.get(key);
  if (!draftId) {
    sessionDraftSeq += 1;
    draftId = `${SESSION_DRAFT_PREFIX}-${sessionDraftSeq}`;
    sessionRecoveryDraftIds.set(key, draftId);
  }
  return draftId;
}

function clearSessionRecoveryDraft(vaultRoot, relPath) {
  const key = sessionDraftKey(vaultRoot, relPath);
  const draftId = sessionRecoveryDraftIds.get(key);
  if (!draftId) return null;
  sessionRecoveryDraftIds.delete(key);
  return invoke("clear_recovery_draft", { vaultRoot, relPath, draftId }).catch(() => {});
}

const conflict = createConflictHandlers({
  invoke,
  el,
  state,
  rawEditor,
  isGraphOpen,
  isGraphFullscreen,
  showToast,
  setSaveStatus,
  foldKey,
  editor,
  docOutline,
  aiPanel,
  graphView,
  diffModal,
  flushSave: (...args) => flushSave(...args),
  resumePendingSave: () => saveCoordinator.resumePendingSave(),
  getOrCreateSessionDraftId,
  clearSessionRecoveryDraft,
  markDirty: () => saveCoordinator.markDirty(),
  resetDirty: () => saveCoordinator.resetForNote(state.vault?.root_path || "", state.currentFile),
  clearAutoSaveTimer: () => saveCoordinator.clearAutosaveTimer(),
  hasInFlightSave: () => saveCoordinator.hasInFlight(),
  invalidateNav: () => navTracker.invalidate(),
  syncFoldButton: (...args) => status.syncFoldButton(...args),
  updateStatusBarMetrics: (...args) => status.updateStatusBarMetrics(...args),
  scheduleStatusMetricsUpdate: (...args) => status.scheduleStatusMetricsUpdate(...args),
  updateViewVisibility: (...args) => updateViewVisibility(...args),
  renderBacklinks: (...args) => status.renderBacklinks(...args),
  refreshCurrentFolderView: (...args) => refreshCurrentFolderView(...args),
  applyVaultSnapshot: (...args) => applyVaultSnapshot(...args),
  handleRefreshVault: (...args) => handleRefreshVault(...args),
  onHistoryInvalidate: (reason) => historyModal.invalidatePreview(reason),
  closeImageViewer: () => imageViewer.close({ restoreFocus: false, restoreScroll: false }),
});

const vaultOps = createVaultOpsHandlers({
  invoke,
  state,
  assets,
  rawEditor,
  showToast,
  foldKey,
  persistPrefs,
  modal,
  sidebar,
  editor,
  clearConflictBanner: (...args) => conflict.clearConflictBanner(...args),
  flushSave: (...args) => flushSave(...args),
  markDirty: () => saveCoordinator.markDirty(),
  resetDirty: () => saveCoordinator.resetForNote(state.vault?.root_path || "", state.currentFile),
  invalidateNav: () => navTracker.invalidate(),
  updateViewVisibility: (...args) => updateViewVisibility(...args),
  refreshCurrentFolderView: (...args) => refreshCurrentFolderView(...args),
  applyVaultSnapshot: (...args) => applyVaultSnapshot(...args),
  openNote: (...args) => openNote(...args),
  onHistoryInvalidate: (reason) => historyModal.invalidatePreview(reason),
  el,
});

function extractLinkSignature(md) {
  if (!md) return "";
  const matches = String(md).match(/\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\)/g);
  return matches ? matches.join("\0") : "";
}

const saveCoordinator = createSaveCoordinator({
  getActiveTarget: () => ({
    vaultPath: state.vault?.root_path || "",
    relPath: state.currentFile,
    rawMode: state.rawMode,
  }),
  getExpectedHash: () => state.lastKnownDiskHash,
  capturePayload: () =>
    state.rawMode
      ? { mode: "raw", rawMd: rawEditor.getValue() }
      : { mode: "blocks", blocks: editor.getBlocks() },
  isBlockedByConflict: () => Boolean(state.externalConflict),
  isLocked: () => state.activatingVault,
  setDirtyFlag: (dirty) => {
    state.isDirty = dirty;
  },
  setSaveStatus: (mode) => setSaveStatus(mode),
  invokeSave: async ({
    vaultPath,
    relPath,
    mode,
    rawMd,
    blocks,
    expectedHash,
    expectAbsent,
    force,
    saveTrigger,
    requireRollback,
  }) => {
    const expectedVaultRoot = vaultPath || null;
    if (mode === "raw") {
      return invoke("save_note_raw", {
        relPath,
        rawMd,
        expectedHash,
        expectAbsent: Boolean(expectAbsent),
        force,
        expectedVaultRoot,
        saveTrigger,
        requireRollback: Boolean(requireRollback),
      });
    }
    const useMineBase = Boolean(
      (force || expectAbsent || (expectedHash && expectedHash !== state.lastKnownDiskHash)) &&
        typeof state.lastKnownDiskMd === "string"
    );
    return invoke("save_note_blocks", {
      relPath,
      blocks,
      expectedHash,
      expectAbsent: Boolean(expectAbsent),
      force,
      expectedVaultRoot,
      saveTrigger,
      requireRollback: Boolean(requireRollback),
      baseMd: useMineBase ? state.lastKnownDiskMd : null,
    });
  },
  onConflictEdit: () => conflict.scheduleConflictDraftSave({ reason: "conflict" }),
  onConflict: async ({ relPath, res }) => {
    if (res.disk_deleted) {
      conflict.showConflictBanner({
        kind: "deleted",
        relPath,
        diskMd: null,
        diskBlocks: null,
        diskBacklinks: [],
        diskHash: "",
        mtimeMs: null,
      });
    } else {
      let disk = null;
      try {
        disk = await invoke("check_note_on_disk", { relPath });
      } catch {
        // Fall back to raw disk payload returned by save command
      }
      conflict.showConflictBanner({
        kind: "modified",
        relPath,
        diskMd: disk?.raw_md ?? res.disk_md ?? "",
        diskBlocks: disk?.blocks ?? [],
        diskBacklinks: disk?.backlinks ?? [],
        diskHash: disk?.disk_hash || res.disk_hash || "",
        mtimeMs: disk?.mtime_ms ?? res.mtime_ms ?? null,
      });
    }
  },
  onSaved: ({ vaultPath, relPath, mode, res }) => {
    if (!state.externalConflict && vaultPath && relPath) {
      clearSessionRecoveryDraft(vaultPath, relPath);
    }
    const prevLinkSig = extractLinkSignature(state.lastKnownDiskMd || "");
    state.lastKnownDiskHash = res.disk_hash || state.lastKnownDiskHash;
    state.lastKnownMtimeMs = res.mtime_ms ?? state.lastKnownMtimeMs;
    state.lastKnownDiskMd = res.raw_md ?? state.lastKnownDiskMd;
    const nextLinkSig = extractLinkSignature(state.lastKnownDiskMd || "");
    if (mode === "raw" && Array.isArray(res.backlinks)) {
      status.renderBacklinks(res.backlinks);
    }
    const warnParts = [];
    if (res.sidecar_error) warnParts.push(`block anchor sync failed (${res.sidecar_error})`);
    if (res.publish_warning) warnParts.push(res.publish_warning);
    if (res.history_warning) {
      const isTooBig = /per-note history byte cap|too big for version history/i.test(
        String(res.history_warning)
      );
      if (isTooBig) {
        if (!state.warnedOversizedHistoryNotes) state.warnedOversizedHistoryNotes = new Set();
        const noteKey = `${vaultPath}::${relPath}`;
        if (!state.warnedOversizedHistoryNotes.has(noteKey)) {
          state.warnedOversizedHistoryNotes.add(noteKey);
          warnParts.push(
            "This note is too big for version history, so older versions won't be saved."
          );
        }
      } else {
        warnParts.push(`version history skipped (${res.history_warning})`);
      }
    }
    if (warnParts.length) {
      const onlyPlainHistory =
        warnParts.length === 1 &&
        warnParts[0].startsWith("This note is too big for version history");
      showToast(onlyPlainHistory ? warnParts[0] : `Saved with warning: ${warnParts.join("; ")}`, true);
    }
    if (isGraphOpen() && prevLinkSig !== nextLinkSig) {
      graphView.loadAndRender(false);
    }
  },
  onSaveError: ({ vaultPath, relPath, err, isFirstFailure }) => {
    if (vaultPath && relPath) {
      const key = sessionDraftKey(vaultPath, relPath);
      const draftId = getOrCreateSessionDraftId(vaultPath, relPath);
      const draftPromise = state.rawMode
        ? Promise.resolve(rawEditor.getValue())
        : serializeActiveBlocks(editor.getBlocks());
      draftPromise
        .then((content) => {
          if (sessionRecoveryDraftIds.get(key) !== draftId) return null;
          return invoke("save_recovery_draft", {
            vaultRoot: vaultPath,
            relPath,
            reason: "failed_save",
            content,
            draftId,
          });
        })
        .catch(() => {});
    }
    if (isFirstFailure) {
      showToast(`Save failed: ${err}`, true);
    }
  },
});

function scheduleAutoSave(trigger = null) {
  saveCoordinator.scheduleAutoSave(trigger);
}

async function flushSave(opts = {}) {
  return saveCoordinator.flushSave(opts);
}

const confirmOversizedDelete = createOversizedDeleteGuard({
  getSnapshot: () => ({
    vaultRoot: state.vault?.root_path || null,
    relPath: state.currentFile || null,
    rawMode: Boolean(state.rawMode),
    activatingVault: Boolean(state.activatingVault),
    expectedHash: state.lastKnownDiskHash || null,
    saveEditRev: saveCoordinator.getRevisions().editRev,
    docGen: editor.docGen,
    docRevision: state.rawMode ? rawEditor.getRevision() : (editor._docRevision || 0),
    hasConflict: Boolean(state.externalConflict),
  }),
  checkNoteOnDisk: (relPath) => invoke("check_note_on_disk", { relPath }),
  showConflictBanner: (c) => conflict.showConflictBanner(c),
  isDirtyOrInFlight: () => saveCoordinator.isDirty() || saveCoordinator.hasInFlight(),
  flushSaveChecked: () => saveCoordinator.flushSave({ force: false }),
  getHistorySettings: () => invoke("history_get_settings"),
  getCurrentNoteBytes: async () => {
    if (!saveCoordinator.isDirty() && typeof state.lastKnownDiskMd === "string") {
      return utf8ByteLength(state.lastKnownDiskMd);
    }
    if (state.rawMode) {
      return utf8ByteLength(rawEditor.getValue());
    }
    const md = await serializeActiveBlocks(editor.getBlocksReadOnly());
    return utf8ByteLength(md);
  },
  serializeCurrentNote: () =>
    state.rawMode
      ? Promise.resolve(rawEditor.getValue())
      : serializeActiveBlocks(editor.getBlocks()),
  createBackupNote: ({ relPath, vaultRoot, content }) =>
    invoke("create_note", {
      relPath,
      initialMd: content,
      expectedVaultRoot: vaultRoot,
    }),
  confirmModal: (args) => modal.confirm(args),
  showToast: (msg, isErr) => showToast(msg, isErr),
  refreshAfterBackup: () => handleRefreshVault(),
});

const closeGuard = createCloseGuard({
  saveCoordinator,
  hasConflict: () => Boolean(state.externalConflict),
  onConflictBlocked: () => {
    conflict.flushConflictDraftSave();
    showToast("Resolve the disk conflict before closing", true);
  },
  onCloseBlocked: () =>
    showToast("Could not save changes before closing; window kept open", true),
  onFlushPrefs: () => {
    if (state.zoomSaveTimer) {
      clearTimeout(state.zoomSaveTimer);
      state.zoomSaveTimer = null;
      persistPrefs();
    }
  },
  onConfirmClose: () => invoke("confirm_window_close"),
  onConfirmHideToTray: () => {
    document.documentElement.classList.add("window-hidden");
    return invoke("confirm_hide_to_tray");
  },
  onCancelClose: () => invoke("cancel_window_close").catch(() => {}),
  onAckCloseRequest: () => invoke("ack_window_close_request").catch(() => {}),
});

function syncPageMenuState() {
  if (typeof titlebar === "undefined") return;
  const hasVault = Boolean(state.vault);
  const hasFile = Boolean(state.currentFile);
  const showFullGraph = isGraphFullscreen() && hasVault;
  const showFolder = state.currentFolderView !== null && hasVault && !showFullGraph;
  titlebar.syncPageMenu({
    hasFile,
    rawMode: Boolean(state.rawMode),
    readMode: Boolean(state.readMode),
    showFullGraph,
    showFolder,
    formatBarVisible: Boolean(state.formatBarVisible),
    wideWidth: state.editorWidthMode === "wide",
    performanceMode: Boolean(state.performanceMode),
    terminalOpen: typeof terminal !== "undefined" && terminal.isOpen(),
  });
}

function highlightReadModeButton() {
  const btn = el.btnToggleReadMode;
  if (!btn) return;
  btn.classList.add("is-read-mode-hint");
  clearTimeout(state.readModeHintTimer);
  state.readModeHintTimer = setTimeout(() => {
    state.readModeHintTimer = null;
    btn.classList.remove("is-read-mode-hint");
  }, 1600);
}

function notifyReadModeBlocked(message = "Read Mode is on. Turn it off to edit.") {
  highlightReadModeButton();
  showToast(message, false, {
    tone: "warning",
    actionLabel: "Turn off",
    onAction: () => setReadMode(false),
    durationMs: 3600,
  });
}

function applyReadMode(enabled, { persist = false, toast = false } = {}) {
  const next = Boolean(enabled);
  const changed = state.readMode !== next;
  if (next && saveCoordinator.isDirty() && !state.externalConflict && state.currentFile) {
    flushSave({ drainNewer: false, trigger: "auto" }).catch(() => {});
  }
  state.readMode = next;
  state.prefs.read_mode = next;
  if (next) {
    document.documentElement.dataset.readMode = "1";
  } else {
    delete document.documentElement.dataset.readMode;
  }
  if (el.btnToggleReadMode) {
    el.btnToggleReadMode.classList.toggle("active", next);
    if (!next) {
      clearTimeout(state.readModeHintTimer);
      state.readModeHintTimer = null;
      el.btnToggleReadMode.classList.remove("is-read-mode-hint");
    }
    el.btnToggleReadMode.setAttribute("aria-pressed", next ? "true" : "false");
    el.btnToggleReadMode.title = next
      ? "Read Mode is on (click to edit)"
      : "Read Mode (lock note for reading)";
    el.btnToggleReadMode.setAttribute(
      "aria-label",
      next ? "Turn off Read Mode" : "Turn on Read Mode"
    );
  }
  editor.setReadOnly(next);
  rawEditor.setReadOnly(next);
  applyFormatBarVisibility();
  syncPageMenuState();
  status.updateStatusBarMetrics();
  status.fitBreadcrumb?.();
  if (persist) {
    persistPrefs();
  }
  if (toast && changed) {
    if (next) {
      showToast("Read Mode is on. This note is locked.", false, { tone: "warning" });
    } else {
      showToast("Read Mode is off. You can edit again.");
    }
  }
}

function setReadMode(enabled) {
  applyReadMode(enabled, { persist: true, toast: true });
}

function toggleReadMode() {
  setReadMode(!state.readMode);
}

function applyToolbarVisibility() {
  const showCodeMath = Boolean(state.prefs.show_code_math_toolbar);
  for (const id of ["fmt-code", "fmt-math", "fmt-code-block", "fmt-math-block"]) {
    const node = document.getElementById(id);
    if (node) node.hidden = !showCodeMath;
  }
}

function applyPerformanceMode() {
  const on = Boolean(state.performanceMode);
  document.documentElement.classList.toggle("performance-mode", on);
  if (typeof frobblyFab !== "undefined") frobblyFab.updateVisibility();
  if (typeof pondFrog !== "undefined") pondFrog.syncMode();
  syncPageMenuState();
  if (typeof settingsModal !== "undefined") settingsModal.syncState();
}

function togglePerformanceMode() {
  state.performanceMode = !state.performanceMode;
  state.prefs.reduce_animations = state.performanceMode;
  try {
    const val = state.performanceMode ? "true" : "false";
    localStorage.setItem(REDUCE_ANIMATIONS_STORAGE_KEY, val);
    localStorage.setItem(LEGACY_PERFORMANCE_MODE_STORAGE_KEY, val);
  } catch {
    // Ignore storage error
  }
  applyPerformanceMode();
  persistPrefs();
  showToast(state.performanceMode ? "Reduce animations on" : "Reduce animations off");
}

function applyFormatBarVisibility() {
  const showBar = Boolean(state.formatBarVisible);
  if (el.btnToggleFormatBar) {
    el.btnToggleFormatBar.classList.toggle("active", showBar);
    el.btnToggleFormatBar.setAttribute("aria-pressed", showBar ? "true" : "false");
  }
  if (el.editorFormatBar) {
    const hasFile = Boolean(state.currentFile);
    const showFullGraph = isGraphFullscreen() && Boolean(state.vault);
    const showFolder = state.currentFolderView !== null && Boolean(state.vault) && !showFullGraph;
    el.editorFormatBar.hidden =
      Boolean(state.readMode) || !showBar || !hasFile || state.rawMode || showFullGraph || showFolder;
  }
  syncPageMenuState();
  if (typeof settingsModal !== "undefined") settingsModal.syncState();
}

function toggleFormatBar() {
  if (state.readMode) {
    notifyReadModeBlocked("Read Mode is on. Turn it off to show the format bar.");
    return;
  }
  state.formatBarVisible = !state.formatBarVisible;
  state.prefs.format_bar_visible = state.formatBarVisible;
  try {
    localStorage.setItem(FORMAT_BAR_STORAGE_KEY, state.formatBarVisible ? "true" : "false");
  } catch {
    // Ignore storage error
  }
  applyFormatBarVisibility();
  persistPrefs();
}

function applyEditorWidthMode() {
  const isWide = state.editorWidthMode === "wide";
  el.editorStage?.classList.toggle("wide-surface", isWide);
  if (el.btnToggleWidth) {
    el.btnToggleWidth.classList.toggle("active", isWide);
    el.btnToggleWidth.setAttribute("aria-pressed", isWide ? "true" : "false");
    el.btnToggleWidth.title = isWide ? "Switch to Default Page Width" : "Switch to Wide Page Width";
  }
  syncPageMenuState();
  if (typeof settingsModal !== "undefined") settingsModal.syncState();
}

function toggleEditorWidthMode() {
  state.editorWidthMode = state.editorWidthMode === "wide" ? "default" : "wide";
  state.prefs.editor_width_mode = state.editorWidthMode;
  try {
    localStorage.setItem(EDITOR_WIDTH_STORAGE_KEY, state.editorWidthMode);
  } catch {
    // Ignore storage error
  }
  applyEditorWidthMode();
  persistPrefs();
}

function updateViewVisibility() {
  const hasVault = Boolean(state.vault);
  const hasFile = Boolean(state.currentFile);
  const showFullGraph = isGraphFullscreen() && hasVault;
  const showSideGraph = isGraphSide() && hasVault;
  const showFolder = state.currentFolderView !== null && hasVault && !showFullGraph;

  if (el.btnToggleFormatBar) {
    el.btnToggleFormatBar.hidden = !hasFile || state.rawMode || showFullGraph || showFolder;
  }
  applyFormatBarVisibility();

  if (el.btnToggleWidth) {
    el.btnToggleWidth.hidden = !hasFile || state.rawMode || showFullGraph || showFolder;
  }
  applyEditorWidthMode();

  if (el.btnToggleFold) {
    el.btnToggleFold.hidden = !hasFile || state.rawMode || showFullGraph || showFolder;
    if (!el.btnToggleFold.hidden) {
      status.syncFoldButton();
    }
  }
  if (el.btnToggleRaw) {
    el.btnToggleRaw.hidden = !hasFile || showFullGraph || showFolder;
    el.btnToggleRaw.classList.toggle("active", state.rawMode);
  }
  if (el.btnHistory) {
    el.btnHistory.hidden = true;
  }
  if (el.saveHistoryWrap) {
    el.saveHistoryWrap.hidden = !hasVault;
  }
  el.btnToggleGraph?.classList.toggle("active", showFullGraph || showSideGraph);

  const bar = document.getElementById("block-selection-bar");
  if (!hasFile || state.rawMode || showFullGraph || showFolder) {
    if (bar) bar.hidden = true;
    if (!hasFile) aiPanel.syncLiveSelection([]);
  } else {
    editor.updateBlockSelectionBar();
  }

  if (showFullGraph) {
    editorFind.close(false);
    if (el.graphResizer) el.graphResizer.hidden = true;
    if (el.graphSideHost) el.graphSideHost.hidden = true;
    if (el.workspaceBody && el.graphView.parentElement !== el.workspaceBody) {
      el.workspaceBody.appendChild(el.graphView);
    }
    el.graphView.hidden = false;
    graphView.setDisplayMode("fullscreen");
    graphView.setVisible(true);
  } else if (showSideGraph) {
    if (aiPanel.isOpen()) {
      aiPanel.close();
    }
    if (el.graphSideHost && el.graphView.parentElement !== el.graphSideHost) {
      el.graphSideHost.appendChild(el.graphView);
    }
    if (el.graphResizer) el.graphResizer.hidden = false;
    if (el.graphSideHost) el.graphSideHost.hidden = false;
    el.graphView.hidden = false;
    syncSideGraphLayout();
    graphView.setDisplayMode("side");
    graphView.setVisible(true);
  } else {
    if (el.graphResizer) el.graphResizer.hidden = true;
    if (el.graphSideHost) {
      el.graphSideHost.classList.remove("is-overlay");
      el.graphSideHost.hidden = true;
    }
    el.graphView.hidden = true;
    graphView.setVisible(false);
  }
  status.fitBreadcrumb?.();

  if (showFolder) {
    editorFind.close(false);
    el.conflictBanner.hidden = true;
    el.welcomeView.hidden = true;
    el.folderView.hidden = false;
    el.editorStage.hidden = true;
    el.rawEditorView.hidden = true;
    docOutline.setVisible(false);
    status.renderBreadcrumb(state.currentFolderView, null);
    setSaveStatus("saved");
    status.updateStatusBarMetrics();
    syncPageMenuState();
    if (typeof frobblyFab !== "undefined") frobblyFab.updateVisibility();
    return;
  }

  el.folderView.hidden = true;

  if (!hasFile) {
    editorFind.close(false);
    el.conflictBanner.hidden = true;
    el.welcomeView.hidden = false;
    el.editorStage.hidden = true;
    el.rawEditorView.hidden = true;
    docOutline.setVisible(false);
    el.btnWelcomeNew.hidden = !hasVault;
    if (el.btnWelcomeStart) el.btnWelcomeStart.hidden = hasVault;
    if (el.btnWelcomeOpen) {
      el.btnWelcomeOpen.textContent = hasVault ? "Choose another folder" : "Choose a folder";
    }
    el.welcomeSubtitle.innerHTML = hasVault
      ? `Folder <strong>${escapeHtml(state.vault.root_name)}</strong> is open. Pick a note or make a new one.`
      : `Write notes. They stay on your computer.`;
    status.renderBreadcrumb("", null);
    setSaveStatus("saved");
    status.updateStatusBarMetrics();
    syncPageMenuState();
    if (typeof frobblyFab !== "undefined") frobblyFab.updateVisibility();
    return;
  }

  el.conflictBanner.hidden = !state.externalConflict || showFullGraph;
  el.welcomeView.hidden = true;
  el.editorStage.hidden = state.rawMode;
  el.rawEditorView.hidden = !state.rawMode;
  docOutline.setVisible(!state.rawMode && !showFullGraph);
  const slashIdx = state.currentFile.lastIndexOf("/");
  const noteFolder = slashIdx === -1 ? "" : state.currentFile.slice(0, slashIdx);
  status.renderBreadcrumb(noteFolder, state.currentFile);
  status.updateStatusBarMetrics();
  syncPageMenuState();
  if (typeof frobblyFab !== "undefined") frobblyFab.updateVisibility();
}

/* Back / Forward note and folder history */
const navHistory = { stack: [], index: -1, traversing: false };

function syncNavButtons() {
  if (el.btnNavBack) el.btnNavBack.disabled = navHistory.index <= 0;
  if (el.btnNavForward) el.btnNavForward.disabled = navHistory.index >= navHistory.stack.length - 1;
}

function resetNavHistory() {
  navHistory.stack = [];
  navHistory.index = -1;
  syncNavButtons();
}

function pushNavEntry(kind, path) {
  if (navHistory.traversing) return;
  const entry = { kind, path: path || "" };
  const cur = navHistory.stack[navHistory.index];
  if (cur && cur.kind === entry.kind && cur.path === entry.path) {
    syncNavButtons();
    return;
  }
  if (navHistory.index < navHistory.stack.length - 1) {
    navHistory.stack.splice(navHistory.index + 1);
  }
  navHistory.stack.push(entry);
  if (navHistory.stack.length > 60) {
    navHistory.stack.shift();
  }
  navHistory.index = navHistory.stack.length - 1;
  syncNavButtons();
}

async function navigateHistoryStep(delta) {
  const nextIdx = navHistory.index + delta;
  if (nextIdx < 0 || nextIdx >= navHistory.stack.length) return;
  const target = navHistory.stack[nextIdx];
  navHistory.index = nextIdx;
  navHistory.traversing = true;
  syncNavButtons();
  try {
    if (target.kind === "folder") {
      await openFolderView(target.path);
    } else if (target.path) {
      await openNote(target.path);
    }
  } finally {
    navHistory.traversing = false;
    syncNavButtons();
  }
}

/* Per-note scroll position memory (keyed by vault + relative path) */
const MAX_NOTE_SCROLL_ENTRIES = 200;
const noteScrollPositions = new Map();

function noteScrollKey(vaultRoot, relPath) {
  return `${vaultRoot || ""}\0${relPath || ""}`;
}

function rememberActiveNoteScroll() {
  const vaultRoot = state.vault?.root_path || "";
  const relPath = state.currentFile || "";
  if (!vaultRoot || !relPath) return;
  const key = noteScrollKey(vaultRoot, relPath);
  if (noteScrollPositions.has(key)) noteScrollPositions.delete(key);
  noteScrollPositions.set(key, {
    block: el.editorScroll?.scrollTop || 0,
    raw: el.rawTextarea?.scrollTop || 0,
  });
  while (noteScrollPositions.size > MAX_NOTE_SCROLL_ENTRIES) {
    noteScrollPositions.delete(noteScrollPositions.keys().next().value);
  }
}

function rememberWorkspaceInPrefs(folderPath, fileRel = undefined) {
  const cleaned = normalizeWorkspacePath(folderPath);
  const key = workspaceKey(cleaned);
  if (!key) return;
  const list = Array.isArray(state.prefs.workspaces) ? state.prefs.workspaces.slice() : [];
  const existingIdx = list.findIndex((p) => workspaceKey(p) === key);
  if (existingIdx !== -1) {
    list[existingIdx] = cleaned;
  } else {
    list.unshift(cleaned);
  }
  if (list.length > 20) {
    list.length = 20;
  }
  state.prefs.workspaces = list;
  if (!state.prefs.last_files_by_workspace || typeof state.prefs.last_files_by_workspace !== "object") {
    state.prefs.last_files_by_workspace = {};
  }
  if (typeof fileRel === "string" && fileRel.trim()) {
    state.prefs.last_files_by_workspace[key] = fileRel.trim();
  }
}

function removeWorkspaceFromPrefs(folderPath) {
  const key = workspaceKey(folderPath);
  if (!key) return;
  if (workspaceKey(state.vault?.root_path || "") === key) {
    showToast("Cannot remove the currently open workspace", false);
    return;
  }
  const list = Array.isArray(state.prefs.workspaces) ? state.prefs.workspaces : [];
  state.prefs.workspaces = list.filter((p) => workspaceKey(p) !== key);
  if (state.prefs.last_files_by_workspace && typeof state.prefs.last_files_by_workspace === "object") {
    delete state.prefs.last_files_by_workspace[key];
  }
  persistPrefs();
}

function applyOpenedNotePayload(payload) {
  imageViewer.close({ restoreFocus: false, restoreScroll: false });
  rememberActiveNoteScroll();
  historyModal.invalidatePreview("Active note switched. Refresh to view the current note's history.");
  conflict.clearConflictBanner();
  state.currentFolderView = null;
  state.currentFile = payload.rel_path;
  state.prefs.last_file = payload.rel_path;
  rememberWorkspaceInPrefs(state.vault?.root_path, payload.rel_path);
  pushNavEntry("note", payload.rel_path);
  if (isGraphFullscreen()) {
    state.graphDisplayMode = "side";
  }
  saveCoordinator.resetForNote(state.vault?.root_path || "", payload.rel_path);
  state.docMetricsDirty = true;
  state.cachedDocMetrics = null;
  state.lastKnownDiskHash = payload.disk_hash || null;
  state.lastKnownMtimeMs = payload.mtime_ms ?? null;
  state.lastKnownDiskMd = payload.raw_md ?? "";

  el.docTitle.textContent = payload.title;
  const savedScroll = noteScrollPositions.get(
    noteScrollKey(state.vault?.root_path || "", payload.rel_path)
  );
  rawEditor.setValue(state.rawMode ? (payload.raw_md ?? "") : "");
  editorFind.close(false);

  const collapsedIndices = state.prefs.collapsed_headings[foldKey(payload.rel_path)] || [];
  editor.loadDocument(payload.blocks, collapsedIndices, {
    scrollTop: savedScroll?.block || 0,
  });
  status.renderBacklinks(payload.backlinks || []);
  sidebar.setActiveFile(payload.rel_path);
  setSaveStatus("saved");
  updateViewVisibility();
  if (el.rawTextarea) {
    el.rawTextarea.scrollTop = savedScroll?.raw || 0;
  }
  if (!state.rawMode && el.editorScroll) {
    if ((savedScroll?.block || 0) === 0) {
      el.editorScroll.scrollTop = 0;
    } else {
      const maxS = Math.max(0, el.editorScroll.scrollHeight - el.editorScroll.clientHeight);
      el.editorScroll.scrollTop = Math.min(savedScroll.block, maxS);
    }
  }
  status.loadBacklinksAsync(payload.rel_path);
  if (isGraphOpen()) {
    graphView.handleActiveFileChanged(payload.rel_path);
  }
}

async function refreshCurrentFolderView() {
  if (!state.vault || state.currentFolderView === null) return;
  try {
    const overview = await invoke("get_folder_overview", {
      folderRel: state.currentFolderView,
    });
    if (state.currentFolderView === null) return;
    folderView.setOverview(overview);
    status.updateStatusBarMetrics();
  } catch {
    state.currentFolderView = null;
    sidebar.setActiveFolder(null);
    updateViewVisibility();
  }
}

async function openFolderView(folderRel = "") {
  if (!state.vault || state.activatingVault) return;
  const normalized = String(folderRel ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");

  await runGuardedNavigation({
    navTracker,
    saveCoordinator,
    hasConflict: () => Boolean(state.currentFile && state.externalConflict),
    onConflictBlocked: () => showToast("Resolve the disk conflict before switching folders", true),
    load: () => invoke("get_folder_overview", { folderRel: normalized }),
    apply: (overview) => {
      imageViewer.close({ restoreFocus: false, restoreScroll: false });
      rememberActiveNoteScroll();
      historyModal.close();
      conflict.clearConflictBanner();
      state.currentFile = null;
      if (isGraphFullscreen()) {
        state.graphDisplayMode = "side";
      }
      saveCoordinator.resetForNote(state.vault?.root_path || "", null);
      state.lastKnownDiskHash = null;
      state.lastKnownMtimeMs = null;
      state.lastKnownDiskMd = null;
      rawEditor.setValue("");
      state.currentFolderView = overview.folder_rel;
      pushNavEntry("folder", overview.folder_rel);

      folderView.setOverview(overview);
      sidebar.setActiveFolder(overview.folder_rel);
      updateViewVisibility();
      if (isGraphOpen()) {
        graphView.handleActiveFileChanged(null);
      }
    },
    onError: (err) => showToast(`Failed to open folder view: ${err}`, true),
  });
}

async function applyVaultSnapshot(snapshot, openInitial = true, preloadedInitialNote = null) {
  const prevRoot = state.vault?.root_path || "";
  const nextRoot = snapshot?.root_path || "";
  if (prevRoot !== nextRoot || !snapshot) {
    imageViewer.close({ restoreFocus: false, restoreScroll: false });
  }
  state.vault = snapshot;
  if (!snapshot) {
    navTracker.invalidate();
    noteScrollPositions.clear();
    state.currentFile = null;
    state.currentFolderView = null;
    saveCoordinator.resetForNote("", null);
    state.prefs.last_folder = null;
    rawEditor.setValue("");
    el.vaultName.textContent = "No Folder";
    sidebar.setTree([], null);
    sidebar.setActiveFolder(null);
    status.updateGitBranchUi(null);
    updateViewVisibility();
    return;
  }

  state.prefs.last_folder = snapshot.root_path;
  rememberWorkspaceInPrefs(snapshot.root_path, undefined);
  el.vaultName.textContent = snapshot.root_name;
  el.vaultName.parentElement.title = `${snapshot.root_path} (click to switch workspace)`;
  status.updateGitBranchUi(snapshot.git_branch || null);
  sidebar.setAssetsDir(snapshot.assets_dir || "_assets");
  sidebar.setTree(snapshot.tree, state.currentFile);

  if (openInitial && snapshot.initial_file) {
    if (
      preloadedInitialNote &&
      preloadedInitialNote.rel_path === snapshot.initial_file
    ) {
      navTracker.invalidate();
      applyOpenedNotePayload(preloadedInitialNote);
    } else {
      await openNote(snapshot.initial_file);
    }
  } else if (state.currentFolderView !== null && !state.currentFile && !isGraphFullscreen()) {
    await refreshCurrentFolderView();
    updateViewVisibility();
  } else if (!state.currentFile || isGraphOpen()) {
    updateViewVisibility();
  } else {
    editor.refreshLinkStyles();
  }

  if (openInitial && snapshot.root_path) {
    terminal.syncCwd(snapshot.root_path);
  }

  if (aiPanel.isOpen() || aiPanel.prefsLoaded) {
    aiPanel.refreshSkills();
    aiPanel.refreshHistoryView();
    aiPanel.syncActiveVault(snapshot.root_path);
  }
}

async function openNote(relPath) {
  if (!relPath || state.activatingVault) return;
  editor._cancelPendingCaretReveal();
  await runGuardedNavigation({
    navTracker,
    saveCoordinator,
    hasConflict: () => Boolean(state.externalConflict),
    onConflictBlocked: () =>
      showToast(
        state.currentFile === relPath
          ? "Resolve the disk conflict first"
          : "Resolve the disk conflict before switching notes",
        true
      ),
    isSameNoteTarget: (payload) => Boolean(payload?.rel_path && state.currentFile === payload.rel_path),
    load: () => invoke("open_note", { relPath }),
    apply: (payload) => applyOpenedNotePayload(payload),
    onError: (err) => showToast(`Failed to open note: ${err}`, true),
  });
}

function setVaultActivationLocked(locked) {
  const active = Boolean(locked);
  state.activatingVault = active;
  if (active && document.activeElement && typeof document.activeElement.blur === "function") {
    document.activeElement.blur();
  }
  for (const container of [el.appEl, el.editorStage, el.rawEditorView, el.folderView]) {
    if (!container) continue;
    container.inert = active;
    if (active) {
      container.setAttribute("aria-busy", "true");
    } else {
      container.removeAttribute("aria-busy");
    }
  }
  if (el.rawTextarea) {
    el.rawTextarea.readOnly = active || Boolean(state.readMode);
    el.rawTextarea.disabled = active;
  }
}

function dismissTransientDialogs() {
  modal.dismiss();
  diffModal.close();
  historyModal.close();
  quickSwitcher.close();
  assets.closeAssetPreview();
  sidebar.closeContextMenu();
  workspaceMenu?.close?.();
}

async function activateWorkspacePath(folderPath, { fromSavedList = false } = {}) {
  if (!folderPath || state.activatingVault) return;
  if (fromSavedList && workspaceKey(folderPath) === workspaceKey(state.vault?.root_path || "")) {
    return;
  }
  await runGuardedNavigation({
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
      if (snapshot?.root_path) {
        offerRecoveryDrafts(snapshot.root_path).catch(() => {});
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

async function handleSwitchWorkspace(folderPath) {
  await activateWorkspacePath(folderPath, { fromSavedList: true });
}

async function handleOpenFolder() {
  if (state.activatingVault) return;
  await runGuardedNavigation({
    navTracker,
    saveCoordinator,
    hasConflict: () => Boolean(state.externalConflict),
    onConflictBlocked: () => showToast("Resolve the disk conflict before opening another folder", true),
    load: () => invoke("pick_folder_path"),
    apply: async (folderPath) => {
      if (!folderPath) return;
      await activateWorkspacePath(folderPath, { fromSavedList: false });
    },
    onError: (err) => showToast(`Failed to open folder: ${err}`, true),
  });
}

async function handleRefreshVault() {
  if (!state.vault || state.activatingVault) return;
  const targetVault = state.vault.root_path;
  try {
    const snapshot = await invoke("refresh_vault");
    if ((state.vault?.root_path || "") !== targetVault) return;
    await applyVaultSnapshot(snapshot, false);
    if ((state.vault?.root_path || "") === targetVault && state.currentFile) {
      await conflict.checkActiveNoteExternalChange();
    }
  } catch (err) {
    showToast(`Refresh failed: ${err}`, true);
  }
}

async function toggleRawMode() {
  if (!state.currentFile || state.activatingVault) return;

  const activeVaultBefore = state.vault?.root_path || "";
  if (saveCoordinator.isDirty() || saveCoordinator.hasInFlight()) {
    const saved = await flushSave();
    if (!saved || state.activatingVault || (state.vault?.root_path || "") !== activeVaultBefore) {
      return;
    }
  }
  const activeFileBefore = state.currentFile;
  const preToggleRev = saveCoordinator.getRevisions().editRev;
  editor.closeInlineAi(false);
  if (!state.rawMode) {
    const blocks = editor.getBlocks();
    const rawMd = await serializeActiveBlocks(blocks);
    if (
      state.activatingVault ||
      (state.vault?.root_path || "") !== activeVaultBefore ||
      state.currentFile !== activeFileBefore ||
      state.externalConflict ||
      saveCoordinator.getRevisions().editRev !== preToggleRev
    ) {
      return;
    }
    rawEditor.setValue(rawMd);
    state.rawMode = true;
    editorFind.close(false);
    state.docMetricsDirty = true;
    updateViewVisibility();
    el.rawTextarea.focus();
  } else {
    const rawMd = rawEditor.getValue();
    const blocks = await invoke("parse_raw_markdown", { rawMd });
    if (
      state.activatingVault ||
      (state.vault?.root_path || "") !== activeVaultBefore ||
      state.currentFile !== activeFileBefore ||
      state.externalConflict ||
      saveCoordinator.getRevisions().editRev !== preToggleRev
    ) {
      return;
    }
    const collapsedIndices = state.prefs.collapsed_headings[foldKey(state.currentFile)] || [];
    editor.loadDocument(blocks, collapsedIndices);
    state.rawMode = false;
    rawEditor.setValue("");
    state.docMetricsDirty = true;
    updateViewVisibility();
    if (state.isDirty) {
      await flushSave();
    }
  }
}

function syncSidebarToggleLabel(collapsed) {
  if (!el.btnToggleSidebar) return;
  const label = collapsed ? "Show Sidebar" : "Hide Sidebar";
  el.btnToggleSidebar.title = `${label} (Ctrl+\\)`;
  el.btnToggleSidebar.setAttribute("aria-label", label);
}

function toggleSidebar() {
  state.prefs.sidebar_collapsed = !state.prefs.sidebar_collapsed;
  sidebar.setCollapsed(state.prefs.sidebar_collapsed);
  el.appEl?.classList.toggle("sidebar-collapsed", Boolean(state.prefs.sidebar_collapsed));
  syncSidebarToggleLabel(Boolean(state.prefs.sidebar_collapsed));
  if (!state.prefs.sidebar_collapsed && typeof todSlider !== "undefined") {
    requestAnimationFrame(() => todSlider.refreshLayout());
  }
  requestAnimationFrame(() => {
    syncSideGraphLayout();
    syncAiPanelLayout();
    status.fitBreadcrumb?.();
  });
  persistPrefs();
}

function initGraphResizer() {
  if (!el.graphResizer || !el.graphSideHost) return;
  let dragging = false;
  let startX = 0;
  let startWidth = 340;

  el.graphResizer.addEventListener("mousedown", (e) => {
    if (!isGraphSide() || el.graphSideHost.classList.contains("is-overlay")) return;
    dragging = true;
    startX = e.clientX;
    startWidth = el.graphSideHost.getBoundingClientRect().width;
    el.graphResizer.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const next = Math.min(560, Math.max(260, Math.round(startWidth - (e.clientX - startX))));
    el.graphSideHost.style.width = `${next}px`;
  });

  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    el.graphResizer.classList.remove("dragging");
    document.body.style.cursor = "";
    const width = Math.round(el.graphSideHost.getBoundingClientRect().width);
    setRightDrawerWidth(width);
    state.prefs.ai_panel_width = width;
    persistPrefs();
  });
}

async function setGraphDisplayMode(mode) {
  if (!state.vault && mode !== "closed") {
    showToast("Open a folder first", false);
    return;
  }
  if (mode !== "closed" && !isGraphOpen()) {
    if (state.externalConflict) {
      showToast("Resolve the disk conflict first", true);
      return;
    }
    if (state.isDirty || saveCoordinator.hasInFlight()) {
      const saved = await flushSave();
      if (!saved) return;
    }
  }
  if (mode === "side" && aiPanel.isOpen()) {
    aiPanel.close();
  }
  const wasOpen = isGraphOpen();
  const capturedFile = state.currentFile;
  const prevScrollTop = el.editorScroll ? el.editorScroll.scrollTop : null;
  const prevRawScrollTop = el.rawTextarea ? el.rawTextarea.scrollTop : null;
  const activeEl = document.activeElement;
  const hadEditorFocus = Boolean(
    !state.rawMode && activeEl && el.blocksContainer?.contains?.(activeEl)
  );
  const hadRawFocus = Boolean(state.rawMode && activeEl === el.rawTextarea);
  const prevSel = hadEditorFocus ? editor.captureSelState?.() || null : null;
  const prevRawSel = hadRawFocus
    ? {
        start: el.rawTextarea.selectionStart,
        end: el.rawTextarea.selectionEnd,
        dir: el.rawTextarea.selectionDirection || "none",
      }
    : null;

  state.graphDisplayMode = mode;
  updateViewVisibility();

  const restoreScrollAndCursor = () => {
    if (state.currentFile !== capturedFile || isGraphFullscreen()) return;
    if (el.editorScroll && prevScrollTop !== null && !state.rawMode) {
      el.editorScroll.scrollTop = prevScrollTop;
    }
    if (el.rawTextarea && prevRawScrollTop !== null && state.rawMode) {
      el.rawTextarea.scrollTop = prevRawScrollTop;
    }
    if (prevSel && !state.rawMode) {
      editor.restoreSelState?.(prevSel);
    } else if (prevRawSel && state.rawMode && el.rawTextarea) {
      el.rawTextarea.focus({ preventScroll: true });
      try {
        el.rawTextarea.setSelectionRange(prevRawSel.start, prevRawSel.end, prevRawSel.dir);
      } catch {
        // Ignore selection restore errors
      }
    }
  };
  restoreScrollAndCursor();
  requestAnimationFrame(restoreScrollAndCursor);

  if (mode === "closed" && wasOpen) {
    invoke("notify_graph_closed").catch(() => {});
  }
}

function initResponsiveLayoutObservers() {
  let layoutRaf = null;
  const schedule = () => {
    if (layoutRaf !== null) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = null;
      syncSideGraphLayout();
      syncAiPanelLayout();
      status.fitBreadcrumb?.();
    });
  };
  window.addEventListener("resize", schedule);
  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(schedule);
    if (el.canvasFrame) ro.observe(el.canvasFrame);
    if (el.titlebar) ro.observe(el.titlebar);
    if (el.breadcrumb) ro.observe(el.breadcrumb);
    const topbarRight = document.querySelector?.(".topbar-right");
    if (topbarRight) ro.observe(topbarRight);
    const sidebarSlot = document.querySelector?.(".topbar-sidebar-slot");
    if (sidebarSlot) ro.observe(sidebarSlot);
  }
}

function toggleGraphMode() {
  if (!state.vault) {
    showToast("Open a folder first", false);
    return;
  }
  if (isGraphOpen()) {
    setGraphDisplayMode("closed");
  } else {
    setGraphDisplayMode("side");
  }
}

initGraphResizer();
initResponsiveLayoutObservers();
initAutoScrollbars();

const todSlider = new TimeOfDaySliderController(
  {
    sliderEl: document.getElementById("tod-slider"),
    fillEl: document.getElementById("tod-fill"),
    thumbEl: document.getElementById("tod-thumb"),
    dotEls: document.querySelectorAll(".tod-dot"),
    labelEls: document.querySelectorAll(".tod-label"),
  },
  {
    onChange: (nextTheme) => {
      applyTheme(nextTheme);
      persistPrefs();
    },
  }
);

const titlebar = new TitlebarController(
  {
    titlebarEl: document.getElementById("titlebar"),
    winMinBtn: document.getElementById("btn-win-min"),
    winMaxBtn: document.getElementById("btn-win-max"),
    winCloseBtn: document.getElementById("btn-win-close"),
    pageMenuBtn: document.getElementById("btn-page-menu"),
    pageMenuEl: document.getElementById("page-menu"),
    readModeSwitch: document.getElementById("menu-toggle-read-mode"),
    formatBarSwitch: document.getElementById("menu-toggle-format-bar"),
    wideWidthSwitch: document.getElementById("menu-toggle-wide-width"),
    performanceModeSwitch: document.getElementById("menu-toggle-performance-mode"),
    collapseAllBtn: document.getElementById("menu-collapse-all"),
    expandAllBtn: document.getElementById("menu-expand-all"),
    rawModeBtn: document.getElementById("menu-toggle-raw"),
    terminalBtn: document.getElementById("menu-toggle-terminal"),
  },
  {
    onToggleReadMode: () => toggleReadMode(),
    onToggleFormatBar: () => toggleFormatBar(),
    onToggleWideWidth: () => toggleEditorWidthMode(),
    onTogglePerformanceMode: () => togglePerformanceMode(),
    onCollapseAll: () => {
      if (state.currentFile && !state.rawMode) editor.collapseAll();
    },
    onExpandAll: () => {
      if (state.currentFile && !state.rawMode) editor.expandAll();
    },
    onToggleRaw: () => toggleRawMode(),
    onToggleTerminal: () => terminal.toggle(),
    onRequestClose: () => closeGuard.requestClose(),
  }
);

const frobblyFab = new FrobblyFabController(
  {
    wrapEl: el.frobblyWrap,
    btnEl: el.btnToggleAi,
    frogSvgEl: el.frobblyFrogSvg,
  },
  {
    onActivate: () => aiPanel.toggle(),
    shouldHide: () => aiPanel.isOpen() || isGraphOpen(),
    onVisibilityChange: () => toastController.syncPosition(),
    isPerformanceMode: () => Boolean(state.performanceMode),
  }
);

const pondFrog = new PondFrogController(
  {
    frogEl: document.getElementById("pond-frog"),
    bodyEl: document.getElementById("pond-frog-body"),
    rippleEl: document.getElementById("pond-ripple"),
    speechEl: document.getElementById("pond-speech"),
  },
  {
    isPerformanceMode: () => Boolean(state.performanceMode),
  }
);

const settingsModal = new SettingsModal(
  {
    backdropEl: document.getElementById("settings-modal"),
    closeBtn: document.getElementById("settings-modal-close"),
    tabEls: document.querySelectorAll("[data-settings-tab]"),
    panelEls: document.querySelectorAll("[data-settings-panel]"),
  },
  {
    invoke,
    modal,
    getState: () => ({
      theme: state.prefs.theme,
      formatBarVisible: state.formatBarVisible,
      wideWidth: state.editorWidthMode === "wide",
      performanceMode: Boolean(state.performanceMode),
      graphicsMode: state.prefs.graphics_mode === "low_power" ? "low_power" : "auto",
      closeToTray: state.prefs.close_to_tray !== false,
      launchAtLogin: Boolean(state.prefs.launch_at_login),
      showTokenCount: Boolean(state.prefs.show_token_count),
      showCodeMathToolbar: Boolean(state.prefs.show_code_math_toolbar),
      zoomPercent: state.prefs.zoom_percent,
      vaultRoot: state.vault?.root_path || null,
      currentFile: state.currentFile || null,
      aiProfiles: aiPanel.prefs?.profiles || [],
      aiActiveProfileId: aiPanel.prefs?.active_profile_id || "",
      enableVaultTools: Boolean(aiPanel.enableVaultTools),
      enableWebSearch: Boolean(aiPanel.enableWebSearch),
    }),
    onSelectTheme: (nextTheme) => {
      applyTheme(nextTheme);
      persistPrefs();
    },
    onToggleFormatBar: () => toggleFormatBar(),
    onToggleWideWidth: () => toggleEditorWidthMode(),
    onTogglePerformanceMode: () => togglePerformanceMode(),
    onSelectGraphicsMode: (mode) => {
      state.prefs.graphics_mode = mode === "low_power" ? "low_power" : "auto";
      persistPrefs();
      showToast("Graphics setting saved. Restart Skillweaver to apply.");
    },
    onToggleCloseToTray: () => {
      state.prefs.close_to_tray = state.prefs.close_to_tray === false;
      persistPrefs();
      showToast(
        state.prefs.close_to_tray
          ? "Close to system tray enabled"
          : "Close to system tray disabled"
      );
    },
    onToggleLaunchAtLogin: async () => {
      const next = !state.prefs.launch_at_login;
      try {
        const applied = await invoke("set_launch_at_login", { enabled: next });
        state.prefs.launch_at_login = Boolean(applied);
        persistPrefs();
        showToast(
          state.prefs.launch_at_login
            ? "Start minimized to tray at login enabled"
            : "Start minimized to tray at login disabled"
        );
      } catch (err) {
        showToast(`Failed to update startup setting: ${err}`, true);
      }
    },
    onToggleShowTokenCount: () => {
      state.prefs.show_token_count = !state.prefs.show_token_count;
      persistPrefs();
      status.updateStatusBarMetrics();
    },
    onToggleShowCodeMathToolbar: () => {
      state.prefs.show_code_math_toolbar = !state.prefs.show_code_math_toolbar;
      persistPrefs();
      applyToolbarVisibility();
    },
    onStepZoom: (delta) => stepZoom(delta),
    onResetZoom: () => resetZoom(),
    onOpenAiSettings: async () => {
      await aiPanel.open();
      aiPanel.toggleSettings(true);
    },
    onSelectAiProfile: async (profileId) => {
      try {
        await aiPanel.ensurePrefsLoaded?.();
        if (typeof aiPanel.activateProfile === "function") {
          await aiPanel.activateProfile(profileId);
        }
      } catch (err) {
        showToast(`Failed to switch profile: ${err}`, true);
      }
    },
    onToggleVaultTools: () => {
      aiPanel.enableVaultTools = !aiPanel.enableVaultTools;
      state.prefs.ai_enable_vault_tools = aiPanel.enableVaultTools;
      try {
        localStorage.setItem("skillweaver.ai.vaultTools", aiPanel.enableVaultTools ? "1" : "0");
      } catch {
        // Ignore storage error
      }
      persistPrefs();
      aiPanel.renderChips?.();
    },
    onToggleWebSearch: () => {
      aiPanel.enableWebSearch = !aiPanel.enableWebSearch;
      state.prefs.ai_enable_web_search = aiPanel.enableWebSearch;
      try {
        localStorage.setItem("skillweaver.ai.webSearch", aiPanel.enableWebSearch ? "1" : "0");
      } catch {
        // Ignore storage error
      }
      persistPrefs();
      aiPanel.renderChips?.();
    },
    onOpenHistoryModal: () => historyModal.open(),
    showToast,
  }
);

/* Wire UI Controls */
const workspaceMenu = new WorkspaceMenuController(
  {
    triggerBtn: el.btnVaultName,
    menuEl: document.getElementById("workspace-menu"),
  },
  {
    getWorkspaces: () => (Array.isArray(state.prefs.workspaces) ? state.prefs.workspaces : []),
    getActivePath: () => state.vault?.root_path || state.prefs.last_folder || "",
    onSelectWorkspace: (folderPath) => handleSwitchWorkspace(folderPath),
    onRemoveWorkspace: (folderPath) => removeWorkspaceFromPrefs(folderPath),
    onOpenFolder: () => handleOpenFolder(),
  }
);

el.btnConflictDiff.addEventListener("click", conflict.openConflictDiff);
el.btnConflictKeep.addEventListener("click", conflict.resolveConflictKeepMine);
el.btnConflictReload.addEventListener("click", conflict.resolveConflictReload);
el.btnOpenFolder.addEventListener("click", handleOpenFolder);
async function handleStartWriting() {
  if (state.activatingVault) return;
  state.activatingVault = true;
  try {
    const snap = await invoke("create_default_notes_folder");
    state.currentFolderView = null;
    if (snap?.root_path) {
      rememberWorkspaceInPrefs(snap.root_path, snap.initial_file || undefined);
    }
    await applyVaultSnapshot(snap, false);
    if (snap?.initial_file) {
      await openNote(snap.initial_file);
      editor.focusBottomOrCreate?.();
    }
  } catch (err) {
    showToast(`Could not create notes folder: ${err}`, true);
  } finally {
    state.activatingVault = false;
  }
}

el.btnWelcomeStart?.addEventListener("click", handleStartWriting);
el.btnWelcomeOpen.addEventListener("click", handleOpenFolder);
el.btnNewNote.addEventListener("click", () => vaultOps.promptCreateNote(""));
el.btnWelcomeNew.addEventListener("click", () => vaultOps.promptCreateNote(""));
el.btnNewFolder.addEventListener("click", () => vaultOps.promptCreateFolder(""));
el.btnRefreshVault.addEventListener("click", handleRefreshVault);
el.btnQuickOpen?.addEventListener("click", () => {
  if (state.vault) quickSwitcher.open();
});
el.btnToggleSidebar?.addEventListener("click", toggleSidebar);
el.btnNavBack?.addEventListener("click", () => navigateHistoryStep(-1));
el.btnNavForward?.addEventListener("click", () => navigateHistoryStep(1));
el.btnOpenSettings?.addEventListener("click", async () => {
  await aiPanel.ensurePrefsLoaded?.().catch(() => {});
  settingsModal.open();
});
el.btnToggleFormatBar?.addEventListener("click", toggleFormatBar);
el.btnToggleWidth?.addEventListener("click", toggleEditorWidthMode);
el.btnToggleFold?.addEventListener("click", () => editor.toggleCollapseAll());
el.btnToggleRaw?.addEventListener("click", toggleRawMode);
el.btnHistory?.addEventListener("click", () => historyModal.open());
el.saveStatusTime?.addEventListener("click", () => historyModal.open());
el.btnToggleReadMode?.addEventListener("click", toggleReadMode);
el.btnToggleGraph?.addEventListener("click", toggleGraphMode);
el.btnToggleTerminal?.addEventListener("click", () => terminal.toggle());
el.btnToggleTheme?.addEventListener("click", () => {
  const order = ["morning", "afternoon", "night"];
  const curIdx = order.indexOf(normalizeTheme(state.prefs.theme));
  applyTheme(order[(curIdx + 1) % order.length]);
  persistPrefs();
});

el.docTitle.addEventListener("dblclick", () => {
  if (!state.currentFile) return;
  if (state.readMode) {
    notifyReadModeBlocked("Read Mode is on. Turn it off to rename this note.");
    return;
  }
  vaultOps.promptRenameEntry({ rel_path: state.currentFile, is_dir: false });
});

el.bottomClickZone.addEventListener("click", () => {
  if (editor.consumeSuppressedBottomClick()) return;
  if (state.currentFile && !state.rawMode) {
    if (state.readMode) {
      notifyReadModeBlocked();
      return;
    }
    editor.focusBottomOrCreate();
  }
});

el.backlinksToggle.addEventListener("click", () => {
  const expanded = el.backlinksToggle.getAttribute("aria-expanded") === "true";
  el.backlinksToggle.setAttribute("aria-expanded", String(!expanded));
  el.backlinksList.hidden = expanded;
});

el.rawTextarea.addEventListener("select", () => status.scheduleStatusSelectionUpdate(32));
el.rawTextarea.addEventListener("keyup", () => status.scheduleStatusSelectionUpdate(32));
el.rawTextarea.addEventListener("mouseup", () => status.scheduleStatusSelectionUpdate(32));

el.statusGitBranch?.addEventListener("click", () => terminal.toggle());
el.statusModeBtn?.addEventListener("click", () => {
  if (isGraphFullscreen()) {
    setGraphDisplayMode("side");
  } else if (state.currentFile) {
    toggleRawMode();
  }
});

document.addEventListener("selectionchange", () => {
  if (state.currentFile && !isGraphFullscreen()) {
    status.scheduleStatusSelectionUpdate(32);
  }
});

/* Window Zoom Shortcuts (VS Code-style, capture phase so they work everywhere) */
window.addEventListener(
  "keydown",
  (e) => {
    if (imageViewer.isOpen()) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

    const isZoomIn =
      e.code === "Equal" ||
      e.code === "NumpadAdd" ||
      e.key === "+" ||
      e.key === "=";
    const isZoomOut =
      e.code === "Minus" ||
      e.code === "NumpadSubtract" ||
      e.key === "-" ||
      e.key === "_";
    const isZoomReset =
      !e.shiftKey &&
      (e.code === "Digit0" || e.code === "Numpad0" || e.key === "0");

    if (isZoomIn) {
      e.preventDefault();
      stepZoom(ZOOM_STEP_PERCENT);
    } else if (isZoomOut) {
      e.preventDefault();
      stepZoom(-ZOOM_STEP_PERCENT);
    } else if (isZoomReset) {
      e.preventDefault();
      resetZoom();
    }
  },
  true
);

/* Global Keyboard Shortcuts & Activation Input Lock */
document.addEventListener(
  "beforeinput",
  (e) => {
    if (state.activatingVault) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  },
  true
);

document.addEventListener("paste", (e) => {
  if (state.activatingVault || !state.readMode || imageViewer.isOpen()) return;
  if (!state.currentFile || isGraphFullscreen() || state.currentFolderView !== null) return;
  const modalHidden = document.getElementById("input-modal")?.hidden !== false;
  if (!modalHidden || quickSwitcher.isOpen()) return;
  const activeEl = document.activeElement;
  const target = e.target;
  const inExternal =
    target?.closest?.(".sidebar, .ai-panel, .modal-card, .graph-view, .terminal-panel, .editor-find-bar") ||
    activeEl?.closest?.(".sidebar, .ai-panel, .modal-card, .graph-view, .terminal-panel, .editor-find-bar");
  if (inExternal) return;
  e.preventDefault();
  notifyReadModeBlocked();
});

document.addEventListener("cut", (e) => {
  if (state.activatingVault || imageViewer.isOpen()) return;
  const activeEl = document.activeElement;
  const isTypingField =
    activeEl?.tagName === "INPUT" ||
    activeEl?.tagName === "TEXTAREA" ||
    activeEl?.isContentEditable;
  const isEditorTypingField = Boolean(activeEl && el.blocksContainer?.contains?.(activeEl));
  const isExternalTypingField = isTypingField && !isEditorTypingField;
  const modalHidden = document.getElementById("input-modal")?.hidden !== false;
  if (
    state.readMode &&
    !isGraphFullscreen() &&
    state.currentFile &&
    state.currentFolderView === null &&
    modalHidden &&
    !quickSwitcher.isOpen() &&
    (!isExternalTypingField || activeEl === el.rawTextarea)
  ) {
    e.preventDefault();
    notifyReadModeBlocked();
    return;
  }
  if (
    !state.rawMode &&
    !isGraphFullscreen() &&
    state.currentFile &&
    modalHidden &&
    !quickSwitcher.isOpen() &&
    !isExternalTypingField &&
    editor.hasBlockSelection()
  ) {
    e.preventDefault();
    editor.cutSelectedBlocks();
  }
});

document.addEventListener("keydown", (e) => {
  if (state.activatingVault) {
    e.preventDefault();
    return;
  }
  if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "l") {
    const focused = editor.getFocusedBlock();
    if (focused) {
      e.preventDefault();
      const bid = editor.ensureBlockId(focused.idx);
      if (bid) vaultOps.copyBlockLink(bid);
    }
    return;
  }

  if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "h") {
    if (state.vault) {
      e.preventDefault();
      historyModal.open();
    }
    return;
  }

  if (e.key === "F11" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) {
      titlebar.toggleFullscreen();
    }
    return;
  }

  if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowLeft") {
    e.preventDefault();
    navigateHistoryStep(-1);
    return;
  }

  if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowRight") {
    e.preventDefault();
    navigateHistoryStep(1);
    return;
  }

  if (e.key === "Escape" && workspaceMenu.isOpen()) {
    e.preventDefault();
    workspaceMenu.close({ restoreFocus: true });
    return;
  }

  if (e.key === "Escape" && titlebar.isPageMenuOpen()) {
    e.preventDefault();
    titlebar.closePageMenu();
    return;
  }

  if (e.key === "Escape" && settingsModal.isOpen() && !modal.isOpen()) {
    e.preventDefault();
    settingsModal.close();
    return;
  }

  if (e.key === "Escape" && historyModal.isOpen() && !modal.isOpen()) {
    e.preventDefault();
    historyModal.close();
    return;
  }

  if (e.key === "Escape" && diffModal.isOpen()) {
    e.preventDefault();
    diffModal.close();
    return;
  }

  if (e.key === "Escape" && el.assetPreviewModal && !el.assetPreviewModal.hidden) {
    e.preventDefault();
    assets.closeAssetPreview();
    return;
  }

  if (e.key === "Escape" && isGraphFullscreen() && !quickSwitcher.isOpen()) {
    const modalEl = document.getElementById("input-modal");
    if (!modalEl || modalEl.hidden) {
      e.preventDefault();
      if (!graphView.handleEscape()) {
        setGraphDisplayMode("side");
      }
      return;
    }
  }

  if (
    e.key === "Escape" &&
    isGraphSide() &&
    el.graphSideHost?.classList.contains("is-overlay") &&
    !quickSwitcher.isOpen() &&
    !settingsModal.isOpen() &&
    !historyModal.isOpen() &&
    !diffModal.isOpen()
  ) {
    const modalEl = document.getElementById("input-modal");
    if (!modalEl || modalEl.hidden) {
      e.preventDefault();
      if (!graphView.handleEscape()) {
        setGraphDisplayMode("closed");
      }
      return;
    }
  }

  if (
    e.key === "Escape" &&
    aiPanel.isOpen() &&
    !quickSwitcher.isOpen() &&
    !settingsModal.isOpen() &&
    !historyModal.isOpen() &&
    !diffModal.isOpen()
  ) {
    const modalEl = document.getElementById("input-modal");
    if (!modalEl || modalEl.hidden) {
      if (aiPanel.handleEscape()) {
        e.preventDefault();
        return;
      }
      if (el.aiPanel?.classList.contains("is-overlay")) {
        e.preventDefault();
        aiPanel.close();
        return;
      }
    }
  }

  const activeEl = document.activeElement;
  const isTypingField =
    activeEl?.tagName === "INPUT" ||
    activeEl?.tagName === "TEXTAREA" ||
    activeEl?.isContentEditable;
  const isEditorTypingField = Boolean(activeEl && el.blocksContainer?.contains?.(activeEl));
  const isExternalTypingField = isTypingField && !isEditorTypingField;
  const modalHidden = document.getElementById("input-modal")?.hidden !== false;

  if (e.key === "Escape" && editorFind.isOpen) {
    e.preventDefault();
    editorFind.close(true);
    return;
  }

  if (
    state.readMode &&
    !isGraphFullscreen() &&
    state.currentFile &&
    state.currentFolderView === null &&
    modalHidden &&
    !quickSwitcher.isOpen() &&
    (!isExternalTypingField || activeEl === el.rawTextarea) &&
    !settingsModal.isOpen() &&
    !historyModal.isOpen() &&
    !diffModal.isOpen() &&
    !imageViewer.isOpen() &&
    !(el.assetPreviewModal && !el.assetPreviewModal.hidden)
  ) {
    const modKey = e.ctrlKey || e.metaKey;
    const lowKey = String(e.key || "").toLowerCase();
    const isReadModeEditMod =
      modKey &&
      !e.altKey &&
      ((!e.shiftKey && ["b", "i", "e", "d", "z", "y", "x", "v"].includes(lowKey)) ||
        (e.shiftKey && ["x", "h"].includes(lowKey)));
    const isInteractiveToggle = Boolean(
      activeEl?.tagName === "BUTTON" ||
        activeEl?.tagName === "A" ||
        (activeEl?.tagName === "INPUT" && activeEl.type === "checkbox") ||
        activeEl?.closest?.(".fm-toggle-pill, .heading-toggle, .collapsed-badge")
    );
    const isReadModeEditBare =
      !modKey &&
      !e.altKey &&
      (e.key === "Backspace" ||
        e.key === "Delete" ||
        (e.key === "Enter" && !isInteractiveToggle) ||
        (e.key &&
          e.key.length === 1 &&
          (e.key !== " " || activeEl === el.rawTextarea)));
    if (isReadModeEditMod || isReadModeEditBare) {
      e.preventDefault();
      notifyReadModeBlocked();
      return;
    }
  }

  if (
    !state.rawMode &&
    !isGraphFullscreen() &&
    state.currentFile &&
    modalHidden &&
    !quickSwitcher.isOpen() &&
    !isExternalTypingField &&
    editor.hasBlockSelection()
  ) {
    if (e.key === "Escape") {
      e.preventDefault();
      editor.clearBlockSelection();
      return;
    }
    if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      editor.deleteSelectedBlocks();
      return;
    }
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (state.readMode) return;
      e.preventDefault();
      editor.outdentSelectedBlocks(e.shiftKey ? 1 : -1);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      editor.selectAllBlocks();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "x") {
      e.preventDefault();
      editor.cutSelectedBlocks();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "c") {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        e.preventDefault();
        const blocks = editor.getSelectedBlocks().map((x) => x.block);
        invoke("serialize_blocks_to_md", { blocks })
          .then((md) => navigator.clipboard.writeText(md))
          .then(() => showToast(`Copied ${blocks.length} block${blocks.length === 1 ? "" : "s"}`))
          .catch((err) => showToast(`Copy failed: ${err}`, true));
        return;
      }
    }
  }

  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;

  const key = e.key.toLowerCase();

  if (
    !e.defaultPrevented &&
    !e.altKey &&
    !state.rawMode &&
    !isGraphFullscreen() &&
    state.currentFile &&
    modalHidden &&
    !quickSwitcher.isOpen() &&
    !isExternalTypingField
  ) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const r = sel.getRangeAt(0);
      const startEl =
        r.startContainer.nodeType === Node.ELEMENT_NODE
          ? r.startContainer
          : r.startContainer.parentElement;
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (editable && el.blocksContainer?.contains?.(editable) && editable.contains(r.endContainer)) {
        if (key === "b" && !e.shiftKey) {
          e.preventDefault();
          editor.toggleInlineTag("STRONG");
          return;
        }
        if (key === "i" && !e.shiftKey) {
          e.preventDefault();
          editor.toggleInlineTag("EM");
          return;
        }
        if (key === "x" && e.shiftKey) {
          e.preventDefault();
          editor.toggleInlineTag("DEL");
          return;
        }
        if (key === "e" && !e.shiftKey) {
          const isColAligned =
            !editor.tableMenuEl?.hidden && editor.activeTableSelection?.type === "col";
          if (!isColAligned) {
            e.preventDefault();
            editor.toggleInlineTag("CODE");
            return;
          }
        }
      }
    }
  }

  if (key === "f" && !e.shiftKey) {
    if (!isGraphFullscreen() && state.currentFile && state.currentFolderView === null && !quickSwitcher.isOpen()) {
      const inOtherPanel = activeEl?.closest?.(".sidebar, .ai-panel, .modal-card, .graph-view");
      if (!inOtherPanel) {
        e.preventDefault();
        editorFind.open();
      }
    }
  } else if (e.key === "," && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    aiPanel.ensurePrefsLoaded?.().catch(() => {}).finally(() => settingsModal.toggle());
  } else if (e.code === "Backquote" || e.key === "`" || e.key === "~") {
    e.preventDefault();
    terminal.toggle();
  } else if (key === "g" && e.shiftKey) {
    e.preventDefault();
    if (!state.vault) {
      showToast("Open a folder first", false);
      return;
    }
    setGraphDisplayMode(isGraphFullscreen() ? "closed" : "fullscreen");
  } else if (key === "g" && !e.shiftKey) {
    e.preventDefault();
    toggleGraphMode();
  } else if (key === "j" && !e.shiftKey) {
    e.preventDefault();
    if (editor.hasBlockSelection() && !state.rawMode && !isGraphFullscreen()) {
      aiPanel.focusOnHighlightedBlocks(editor.getSelectedBlocksForAi());
      return;
    }
    const selCtx = editor.getSelectedTextContext();
    if (selCtx) {
      aiPanel.attachSelection(selCtx);
    } else {
      const focused = editor.getFocusedBlock();
      if (focused) {
        aiPanel.attachBlock(focused.block);
      } else {
        aiPanel.toggle();
      }
    }
  } else if (key === "a" && e.shiftKey) {
    e.preventDefault();
    aiPanel.toggle();
  } else if (key === "h" && e.shiftKey && !state.rawMode && !isGraphFullscreen() && state.currentFile) {
    if (editor.applyLastUsedColor()) {
      e.preventDefault();
    }
  } else if (key === "d" && !e.shiftKey && !state.rawMode) {
    if (editor.hasBlockSelection()) {
      e.preventDefault();
      editor.duplicateSelectedBlocks();
      return;
    }
    const focused = editor.getFocusedBlock();
    if (focused) {
      e.preventDefault();
      editor.duplicateBlock(focused.idx);
    }
  } else if (key === "o" && e.shiftKey) {
    e.preventDefault();
    if (state.currentFile && !state.rawMode && !isGraphFullscreen()) {
      docOutline.toggle();
    }
  } else if (key === "o" && !e.shiftKey) {
    e.preventDefault();
    handleOpenFolder();
  } else if (key === "n" && !e.shiftKey) {
    e.preventDefault();
    vaultOps.promptCreateNote("");
  } else if (key === "s" && !e.shiftKey) {
    e.preventDefault();
    if (state.externalConflict) {
      showToast("Resolve the disk conflict banner to save", true);
      return;
    }
    saveCoordinator.markDirty("manual");
    flushSave({ drainNewer: false, trigger: "manual" });
  } else if ((key === "p" || key === "k") && !e.shiftKey) {
    e.preventDefault();
    if (state.vault) quickSwitcher.open();
  } else if (e.key === "\\" && !e.shiftKey) {
    e.preventDefault();
    toggleSidebar();
  } else if (key === "m" && e.shiftKey) {
    e.preventDefault();
    toggleRawMode();
  } else if (key === "t" && e.shiftKey && !e.altKey) {
    if (state.currentFile && !state.rawMode && !isGraphFullscreen() && state.currentFolderView === null) {
      e.preventDefault();
      toggleFormatBar();
    }
  } else if (e.key === "[" && e.shiftKey) {
    e.preventDefault();
    if (state.currentFile && !state.rawMode) editor.collapseAll();
  } else if (e.key === "]" && e.shiftKey) {
    e.preventDefault();
    if (state.currentFile && !state.rawMode) editor.expandAll();
  } else if (key === "z" && !state.rawMode && !quickSwitcher.isOpen()) {
    const activeTag = document.activeElement?.tagName;
    if (activeTag === "INPUT" || activeTag === "TEXTAREA" || document.activeElement?.closest?.(".ai-panel")) return;
    if (e.shiftKey) {
      if (editor.redo()) e.preventDefault();
    } else if (editor.undo()) {
      e.preventDefault();
    }
  } else if (key === "y" && !e.shiftKey && !state.rawMode && !quickSwitcher.isOpen()) {
    const activeTag = document.activeElement?.tagName;
    if (activeTag === "INPUT" || activeTag === "TEXTAREA" || document.activeElement?.closest?.(".ai-panel")) return;
    if (editor.redo()) e.preventDefault();
  }
});

window.addEventListener("beforeunload", (e) => {
  if (state.externalConflict) {
    conflict.flushConflictDraftSave();
  }
  closeGuard.handleBeforeUnload(e);
});

/* Bootstrap */
const indexProgressPill = document.getElementById("index-progress-pill");
const indexProgressTitle = document.getElementById("index-progress-title");
const indexProgressDetail = document.getElementById("index-progress-detail");
const indexProgressBar = document.getElementById("index-progress-bar");
let indexShowTimer = null;
let indexHideTimer = null;

function handleIndexProgress(payload) {
  if (!indexProgressPill || !payload) return;
  const phase = String(payload.phase || "");
  if (phase === "ready") {
    if (indexShowTimer) {
      clearTimeout(indexShowTimer);
      indexShowTimer = null;
    }
    if (!indexProgressPill.hidden) {
      if (indexProgressBar) indexProgressBar.style.width = "100%";
      if (indexProgressTitle) indexProgressTitle.textContent = "Vault indexed";
      if (indexProgressDetail) indexProgressDetail.textContent = "";
      if (indexHideTimer) clearTimeout(indexHideTimer);
      indexHideTimer = setTimeout(() => {
        indexProgressPill.hidden = true;
      }, 350);
    }
    return;
  }

  if (indexHideTimer) {
    clearTimeout(indexHideTimer);
    indexHideTimer = null;
  }

  const updateDom = () => {
    const done = Number(payload.done) || 0;
    const total = Math.max(1, Number(payload.total) || 1);
    let pct = Math.min(98, Math.max(6, Math.round((done / total) * 100)));
    if (phase === "scanning") pct = 8;
    else if (phase === "graph") pct = 95;

    if (indexProgressTitle) {
      indexProgressTitle.textContent =
        phase === "graph"
          ? "Clustering graph..."
          : phase === "scanning"
            ? "Scanning vault..."
            : "Indexing vault...";
    }
    if (indexProgressDetail) {
      indexProgressDetail.textContent = payload.detail || "";
    }
    if (indexProgressBar) {
      indexProgressBar.style.width = `${pct}%`;
    }
    indexProgressPill.hidden = false;
  };

  if (!indexProgressPill.hidden) {
    updateDom();
  } else if (!indexShowTimer) {
    indexShowTimer = setTimeout(() => {
      indexShowTimer = null;
      updateDom();
    }, 180);
  }
}

async function init() {
  el.saveStatus?.addEventListener("click", (e) => {
    if (e.target.closest?.('[data-action="retry-save"]')) {
      saveCoordinator.retryNow();
    }
  });
  document.documentElement.classList.toggle("performance-mode", Boolean(state.performanceMode));
  document.documentElement.classList.toggle("window-hidden", Boolean(document.hidden));
  document.addEventListener("visibilitychange", () => {
    document.documentElement.classList.toggle("window-hidden", Boolean(document.hidden));
    if (!document.hidden && state.currentFile && lastSaveStatusKey === "saved") {
      updateSaveStatusTimestamp();
    }
  });
  window.addEventListener("focus", () => {
    if (!document.hidden) {
      document.documentElement.classList.remove("window-hidden");
      if (state.currentFile && lastSaveStatusKey === "saved") {
        updateSaveStatusTimestamp();
      }
    }
  });
  const refreshSaveTimeOnInteract = () => {
    if (state.currentFile && lastSaveStatusKey === "saved") {
      updateSaveStatusTimestamp();
    }
  };
  el.saveHistoryWrap?.addEventListener("pointerenter", refreshSaveTimeOnInteract);
  el.saveStatusTime?.addEventListener("focus", refreshSaveTimeOnInteract);
  const startupPromise = invoke("get_startup_state");

  await tauriListen("app:close-requested", () => {
    closeGuard.requestClose();
  });

  await tauriListen("app:hide-to-tray", () => {
    closeGuard.requestHideToTray();
  });

  tauriListen("vault:fs-changed", (event) => {
    conflict.enqueueFsChangedEvent(event?.payload);
  });

  tauriListen("vault:index-progress", (event) => {
    handleIndexProgress(event?.payload);
  });

  tauriListen("terminal-prompt", () => {
    if (state.vault) {
      status.refreshGitBranch();
    }
  });

  window.addEventListener("focus", () => {
    if (state.vault && state.currentFile && !state.fsEventQueueRunning) {
      conflict.checkActiveNoteExternalChange();
    }
    if (state.vault) {
      status.refreshGitBranch();
    }
  });

  try {
    const startup = await startupPromise;
    state.prefs = { ...state.prefs, ...(startup.prefs || {}) };
    const toolPerms = resolveAiToolPermissions(state.prefs, localStorage);
    aiPanel.enableVaultTools = toolPerms.vaultTools;
    aiPanel.enableWebSearch = toolPerms.webSearch;
    state.prefs.ai_enable_vault_tools = toolPerms.vaultTools;
    state.prefs.ai_enable_web_search = toolPerms.webSearch;
    const displayPrefs = resolveUiDisplayPrefs(state.prefs, localStorage);
    state.formatBarVisible = displayPrefs.formatBarVisible;
    state.editorWidthMode = displayPrefs.editorWidthMode;
    state.performanceMode = displayPrefs.performanceMode;
    state.prefs.format_bar_visible = displayPrefs.formatBarVisible;
    state.prefs.editor_width_mode = displayPrefs.editorWidthMode;
    state.prefs.reduce_animations = displayPrefs.performanceMode;
    try {
      localStorage.setItem("skillweaver.ai.vaultTools", toolPerms.vaultTools ? "1" : "0");
      localStorage.setItem("skillweaver.ai.webSearch", toolPerms.webSearch ? "1" : "0");
      localStorage.setItem(FORMAT_BAR_STORAGE_KEY, displayPrefs.formatBarVisible ? "true" : "false");
      localStorage.setItem(EDITOR_WIDTH_STORAGE_KEY, displayPrefs.editorWidthMode);
      const reduceVal = displayPrefs.performanceMode ? "true" : "false";
      localStorage.setItem(REDUCE_ANIMATIONS_STORAGE_KEY, reduceVal);
      localStorage.setItem(LEGACY_PERFORMANCE_MODE_STORAGE_KEY, reduceVal);
    } catch {
      // Ignore storage access errors
    }
    aiPanel.renderChips?.();
    if (typeof settingsModal !== "undefined") {
      settingsModal.syncState();
    }
    if (toolPerms.migrated || displayPrefs.migrated) {
      persistPrefs();
    }
    if (!state.prefs.collapsed_headings) {
      state.prefs.collapsed_headings = {};
    }
    if (!Array.isArray(state.prefs.workspaces)) {
      state.prefs.workspaces = [];
    }
    if (!state.prefs.last_files_by_workspace || typeof state.prefs.last_files_by_workspace !== "object") {
      state.prefs.last_files_by_workspace = {};
    }
    if (startup.vault?.root_path) {
      rememberWorkspaceInPrefs(
        startup.vault.root_path,
        startup.initial_note?.rel_path || startup.vault.initial_file || undefined
      );
    }
    state.prefs.zoom_percent = clampZoomPercent(state.prefs.zoom_percent);
    applyNoteZoomCss(state.prefs.zoom_percent);
    // Native zoom and window background color are already applied in Rust setup().
    applyPerformanceMode();
    applyToolbarVisibility();
    applyReadMode(Boolean(state.prefs.read_mode), { persist: false, toast: false });
    applyTheme(state.prefs.theme, { syncNativeBg: false });
    sidebar.setWidth(state.prefs.sidebar_width);
    sidebar.setCollapsed(state.prefs.sidebar_collapsed);
    el.appEl?.classList.toggle("sidebar-collapsed", Boolean(state.prefs.sidebar_collapsed));
    syncSidebarToggleLabel(Boolean(state.prefs.sidebar_collapsed));
    docOutline.setWidth(state.prefs.outline_width);
    terminal.setHeight(state.prefs.terminal_height);
    setRightDrawerWidth(state.prefs.ai_panel_width);
    await applyVaultSnapshot(startup.vault, true, startup.initial_note || null);
    if (startup.vault?.root_path) {
      offerRecoveryDrafts(startup.vault.root_path).catch(() => {});
    }
    if (state.prefs.ai_panel_open) {
      await aiPanel.open();
    }
  } catch (err) {
    showToast(`Startup failed: ${err}`, true);
    updateViewVisibility();
  } finally {
    setTimeout(() => el.appEl?.classList.remove("sw-booting"), 180);
  }
}

async function offerRecoveryDrafts(vaultRoot) {
  if (!vaultRoot) return;
  const drafts = await invoke("list_recovery_drafts", { vaultRoot });
  if (!Array.isArray(drafts) || !drafts.length) return;
  await offerRecoveryDraftsWith({
    drafts,
    vaultRoot,
    isCurrentVault: (vr) => (state.vault?.root_path || "") === vr,
    modal,
    createNote: (args) => invoke("create_note", args),
    applyVaultSnapshot,
    openNote,
    clearDraft: (args) => invoke("clear_recovery_draft", args),
    showToast,
  });
}

init();
