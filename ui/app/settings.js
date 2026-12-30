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

const FALLBACK_VERSION = "1.7.0";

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
    this.showToast = showToast || (() => {});

    this.activeTab = "appearance";
    this._prevFocus = null;
    this._historyCfg = { enabled: false, share_in_git: false, warning: null };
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
    this.historyGitSwitch = this.backdropEl.querySelector("#settings-switch-history-git");
    this.tokenCountSwitch = this.backdropEl.querySelector("#settings-switch-token-count");
    this.codeMathToolbarSwitch = this.backdropEl.querySelector("#settings-switch-code-math-toolbar");
    this.historyWarningEl = this.backdropEl.querySelector("#settings-history-warning");
    this.historyOpenBtn = this.backdropEl.querySelector("#settings-history-open-btn");
    this.historyPurgeNoteBtn = this.backdropEl.querySelector("#settings-history-purge-note");
    this.historyPurgeVaultBtn = this.backdropEl.querySelector("#settings-history-purge-vault");

    this.shortcutsBody = this.backdropEl.querySelector("#settings-shortcuts-body");
    this.aboutVersionEl = this.backdropEl.querySelector("#settings-about-version");
    this.updateStatusEl = this.backdropEl.querySelector("#settings-update-status");
    this.checkUpdatesBtn = this.backdropEl.querySelector("#settings-btn-check-updates");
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

  open(tabId = null) {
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
    const activeTabBtn = this.tabEls.find((b) => b.dataset.settingsTab === this.activeTab);
    activeTabBtn?.focus?.();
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
    if (this.historyEnabledSwitch) this.historyEnabledSwitch.disabled = !hasVault;
    if (this.historyGitSwitch) this.historyGitSwitch.disabled = !hasVault;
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

  async _loadHistorySettings() {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke) {
      this._historyCfg = { enabled: false, share_in_git: false, warning: null };
      if (this.historyWarningEl) this.historyWarningEl.hidden = true;
      this.syncState();
      return;
    }
    try {
      const cfg = await this.invoke("history_get_settings");
      this._historyCfg = {
        enabled: Boolean(cfg?.enabled),
        share_in_git: Boolean(cfg?.share_in_git),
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
    } catch (err) {
      if (this.historyWarningEl) {
        this.historyWarningEl.textContent = `Could not load history settings: ${err}`;
        this.historyWarningEl.hidden = false;
      }
    }
  }

  async _updateHistorySettings(enabled, shareInGit) {
    const st = this.getState();
    if (!st.vaultRoot || !this.invoke) return;
    try {
      const cfg = await this.invoke("history_update_settings", {
        enabled: Boolean(enabled),
        shareInGit: Boolean(shareInGit),
        expectedVaultRoot: st.vaultRoot,
      });
      this._historyCfg = {
        enabled: Boolean(cfg?.enabled),
        share_in_git: Boolean(cfg?.share_in_git),
        warning: cfg?.warning || null,
      };
      this.syncState();
      this.onHistorySettingsChanged(this._historyCfg);
      this.showToast(
        this._historyCfg.enabled
          ? "Local version history enabled"
          : "Local version history paused"
      );
    } catch (err) {
      this.showToast(`Failed to update history settings: ${err}`, true);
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
      await this.invoke("history_purge_note", {
        relPath: st.currentFile,
        expectedVaultRoot: st.vaultRoot,
      });
      this.showToast(`Deleted old versions for ${st.currentFile}`);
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
      await this.invoke("history_purge_vault", {
        expectedVaultRoot: st.vaultRoot,
      });
      this.showToast("Deleted all old versions");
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

  async _checkForUpdates() {
    if (!this.invoke || !this.checkUpdatesBtn) return;
    this.checkUpdatesBtn.disabled = true;
    if (this.updateStatusEl) {
      this.updateStatusEl.textContent = "Checking GitHub Releases...";
    }
    try {
      const res = await this.invoke("check_for_updates");
      if (res?.update_available) {
        if (this.updateStatusEl) {
          this.updateStatusEl.textContent = `Update available: v${res.latest_version} (current v${res.current_version}). Opening the release page...`;
        }
        if (res.release_url) {
          await this.invoke("open_external_url", { url: res.release_url });
        }
      } else if (this.updateStatusEl) {
        this.updateStatusEl.textContent = `You are up to date (v${res?.current_version || FALLBACK_VERSION}).`;
      }
    } catch (err) {
      if (this.updateStatusEl) {
        this.updateStatusEl.textContent = `Update check failed: ${err}`;
      }
    } finally {
      this.checkUpdatesBtn.disabled = false;
    }
  }
}
