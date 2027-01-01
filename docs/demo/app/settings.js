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

import { escapeHtml } from "../inline.js";
import { normalizeTheme } from "./theme.js";

const FALLBACK_VERSION = "1.7.1";
const DEFAULT_HISTORY_LIMIT_DESC = "Applies to this notes folder.";
const CHECKING_HISTORY_LIMIT_DESC = "Checking old versions...";
const CHANGING_HISTORY_LIMIT_DESC = "Changing the limit...";

function formatHistorySpace(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatPurgeBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

function limitToSelectValue(maxVersions, retentionBroken = false) {
  if (retentionBroken) return "unlimited";
  return maxVersions == null ? "unlimited" : String(maxVersions);
}

const SHORTCUT_SECTIONS = [
  {
    title: "Navigation & Workspace",
    items: [
      ["Open Settings", "Ctrl+,"],
      ["Search your notes", "Ctrl+K / Ctrl+P"],
      ["Toggle Sidebar", "Ctrl+\\"],
      ["Toggle Fullscreen", "F11"],
      ["Back / Forward", "Alt+Left / Alt+Right"],
      ["Open Folder", "Ctrl+O"],
      ["New Note", "Ctrl+N"],
      ["Version History", "Alt+H"],
      ["Graph View (Side / Full)", "Ctrl+G / Ctrl+Shift+G"],
      ["Document Outline", "Ctrl+Shift+O"],
    ],
  },
  {
    title: "Frobbly AI",
    items: [
      ["Ask Frobbly", "Ctrl+J"],
      ["Toggle Frobbly Panel", "Ctrl+Shift+A"],
      ["Inline Frobbly", "/ai"],
      ["Page & Skill Mentions", "@@ / @"],
    ],
  },
  {
    title: "Editor & Formatting",
    items: [
      ["Toggle Format Bar", "Ctrl+Shift+T"],
      ["Collapse / Expand All", "Ctrl+Shift+[ / ]"],
      ["Find in Note", "Ctrl+F"],
      ["Save Note", "Ctrl+S"],
      ["Bold / Italic / Strike", "Ctrl+B / Ctrl+I / Ctrl+Shift+X"],
      ["Inline Code", "Ctrl+E"],
      ["Last Used Color", "Ctrl+Shift+H"],
      ["Duplicate Block", "Ctrl+D"],
      ["Copy Block Link", "Alt+Shift+L"],
      ["Text & Button Size", "Ctrl+= / Ctrl+- / Ctrl+0"],
    ],
  },
  {
    title: "Tables (when column selected)",
    items: [
      ["Align Left", "Ctrl+L"],
      ["Align Center", "Ctrl+E"],
      ["Align Right", "Ctrl+R"],
      ["Duplicate Column / Row", "Ctrl+D"],
      ["Reorder Columns & Body Rows", "Drag 6-dot handle"],
    ],
  },
  {
    title: "Advanced",
    items: [
      ["Toggle Terminal", "Ctrl+`"],
      ["Toggle Raw Markdown", "Ctrl+Shift+M"],
    ],
  },
];

export function normalizeEditorWidthMode(raw) {
  return String(raw || "").trim().toLowerCase() === "wide" ? "wide" : "default";
}

/**
 * Resolves crash-safe display preferences from durable `ui.prefs`, migrating
 * legacy `localStorage` values once when `ui.prefs` fields are null/missing.
 * Durable `ui.prefs` values always win over `localStorage`.
 */
export function resolveUiDisplayPrefs(prefs, storage) {
  const safeGet = (key) => {
    try {
      return storage && typeof storage.getItem === "function" ? storage.getItem(key) : null;
    } catch {
      return null;
    }
  };
  let migrated = false;

  let formatBarVisible;
  if (typeof prefs?.format_bar_visible === "boolean") {
    formatBarVisible = prefs.format_bar_visible;
  } else {
    const legacy = safeGet("skillweaver.formatBarVisible");
    formatBarVisible = legacy !== "false";
    if (legacy !== null) migrated = true;
  }

  let editorWidthMode;
  if (typeof prefs?.editor_width_mode === "string") {
    editorWidthMode = normalizeEditorWidthMode(prefs.editor_width_mode);
  } else {
    const legacy = safeGet("skillweaver.editorWidthMode");
    editorWidthMode = legacy === "wide" ? "wide" : "default";
    if (legacy !== null) migrated = true;
  }

  let performanceMode;
  if (typeof prefs?.reduce_animations === "boolean") {
    performanceMode = prefs.reduce_animations;
  } else {
    const legacyNext = safeGet("skillweaver.reduceAnimations");
    const legacyOld = safeGet("skillweaver.performanceMode");
    if (legacyNext !== null) {
      performanceMode = legacyNext === "true";
      migrated = true;
    } else if (legacyOld !== null) {
      performanceMode = legacyOld === "true";
      migrated = true;
    } else {
      performanceMode = false;
    }
  }

  return { formatBarVisible, editorWidthMode, performanceMode, migrated };
}

/**
 * Unified Settings modal anchored to the pinned sidebar Settings row (Ctrl+,).
 * Hosts Appearance, Frobbly AI, History & Storage, Keyboard Shortcuts, and About / Version.
 */
export class SettingsModal {
  constructor(
    { backdropEl, closeBtn, tabEls, panelEls },
    {
      invoke,
      modal,
      getState,
      onSelectTheme,
      onToggleFormatBar,
      onToggleWideWidth,
      onTogglePerformanceMode,
      onSelectGraphicsMode,
      onToggleCloseToTray,
      onToggleLaunchAtLogin,
      onToggleShowTokenCount,
      onToggleShowCodeMathToolbar,
      onStepZoom,
      onResetZoom,
      onOpenAiSettings,
      onSelectAiProfile,
      onToggleVaultTools,
      onToggleWebSearch,
      onOpenHistoryModal,
      onHistorySettingsChanged,
      onRecoverConflictCopy,
      onToggleAutoUpdates,
      updateController,
      showToast,
    } = {}
  ) {
    this.backdropEl = backdropEl;
    this.panelEl = backdropEl?.querySelector?.(".modal-panel") || null;
    this.tabEls = Array.from(tabEls || []);
    this.panelEls = Array.from(panelEls || []);
    this.invoke = invoke;
    this.modal = modal;
    this.getState = getState || (() => ({}));
    this.onSelectTheme = onSelectTheme || (() => {});
    this.onToggleFormatBar = onToggleFormatBar || (() => {});
    this.onToggleWideWidth = onToggleWideWidth || (() => {});
    this.onTogglePerformanceMode = onTogglePerformanceMode || (() => {});
    this.onSelectGraphicsMode = onSelectGraphicsMode || (() => {});
    this.onToggleCloseToTray = onToggleCloseToTray || (() => {});
    this.onToggleLaunchAtLogin = onToggleLaunchAtLogin || (() => {});
    this.onToggleShowTokenCount = onToggleShowTokenCount || (() => {});
    this.onToggleShowCodeMathToolbar = onToggleShowCodeMathToolbar || (() => {});
    this.onStepZoom = onStepZoom || (() => {});
    this.onResetZoom = onResetZoom || (() => {});
    this.onOpenAiSettings = onOpenAiSettings || (() => {});
    this.onSelectAiProfile = onSelectAiProfile || (() => {});
    this.onToggleVaultTools = onToggleVaultTools || (() => {});
    this.onToggleWebSearch = onToggleWebSearch || (() => {});
    this.onOpenHistoryModal = onOpenHistoryModal || (() => {});
    this.onHistorySettingsChanged = onHistorySettingsChanged || (() => {});
    this.onRecoverConflictCopy = onRecoverConflictCopy || (async () => null);
    this.onToggleAutoUpdates = onToggleAutoUpdates || (() => {});
    this.updateController = updateController || null;
    this.showToast = showToast || (() => {});

    this.activeTab = "appearance";
    this._prevFocus = null;
    this._historyCfg = {
      enabled: false,
      share_in_git: false,
      max_versions: 10,
      retention_broken: false,
      history_bytes: 0,
      warning: null,
    };
    this._historyBusy = false;
    this._historyLimitStatus = null;
    this._conflictCopies = [];
    this._versionLoaded = false;
    this._shortcutsRendered = false;

    this._cacheControls();
    this._bindEvents();
  }

  _cacheControls() {
    if (!this.backdropEl) return;
    this.themeBtns = Array.from(this.backdropEl.querySelectorAll("[data-settings-theme]"));
    this.formatBarSwitch = this.backdropEl.querySelector("#settings-switch-format-bar");
    this.wideWidthSwitch = this.backdropEl.querySelector("#settings-switch-wide-width");
    this.performanceModeSwitch = this.backdropEl.querySelector("#settings-switch-performance-mode");
    this.graphicsModeSelect = this.backdropEl.querySelector("#settings-graphics-mode");
    this.closeToTraySwitch = this.backdropEl.querySelector("#settings-switch-close-to-tray");
    this.launchAtLoginSwitch = this.backdropEl.querySelector("#settings-switch-launch-at-login");
    this.zoomLabel = this.backdropEl.querySelector("#settings-zoom-label");
    this.zoomOutBtn = this.backdropEl.querySelector("#settings-zoom-out");
    this.zoomResetBtn = this.backdropEl.querySelector("#settings-zoom-reset");
    this.zoomInBtn = this.backdropEl.querySelector("#settings-zoom-in");

    this.aiProfileSelect = this.backdropEl.querySelector("#settings-ai-profile");
    this.aiActiveSummary = this.backdropEl.querySelector("#settings-ai-summary");
    this.aiVaultToolsSwitch = this.backdropEl.querySelector("#settings-switch-vault-tools");
    this.aiWebSearchSwitch = this.backdropEl.querySelector("#settings-switch-web-search");
    this.aiManageBtn = this.backdropEl.querySelector("#settings-ai-manage-btn");

    this.historyVaultPath = this.backdropEl.querySelector("#settings-vault-path");
    this.historyEnabledSwitch = this.backdropEl.querySelector("#settings-switch-history-enabled");
    this.historyLimitSelect = this.backdropEl.querySelector("#settings-history-limit");
    this.historyLimitDescEl = this.backdropEl.querySelector("#settings-history-limit-desc");
    this.historyGitSwitch = this.backdropEl.querySelector("#settings-switch-history-git");
    this.tokenCountSwitch = this.backdropEl.querySelector("#settings-switch-token-count");
    this.codeMathToolbarSwitch = this.backdropEl.querySelector("#settings-switch-code-math-toolbar");
    this.historyWarningEl = this.backdropEl.querySelector("#settings-history-warning");
    this.historyOpenBtn = this.backdropEl.querySelector("#settings-history-open-btn");
    this.historyPurgeNoteBtn = this.backdropEl.querySelector("#settings-history-purge-note");
    this.historyPurgeVaultBtn = this.backdropEl.querySelector("#settings-history-purge-vault");
    this.conflictCopiesListEl = this.backdropEl.querySelector("#settings-conflict-copies-list");

    this.shortcutsBody = this.backdropEl.querySelector("#settings-shortcuts-body");
    this.aboutVersionEl = this.backdropEl.querySelector("#settings-about-version");
    this.autoUpdatesSwitch = this.backdropEl.querySelector("#settings-switch-auto-updates");
    this.updateStatusEl = this.backdropEl.querySelector("#settings-update-status");
    this.updateMcpNoteEl = this.backdropEl.querySelector("#settings-update-mcp-note");
    this.updateProgressEl = this.backdropEl.querySelector("#settings-update-progress");
    this.updateProgressBarEl = this.backdropEl.querySelector("#settings-update-progress-bar");
    this.updateActionsEl = this.backdropEl.querySelector("#settings-update-actions");
    this.checkUpdatesBtn = this.backdropEl.querySelector("#settings-btn-check-updates");
    if (this.updateController?.subscribe) {
      this._unsubUpdater = this.updateController.subscribe((snap) => this._renderUpdateState(snap));
    }
  }

  _renderShortcuts() {
    if (!this.shortcutsBody) return;
    this.shortcutsBody.innerHTML = SHORTCUT_SECTIONS.map(
      (sec) => `
        <div class="settings-shortcut-group">
          <div class="settings-section-label">${escapeHtml(sec.title)}</div>
          <div class="settings-shortcut-list">
            ${sec.items
              .map(
                ([label, keys]) => `
                  <div class="settings-shortcut-row">
                    <span>${escapeHtml(label)}</span>
                    <kbd>${escapeHtml(keys)}</kbd>
                  </div>`
              )
              .join("")}
          </div>
        </div>`
    ).join("");
  }

  _bindEvents() {
    if (!this.backdropEl) return;

    this.backdropEl.querySelector("#settings-modal-close")?.addEventListener("click", () => {
      this.close();
    });

    this.backdropEl.addEventListener("mousedown", (e) => {
      if (e.target === this.backdropEl) this.close();
    });

    this.backdropEl.addEventListener("keydown", (e) => {
      if (!this.isOpen() || this.modal?.isOpen?.()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close();
        return;
      }
      if (e.key === "Tab" && this.panelEl?.querySelectorAll) {
        const focusables = Array.from(
          this.panelEl.querySelectorAll(
            'button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), select:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"])'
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
    });

    this.tabEls.forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setActiveTab(btn.dataset.settingsTab || "appearance");
      });
    });

    this.themeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        this.onSelectTheme(btn.dataset.settingsTheme);
        this.syncState();
      });
    });

    this.formatBarSwitch?.addEventListener("click", () => {
      this.onToggleFormatBar();
      this.syncState();
    });
    this.wideWidthSwitch?.addEventListener("click", () => {
      this.onToggleWideWidth();
      this.syncState();
    });
    this.performanceModeSwitch?.addEventListener("click", () => {
      this.onTogglePerformanceMode();
      this.syncState();
    });
    this.graphicsModeSelect?.addEventListener("change", () => {
      const mode = this.graphicsModeSelect.value === "low_power" ? "low_power" : "auto";
      this.onSelectGraphicsMode(mode);
      this.syncState();
    });
    this.closeToTraySwitch?.addEventListener("click", () => {
      this.onToggleCloseToTray();
      this.syncState();
    });
    this.launchAtLoginSwitch?.addEventListener("click", async () => {
      await this.onToggleLaunchAtLogin();
      this.syncState();
    });
    this.autoUpdatesSwitch?.addEventListener("click", () => {
      this.onToggleAutoUpdates();
      this.syncState();
    });
    this.checkUpdatesBtn?.addEventListener("click", () => this._checkForUpdates());
    this.zoomOutBtn?.addEventListener("click", () => {
      this.onStepZoom(-10);
      this.syncState();
    });
    this.zoomResetBtn?.addEventListener("click", () => {
      this.onResetZoom();
      this.syncState();
    });
    this.zoomInBtn?.addEventListener("click", () => {
      this.onStepZoom(10);
      this.syncState();
    });

    this.aiProfileSelect?.addEventListener("change", async () => {
      const id = this.aiProfileSelect.value;
      if (id) {
        await this.onSelectAiProfile(id);
        this.syncState();
      }
    });
    this.aiVaultToolsSwitch?.addEventListener("click", () => {
      this.onToggleVaultTools();
      this.syncState();
    });
    this.aiWebSearchSwitch?.addEventListener("click", () => {
      this.onToggleWebSearch();
      this.syncState();
    });
    this.aiManageBtn?.addEventListener("click", () => {
      this.close();
      this.onOpenAiSettings();
    });

    this.historyEnabledSwitch?.addEventListener("click", async () => {
      await this._updateHistorySettings(!this._historyCfg.enabled, this._historyCfg.share_in_git);
    });
    this.historyLimitSelect?.addEventListener("change", async () => {
      await this._handleHistoryLimitChange();
    });
    this.historyGitSwitch?.addEventListener("click", async () => {
      await this._updateHistorySettings(this._historyCfg.enabled, !this._historyCfg.share_in_git);
    });
    this.tokenCountSwitch?.addEventListener("click", () => {
      this.onToggleShowTokenCount();
      this.syncState();
    });
    this.codeMathToolbarSwitch?.addEventListener("click", () => {
      this.onToggleShowCodeMathToolbar();
      this.syncState();
    });
    this.historyOpenBtn?.addEventListener("click", () => {
      this.close();
      this.onOpenHistoryModal();
    });
    this.historyPurgeNoteBtn?.addEventListener("click", () => this._purgeNoteHistory());
    this.historyPurgeVaultBtn?.addEventListener("click", () => this._purgeVaultHistory());
  }

  _setSwitch(el, on) {
    if (!el) return;
    const checked = Boolean(on);
    el.setAttribute("aria-checked", String(checked));
    const track = el.querySelector(".sw-switch");
    if (track) track.classList.toggle("is-on", checked);
  }

  isOpen() {
    return Boolean(this.backdropEl && !this.backdropEl.hidden);
  }

  setActiveTab(tabId) {
    this.activeTab = tabId || "appearance";
    this.tabEls.forEach((btn) => {
      const active = btn.dataset.settingsTab === this.activeTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    this.panelEls.forEach((panel) => {
      panel.hidden = panel.dataset.settingsPanel !== this.activeTab;
    });
    if (this.activeTab === "history") {
      this._loadHistorySettings();
    } else if (this.activeTab === "about") {
      this._loadVersion();
    }
  }

  open(tabId = null, { focusSelector = null } = {}) {
    if (!this.backdropEl) return;
    if (!this.isOpen()) {
      this._prevFocus = typeof document !== "undefined" ? document.activeElement : null;
    }
    this.backdropEl.hidden = false;
    if (!this._shortcutsRendered) {
      this._renderShortcuts();
      this._shortcutsRendered = true;
    }
    this.setActiveTab(tabId || this.activeTab);
    this.syncState();
    this._loadVersion();
    const focusTarget = focusSelector ? this.backdropEl.querySelector?.(focusSelector) : null;
    if (focusTarget && !focusTarget.disabled && !focusTarget.hidden) {
      focusTarget.scrollIntoView?.({ block: "nearest" });
      focusTarget.focus?.();
    } else {
      const activeTabBtn = this.tabEls.find((b) => b.dataset.settingsTab === this.activeTab);
      activeTabBtn?.focus?.();
    }
  }

  close() {
    if (!this.isOpen()) return;
    this.backdropEl.hidden = true;
    const prev = this._prevFocus;
    this._prevFocus = null;
    if (prev && typeof prev.focus === "function" && prev.isConnected !== false) {
      try {
        prev.focus();
      } catch {
        // Ignore focus restoration failure
      }
    }
  }

  toggle(tabId = null) {
    if (this.isOpen()) this.close();
    else this.open(tabId);
  }

  syncState() {
    if (!this.backdropEl || !this.isOpen()) return;
    const st = this.getState();
    const theme = normalizeTheme(st.theme);

    this.themeBtns.forEach((btn) => {
      const active = btn.dataset.settingsTheme === theme;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });

    this._setSwitch(this.formatBarSwitch, st.formatBarVisible);
    this._setSwitch(this.wideWidthSwitch, st.wideWidth);
    this._setSwitch(this.performanceModeSwitch, st.performanceMode);
    if (this.graphicsModeSelect) {
      this.graphicsModeSelect.value = st.graphicsMode === "low_power" ? "low_power" : "auto";
    }
    this._setSwitch(this.closeToTraySwitch, st.closeToTray !== false);
    this._setSwitch(this.launchAtLoginSwitch, Boolean(st.launchAtLogin));
    this._setSwitch(this.autoUpdatesSwitch, st.autoCheckUpdates !== false);
    if (this.zoomLabel) {
      this.zoomLabel.textContent = `${Number(st.zoomPercent) || 100}%`;
    }

    // Frobbly AI summary
    const profiles = Array.isArray(st.aiProfiles) ? st.aiProfiles : [];
    const activeProfileId = st.aiActiveProfileId || "";
    if (this.aiProfileSelect) {
      if (!profiles.length) {
        this.aiProfileSelect.innerHTML = `<option value="">No API keys saved</option>`;
        this.aiProfileSelect.disabled = true;
      } else {
        this.aiProfileSelect.disabled = false;
        this.aiProfileSelect.innerHTML = profiles
          .map((p) => {
            const label = `${p.name || p.provider} (${p.model || "default"})`;
            const sel = p.id === activeProfileId ? " selected" : "";
            return `<option value="${escapeHtml(p.id)}"${sel}>${escapeHtml(label)}</option>`;
          })
          .join("");
      }
    }
    if (this.aiActiveSummary) {
      const active = profiles.find((p) => p.id === activeProfileId) || profiles[0];
      this.aiActiveSummary.textContent = active
        ? `Using: ${active.name || active.provider} · ${active.model || "no model set"}`
        : "Frobbly needs an AI account to work. Add one to get started.";
    }
    this._setSwitch(this.aiVaultToolsSwitch, st.enableVaultTools);
    this._setSwitch(this.aiWebSearchSwitch, st.enableWebSearch);
    this._setSwitch(this.tokenCountSwitch, Boolean(st.showTokenCount));
    this._setSwitch(this.codeMathToolbarSwitch, Boolean(st.showCodeMathToolbar));

    // History folder status
    const hasVault = Boolean(st.vaultRoot);
    const hasFile = Boolean(st.currentFile);
    if (this.historyVaultPath) {
      this.historyVaultPath.textContent = hasVault
        ? st.vaultRoot
        : "Open a notes folder to turn on version history.";
    }
    if (this.historyEnabledSwitch) this.historyEnabledSwitch.disabled = !hasVault || this._historyBusy;
    if (this.historyLimitSelect) {
      this.historyLimitSelect.disabled = !hasVault || this._historyBusy;
      this.historyLimitSelect.value = limitToSelectValue(
        this._historyCfg.max_versions,
        this._historyCfg.retention_broken
      );
    }
    if (this.historyLimitDescEl) {
      this.historyLimitDescEl.textContent =
        this._historyLimitStatus || DEFAULT_HISTORY_LIMIT_DESC;
    }
    if (this.historyGitSwitch) this.historyGitSwitch.disabled = !hasVault || this._historyBusy;
    if (this.historyOpenBtn) this.historyOpenBtn.disabled = !hasVault;
    const showDeleteBtns = hasVault && Boolean(this._historyCfg.enabled);
    if (this.historyPurgeNoteBtn) {
      this.historyPurgeNoteBtn.hidden = !showDeleteBtns || !hasFile;
      this.historyPurgeNoteBtn.disabled = !hasVault || !hasFile;
    }
    if (this.historyPurgeVaultBtn) {
      this.historyPurgeVaultBtn.hidden = !showDeleteBtns;
      this.historyPurgeVaultBtn.disabled = !hasVault;
    }
    this._setSwitch(this.historyEnabledSwitch, this._historyCfg.enabled);
    this._setSwitch(this.historyGitSwitch, this._historyCfg.share_in_git);
  }

  _applyHistoryCfg(cfg) {
    this._historyCfg = {
      enabled: Boolean(cfg?.enabled),
      share_in_git: Boolean(cfg?.share_in_git),
      max_versions: cfg?.max_versions == null ? null : Number(cfg.max_versions),
      retention_broken: Boolean(cfg?.retention_broken),
      history_bytes: Number(cfg?.history_bytes) || 0,
      warning: cfg?.warning || null,
    };
    if (this.historyWarningEl) {
      if (this._historyCfg.warning) {
        this.historyWarningEl.textContent = this._historyCfg.warning;
        this.historyWarningEl.hidden = false;
      } else {
        this.historyWarningEl.hidden = true;
      }
    }
    this.syncState();
  }

  _formatConflictCopyTime(savedAtMs) {
    const ms = Number(savedAtMs);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    try {
      const d = new Date(ms);
      return d.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      return "";
    }
  }

  _renderConflictCopies(hasVault) {
    const listEl = this.conflictCopiesListEl;
    if (!listEl) return;
    if (!hasVault) {
      listEl.innerHTML =
        '<div class="settings-conflict-copies-empty">Open a notes folder to see copies from conflicts.</div>';
      return;
    }
    const items = Array.isArray(this._conflictCopies) ? this._conflictCopies : [];
    if (!items.length) {
      listEl.innerHTML =
        '<div class="settings-conflict-copies-empty">No copies from conflicts for this folder.</div>';
      return;
    }
    listEl.innerHTML = items
      .map((entry) => {
        const name = String(entry.rel_path || entry.file_name || "Recovered Note.md");
        const timeText = this._formatConflictCopyTime(entry.saved_at_ms);
        const fileName = String(entry.file_name || "");
        return `<div class="settings-conflict-copy-row">
          <div class="settings-conflict-copy-meta">
            <span class="settings-conflict-copy-name">${escapeHtml(name)}</span>
            <span class="settings-conflict-copy-time">${escapeHtml(timeText)}</span>
          </div>
          <button type="button" class="secondary-btn settings-conflict-recover-btn" data-file-name="${escapeHtml(fileName)}">Recover as New Note</button>
        </div>`;
      })
      .join("");
    listEl.querySelectorAll?.(".settings-conflict-recover-btn")?.forEach?.((btn) => {
      btn.addEventListener("click", async () => {
        const fileName = btn.dataset?.fileName || "";
        if (!fileName) return;
        btn.disabled = true;
        try {
          const res = await this.onRecoverConflictCopy(fileName);
          if (res?.rel_path) {
            this.close();
          }
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  async _loadConflictCopies() {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke) {
      this._conflictCopies = [];
      this._renderConflictCopies(false);
      return;
    }
    try {
      const list = await this.invoke("list_recovery_snapshots", {
        vaultRoot: st.vaultRoot,
      });
      this._conflictCopies = Array.isArray(list) ? list : [];
    } catch {
      this._conflictCopies = [];
    }
    this._renderConflictCopies(true);
  }

  async _loadHistorySettings() {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke) {
      this._historyCfg = {
        enabled: false,
        share_in_git: false,
        max_versions: 10,
        retention_broken: false,
        history_bytes: 0,
        warning: null,
      };
      if (this.historyWarningEl) this.historyWarningEl.hidden = true;
      this._conflictCopies = [];
      this._renderConflictCopies(false);
      this.syncState();
      return;
    }
    this._loadConflictCopies();
    try {
      const cfg = await this.invoke("history_get_settings");
      this._applyHistoryCfg(cfg);
    } catch (err) {
      if (this.historyWarningEl) {
        this.historyWarningEl.textContent = `Could not load history settings: ${err}`;
        this.historyWarningEl.hidden = false;
      }
    }
  }

  async _updateHistorySettings(enabled, shareInGit) {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke || this._historyBusy) return;
    const prevEnabled = Boolean(this._historyCfg.enabled);
    const prevShareInGit = Boolean(this._historyCfg.share_in_git);
    try {
      const cfg = await this.invoke("history_update_settings", {
        enabled: Boolean(enabled),
        shareInGit: Boolean(shareInGit),
        expectedVaultRoot: st.vaultRoot,
      });
      this._applyHistoryCfg(cfg);
      this.onHistorySettingsChanged(this._historyCfg);
      if (this._historyCfg.enabled !== prevEnabled) {
        this.showToast(
          this._historyCfg.enabled ? "Version history is on" : "Version history is off"
        );
      } else if (this._historyCfg.share_in_git !== prevShareInGit) {
        this.showToast(
          this._historyCfg.share_in_git
            ? "History will be shared in Git"
            : "History will not be shared in Git"
        );
      }
    } catch (err) {
      this.showToast(`Failed to update history settings: ${err}`, true);
    }
  }

  _setHistoryLimitStatus(text) {
    this._historyLimitStatus = text || null;
    if (this.historyLimitDescEl) {
      this.historyLimitDescEl.textContent =
        this._historyLimitStatus || DEFAULT_HISTORY_LIMIT_DESC;
    }
  }

  async _handleHistoryLimitChange() {
    const st = this.getState();
    const select = this.historyLimitSelect;
    if (!st.vaultRoot || !this.invoke || !select || this._historyBusy) {
      this.syncState();
      return;
    }
    const prevValue = limitToSelectValue(
      this._historyCfg.max_versions,
      this._historyCfg.retention_broken
    );
    const rawVal = select.value;
    const nextMax = rawVal === "unlimited" ? null : Number(rawVal);
    if (!this._historyCfg.retention_broken && nextMax === this._historyCfg.max_versions) {
      return;
    }

    const revertSelect = () => {
      select.value = prevValue;
    };

    this._historyBusy = true;
    this._setHistoryLimitStatus(CHECKING_HISTORY_LIMIT_DESC);
    this.syncState();
    try {
      const preview = await this.invoke("history_preview_retention_limit", {
        maxVersions: nextMax,
        expectedVaultRoot: st.vaultRoot,
      });
      this._setHistoryLimitStatus(null);
      const bytesNow = Number(preview?.history_bytes ?? this._historyCfg.history_bytes) || 0;
      const toDelete = Number(preview?.versions_to_delete) || 0;

      if (nextMax === null) {
        const choice = await this.modal?.confirm?.({
          title: "Keep every version?",
          description: `Your notes folder will keep getting heavier, and saving may get slower over time. We suggest keeping a limit, such as 50 versions for each note. This folder's history uses ${formatHistorySpace(bytesNow)} now.`,
          confirmLabel: "Use a limit",
          altLabel: "Keep every version",
          hideCancel: true,
          danger: false,
        });
        if (choice !== "alt") {
          revertSelect();
          return;
        }
      } else if (toDelete > 0) {
        const noun = toDelete === 1 ? "older version" : "older versions";
        const ok = await this.modal?.confirm?.({
          title: `Keep only ${nextMax} versions?`,
          description: `${toDelete} ${noun} in this folder will be deleted. You cannot undo this.`,
          confirmLabel: `Keep ${nextMax} versions`,
          cancelLabel: "Cancel",
          danger: true,
          focusCancel: true,
        });
        if (!ok) {
          revertSelect();
          return;
        }
      }

      this._setHistoryLimitStatus(CHANGING_HISTORY_LIMIT_DESC);
      const res = await this.invoke("history_set_retention_limit", {
        maxVersions: nextMax,
        expectedVaultRoot: st.vaultRoot,
      });
      this._setHistoryLimitStatus(null);
      this._applyHistoryCfg(res?.config || { ...this._historyCfg, max_versions: nextMax, retention_broken: false });
      this.onHistorySettingsChanged(this._historyCfg);
      if (nextMax === null) {
        this.showToast("Keeping every version for this folder");
      } else if (Number(res?.deleted_versions) > 0) {
        const delCount = Number(res.deleted_versions);
        this.showToast(
          `Kept ${nextMax} versions per note (deleted ${delCount} older ${delCount === 1 ? "version" : "versions"})`
        );
      } else {
        this.showToast(`Keeping up to ${nextMax} versions per note`);
      }
    } catch (err) {
      revertSelect();
      this.showToast(`Could not update history limit: ${err}`, true);
    } finally {
      this._historyBusy = false;
      this._setHistoryLimitStatus(null);
      this.syncState();
    }
  }

  async _purgeNoteHistory() {
    const st = this.getState();
    if (!st.vaultRoot || !st.currentFile || !this.invoke) return;
    const ok = await this.modal?.confirm?.({
      title: "Delete old versions of this note?",
      description: `Permanently delete saved older versions for "${st.currentFile}"? This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await this.invoke("history_purge_note", {
        noteIdOrRel: st.currentFile,
        expectedVaultRoot: st.vaultRoot,
      });
      if (res?.warning) {
        this.showToast(`Some old versions could not be deleted: ${res.warning}`, true);
      } else if (Number(res?.removed_packs || 0) === 0) {
        this.showToast("This note has no older versions");
      } else {
        this.showToast(`Deleted old versions of this note (${formatPurgeBytes(res.removed_bytes)})`);
      }
      await this._loadHistorySettings();
    } catch (err) {
      this.showToast(`Could not delete old versions: ${err}`, true);
    }
  }

  async _purgeVaultHistory() {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke) return;
    const ok = await this.modal?.confirm?.({
      title: "Delete all old versions?",
      description:
        "Permanently delete all saved older versions for this notes folder? This cannot be undone.",
      confirmLabel: "Delete all",
      danger: true,
    });
    if (!ok) return;
    try {
      const res = await this.invoke("history_purge_vault", {
        expectedVaultRoot: st.vaultRoot,
      });
      if (res?.warning) {
        this.showToast(`Some old versions could not be deleted: ${res.warning}`, true);
      } else {
        this.showToast(`Deleted all old versions (${formatPurgeBytes(res?.removed_bytes || 0)})`);
      }
      await this._loadHistorySettings();
    } catch (err) {
      this.showToast(`Could not delete old versions: ${err}`, true);
    }
  }

  async _loadVersion() {
    if (this._versionLoaded || !this.aboutVersionEl) return;
    this._versionLoaded = true;
    try {
      const getVer = window.__TAURI__?.app?.getVersion;
      const version = typeof getVer === "function" ? await getVer() : FALLBACK_VERSION;
      if (version) {
        this.aboutVersionEl.textContent = `v${String(version).replace(/^v/i, "")}`;
      }
    } catch {
      this.aboutVersionEl.textContent = `v${FALLBACK_VERSION}`;
    }
  }

  _renderUpdateState(snap) {
    if (!snap) return;
    if (this.updateStatusEl && snap.statusText) {
      this.updateStatusEl.textContent = snap.statusText;
    }
    if (this.checkUpdatesBtn) {
      this.checkUpdatesBtn.disabled = snap.phase === "checking" || snap.phase === "downloading";
    }
    if (this.updateMcpNoteEl) {
      const showMcp =
        snap.phase === "available" && Boolean(snap.isInstalled) && Boolean(snap.hasActiveMcp);
      this.updateMcpNoteEl.hidden = !showMcp;
    }
    if (this.updateProgressEl) {
      const showProg = snap.phase === "downloading";
      this.updateProgressEl.hidden = !showProg;
      if (showProg && this.updateProgressBarEl) {
        const pct = Number.isFinite(snap.progressPercent) ? snap.progressPercent : 0;
        this.updateProgressBarEl.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      }
    }
    if (this.updateActionsEl) {
      const buttons = [];
      if (snap.phase === "available") {
        if (snap.isInstalled) {
          buttons.push({ label: "Update and restart", cls: "primary-btn", act: "install" });
          buttons.push({ label: "What's new", cls: "secondary-btn", act: "whats-new" });
        } else {
          buttons.push({ label: "Open download page", cls: "secondary-btn", act: "download-page" });
        }
      } else if (snap.phase === "failed" || snap.phase === "blocked") {
        if (snap.isInstalled) {
          const retryAct = snap.failedAction === "check" ? "check" : "install";
          buttons.push({ label: "Try again", cls: "secondary-btn", act: retryAct });
        }
        buttons.push({ label: "Open download page", cls: "secondary-btn", act: "download-page" });
      }
      if (!buttons.length) {
        this.updateActionsEl.innerHTML = "";
        this.updateActionsEl.hidden = true;
      } else {
        this.updateActionsEl.hidden = false;
        this.updateActionsEl.innerHTML = buttons
          .map(
            (b) =>
              `<button type="button" class="${b.cls}" data-update-act="${b.act}">${escapeHtml(b.label)}</button>`
          )
          .join("");
        this.updateActionsEl.querySelectorAll?.("[data-update-act]")?.forEach?.((btn) => {
          btn.addEventListener("click", () => {
            const act = btn.dataset?.updateAct;
            if (act === "check") this.updateController?.checkForUpdates?.({ manual: true });
            else if (act === "install") this.updateController?.startInstallFlow?.();
            else if (act === "whats-new") this.updateController?.openWhatsNew?.();
            else if (act === "download-page") this.updateController?.openDownloadPage?.();
          });
        });
      }
    }
  }

  async _checkForUpdates() {
    if (this.updateController?.checkForUpdates) {
      await this.updateController.checkForUpdates({ manual: true });
      return;
    }
    if (!this.invoke || !this.checkUpdatesBtn) return;
    this.checkUpdatesBtn.disabled = true;
    if (this.updateStatusEl) {
      this.updateStatusEl.textContent = "Checking for updates...";
    }
    try {
      const res = await this.invoke("check_for_updates");
      const curVer = res?.current_version || FALLBACK_VERSION;
      if (res?.update_available) {
        const installed = Boolean(res?.is_installed);
        if (this.updateStatusEl) {
          this.updateStatusEl.textContent = installed
            ? `Version ${res.latest_version} is ready to install.`
            : `Version ${res.latest_version} is available.`;
        }
        const url = res.download_url || res.release_url;
        if (!installed && url) {
          await this.invoke("open_external_url", { url });
        }
      } else if (this.updateStatusEl) {
        this.updateStatusEl.textContent = `You have the newest version (${curVer}).`;
      }
    } catch {
      if (this.updateStatusEl) {
        this.updateStatusEl.textContent = "Could not check for updates. Try again later.";
      }
    } finally {
      this.checkUpdatesBtn.disabled = false;
    }
  }
}
