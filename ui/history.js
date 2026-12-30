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

import {
  formatHistoryExactTime,
  formatHistoryGroup,
  formatRelativeTime,
} from "./app/relative-time.js";
import { collapseUnchangedContext, computeLineDiff } from "./diff.js";
import { escapeHtml } from "./inline.js";

const TRIGGER_LABELS = {
  auto_save: "Auto-save",
  manual_save: "Manual save",
  pre_ai_edit: "Pre-AI edit",
  mcp_write: "MCP write",
  wikilink_rewrite: "Wikilink update",
  pre_restore: "Pre-restore",
  external_reload: "Before reload",
  pre_delete: "Before delete",
};

function formatTrigger(trigger) {
  return TRIGGER_LABELS[trigger] || String(trigger || "Saved");
}

function formatTimestamp(ms) {
  return formatHistoryExactTime(ms);
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

const INTRO_DISMISSED_KEY = "sw_history_intro_dismissed_v1";

function isIntroDismissed() {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(INTRO_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function setIntroDismissed() {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(INTRO_DISMISSED_KEY, "1");
    }
  } catch {
    // Ignore storage failures
  }
}

const OVERSIZED_HISTORY_MSG =
  "This note is too big for version history, so older versions won't be saved.";

function formatHistoryWarning(raw, { isHistorySkip = false } = {}) {
  const s = String(raw || "");
  if (/per-note history byte cap|too big for version history/i.test(s)) {
    return OVERSIZED_HISTORY_MSG;
  }
  return isHistorySkip && s ? `version history skipped (${s})` : s;
}

function combineOutcomeWarnings(outcome) {
  const parts = [];
  if (outcome?.sidecar_error) parts.push(`block anchor sync failed (${outcome.sidecar_error})`);
  if (outcome?.publish_warning) parts.push(outcome.publish_warning);
  if (outcome?.history_warning) {
    parts.push(formatHistoryWarning(outcome.history_warning, { isHistorySkip: true }));
  }
  return parts.join("; ");
}

/**
 * Local Version History modal supporting note revision timelines, diff vs current,
 * byte-for-byte restore, deleted/ambiguous note recovery, Git opt-in, and explicit purge.
 */
export class HistoryModal {
  constructor(
    {
      backdropEl,
      subtitleEl,
      closeBtn,
      tabNoteBtn,
      tabDeletedBtn,
      settingsToggleBtn,
      settingsPanelEl,
      enabledToggleEl,
      shareGitToggleEl,
      purgeNoteBtn,
      purgeVaultBtn,
      introBannerEl = null,
      introEnableBtn = null,
      introDismissBtn = null,
      warningBannerEl,
      warningTextEl = null,
      warningRefreshBtn = null,
      listEl,
      previewMetaEl,
      viewPreviewBtn,
      viewDiffBtn,
      copyBtn,
      restoreBtn,
      bodyEl,
    },
    {
      invoke,
      modal,
      getState,
      getCurrentMarkdown,
      flushSave,
      hasConflict,
      isDirty = null,
      isReadMode = null,
      onReadOnlyBlocked = null,
      showToast,
      onRestored,
    }
  ) {
    this.backdropEl = backdropEl;
    this.panelEl = backdropEl?.querySelector?.(".modal-panel") || null;
    this.subtitleEl = subtitleEl;
    this.tabNoteBtn = tabNoteBtn;
    this.tabDeletedBtn = tabDeletedBtn;
    this.settingsToggleBtn = settingsToggleBtn;
    this.settingsPanelEl = settingsPanelEl;
    this.enabledToggleEl = enabledToggleEl;
    this.shareGitToggleEl = shareGitToggleEl;
    this.purgeNoteBtn = purgeNoteBtn;
    this.purgeVaultBtn = purgeVaultBtn;
    this.introBannerEl = introBannerEl || backdropEl?.querySelector?.("#history-intro-banner") || null;
    this.introEnableBtn =
      introEnableBtn || backdropEl?.querySelector?.("#history-intro-enable") || null;
    this.introDismissBtn =
      introDismissBtn || backdropEl?.querySelector?.("#history-intro-dismiss") || null;
    this.warningBannerEl = warningBannerEl;
    this.warningTextEl =
      warningTextEl || warningBannerEl?.querySelector?.("#history-warning-text") || null;
    this.warningRefreshBtn =
      warningRefreshBtn || warningBannerEl?.querySelector?.("#history-warning-refresh") || null;
    this.listEl = listEl;
    this.previewMetaEl = previewMetaEl;
    this.viewPreviewBtn = viewPreviewBtn;
    this.viewDiffBtn = viewDiffBtn;
    this.copyBtn = copyBtn;
    this.restoreBtn = restoreBtn;
    this.bodyEl = bodyEl;

    this.invoke = invoke;
    this.modal = modal;
    this.getState = getState;
    this.getCurrentMarkdown = getCurrentMarkdown;
    this.flushSave = flushSave;
    this.hasConflict = hasConflict;
    this.isDirty = isDirty;
    this.isReadMode = isReadMode;
    this.onReadOnlyBlocked = onReadOnlyBlocked;
    this.showToast = showToast;
    this.onRestored = onRestored;

    this.activeTab = "note";
    this.viewMode = "diff";
    this.settingsOpen = false;
    this.noteData = null;
    this.deletedItems = [];
    this.trashedItems = [];
    this.selectedTrashedItem = null;
    this.selectedTrashedPreview = null;
    this.selectedDeletedNote = null;
    this.selectedDeletedVersions = [];
    this.selectedVersion = null;
    this.selectedVersionNoteId = null;
    this.loadedContent = null;
    this.currentCompareMd = "";
    this.config = { enabled: false, share_in_git: false, warning: null };

    this.modalSessionId = 0;
    this.listReqGen = 0;
    this.previewReqGen = 0;
    this.busyAction = false;
    this.previewStale = false;
    this.previewBinding = null;
    this.sessionVaultRoot = null;
    this._prevFocus = null;

    closeBtn?.addEventListener("click", () => this.close());
    this.backdropEl?.addEventListener("mousedown", (e) => {
      if (e.target === this.backdropEl) this.close();
    });

    this.backdropEl?.addEventListener("keydown", (e) => {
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
    });

    this.tabNoteBtn?.addEventListener("click", () => {
      if (this.busyAction) return;
      this.activeTab = "note";
      this.selectedVersion = null;
      this.selectedVersionNoteId = null;
      this.loadedContent = null;
      this.previewReqGen += 1;
      this.previewBinding = null;
      this.previewStale = false;
      this.syncTabs();
      this.loadNoteHistory();
    });

    this.tabDeletedBtn?.addEventListener("click", () => {
      if (this.busyAction) return;
      this.activeTab = "deleted";
      this.selectedTrashedItem = null;
      this.selectedTrashedPreview = null;
      this.selectedDeletedNote = null;
      this.selectedDeletedVersions = [];
      this.selectedVersion = null;
      this.selectedVersionNoteId = null;
      this.loadedContent = null;
      this.previewReqGen += 1;
      this.previewBinding = null;
      this.previewStale = false;
      this.syncTabs();
      this.loadDeletedHistory();
    });

    this.settingsToggleBtn?.addEventListener("click", () => {
      this.settingsOpen = !this.settingsOpen;
      if (this.settingsPanelEl) {
        this.settingsPanelEl.hidden = !this.settingsOpen;
      }
      this.settingsToggleBtn.classList.toggle("active", this.settingsOpen);
    });

    this.introEnableBtn?.addEventListener("click", async () => {
      if (this.enabledToggleEl) {
        this.enabledToggleEl.checked = true;
      }
      await this.handleSettingsChange({ enabled: true, shareInGit: Boolean(this.config.share_in_git) });
    });

    this.introDismissBtn?.addEventListener("click", () => {
      setIntroDismissed();
      this.syncIntroBanner();
    });

    this.warningRefreshBtn?.addEventListener("click", () => {
      if (this.busyAction) return;
      if (this.activeTab === "note") {
        this.loadNoteHistory();
      } else {
        this.loadDeletedHistory();
      }
    });

    this.enabledToggleEl?.addEventListener("change", () => this.handleSettingsChange());
    this.shareGitToggleEl?.addEventListener("change", () => this.handleSettingsChange());
    this.purgeNoteBtn?.addEventListener("click", () => this.handlePurgeNote());
    this.purgeVaultBtn?.addEventListener("click", () => this.handlePurgeVault());

    this.viewPreviewBtn?.addEventListener("click", () => {
      this.viewMode = "preview";
      this.renderPreviewPane();
    });
    this.viewDiffBtn?.addEventListener("click", () => {
      this.viewMode = "diff";
      this.renderPreviewPane();
    });
    this.copyBtn?.addEventListener("click", () => this.handleCopy());
    this.restoreBtn?.addEventListener("click", () => this.handleRestore());
  }

  isOpen() {
    return Boolean(this.backdropEl && !this.backdropEl.hidden);
  }

  close() {
    if (!this.backdropEl) return;
    this.modalSessionId += 1;
    this.listReqGen += 1;
    this.previewReqGen += 1;
    this.busyAction = false;
    this.previewStale = false;
    this.previewBinding = null;
    this.sessionVaultRoot = null;
    this.backdropEl.hidden = true;
    this.loadedContent = null;
    this.selectedVersion = null;
    this.selectedVersionNoteId = null;
    if (this.listEl) this.listEl.innerHTML = "";
    if (this.bodyEl) this.bodyEl.innerHTML = "";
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

  invalidatePreview(reason = "Note changed outside history preview. Refresh before restoring.") {
    if (!this.isOpen()) return;
    this.previewStale = true;
    if (this.activeTab === "note") {
      this.setWarning(reason, { showRefresh: true });
      this.renderPreviewPane();
    }
  }

  syncTabs() {
    this.tabNoteBtn?.classList.toggle("active", this.activeTab === "note");
    this.tabDeletedBtn?.classList.toggle("active", this.activeTab === "deleted");
    if (this.viewDiffBtn) {
      this.viewDiffBtn.hidden = this.activeTab !== "note";
    }
    if (this.activeTab !== "note" && this.viewMode === "diff") {
      this.viewMode = "preview";
    }
  }

  syncIntroBanner() {
    if (!this.introBannerEl) return;
    const show =
      this.isOpen() &&
      !this.config.enabled &&
      !this.config.warning &&
      !isIntroDismissed();
    this.introBannerEl.hidden = !show;
  }

  setWarning(msg, { showRefresh = false } = {}) {
    if (!this.warningBannerEl) return;
    const displayMsg = msg ? formatHistoryWarning(msg) : "";
    if (displayMsg) {
      if (this.warningTextEl) {
        this.warningTextEl.textContent = displayMsg;
      } else {
        this.warningBannerEl.textContent = displayMsg;
      }
      if (this.warningRefreshBtn) {
        this.warningRefreshBtn.hidden = !showRefresh;
      }
      this.warningBannerEl.hidden = false;
    } else {
      if (this.warningTextEl) {
        this.warningTextEl.textContent = "";
      } else {
        this.warningBannerEl.textContent = "";
      }
      if (this.warningRefreshBtn) {
        this.warningRefreshBtn.hidden = true;
      }
      this.warningBannerEl.hidden = true;
    }
  }

  syncSettingsUi() {
    if (this.enabledToggleEl) {
      this.enabledToggleEl.checked = Boolean(this.config.enabled);
      this.enabledToggleEl.disabled = this.busyAction;
    }
    if (this.shareGitToggleEl) {
      this.shareGitToggleEl.checked = Boolean(this.config.share_in_git);
      this.shareGitToggleEl.disabled = this.busyAction;
    }
    const st = this.getState();
    const canPurgeNote =
      !this.busyAction &&
      ((this.activeTab === "note" && Boolean(st.currentFile) && Boolean(this.noteData?.note_id)) ||
        (this.activeTab === "deleted" && Boolean(this.selectedDeletedNote)));
    if (this.purgeNoteBtn) {
      this.purgeNoteBtn.disabled = !canPurgeNote;
    }
    if (this.purgeVaultBtn) {
      this.purgeVaultBtn.disabled = this.busyAction || !st.vault;
    }
    this.syncIntroBanner();
  }

  async open() {
    const st = this.getState();
    if (!st.vault) {
      this.showToast("Open a folder first", false);
      return;
    }
    if (this.hasConflict?.()) {
      this.showToast("Resolve the disk conflict before opening version history", true);
      return;
    }

    const vaultBeforeFlush = st.vault.root_path || null;
    if (st.currentFile) {
      const saved = await this.flushSave();
      const postSt = this.getState();
      if (!saved || (postSt.vault?.root_path || null) !== vaultBeforeFlush) {
        return;
      }
      if (this.hasConflict?.() || this.isDirty?.()) {
        this.showToast(
          this.hasConflict?.()
            ? "Resolve the disk conflict before opening version history"
            : "Save pending edits before opening version history",
          true
        );
        return;
      }
    }

    const curSt = this.getState();
    if (!curSt.vault) return;

    this.modalSessionId += 1;
    const sessionId = this.modalSessionId;
    this.listReqGen += 1;
    this.previewReqGen += 1;
    this.busyAction = false;
    this.previewStale = false;
    this.previewBinding = null;
    this.sessionVaultRoot = curSt.vault.root_path || null;
    this._prevFocus =
      typeof document !== "undefined" ? document.activeElement : null;

    this.settingsOpen = false;
    if (this.settingsPanelEl) this.settingsPanelEl.hidden = true;
    this.settingsToggleBtn?.classList.remove("active");

    this.activeTab = curSt.currentFile ? "note" : "deleted";
    this.viewMode = curSt.currentFile ? "diff" : "preview";
    this.selectedTrashedItem = null;
    this.selectedTrashedPreview = null;
    this.selectedDeletedNote = null;
    this.selectedDeletedVersions = [];
    this.selectedVersion = null;
    this.selectedVersionNoteId = null;
    this.loadedContent = null;
    this.noteData = null;
    this.syncTabs();

    try {
      const cfg = await this.invoke("history_get_settings");
      if (sessionId !== this.modalSessionId) return;
      this.config = {
        enabled: Boolean(cfg?.enabled),
        share_in_git: Boolean(cfg?.share_in_git),
        warning: cfg?.warning || null,
      };
    } catch (err) {
      if (sessionId !== this.modalSessionId) return;
      this.config = {
        enabled: false,
        share_in_git: false,
        warning: `Failed to read history settings: ${err}`,
      };
    }

    this.backdropEl.hidden = false;
    this.syncSettingsUi();
    this.panelEl?.querySelector?.("#history-modal-close")?.focus?.();

    if (this.activeTab === "note") {
      await this.loadNoteHistory();
    } else {
      await this.loadDeletedHistory();
    }
  }

  async loadNoteHistory() {
    const sessionId = this.modalSessionId;
    const listGen = ++this.listReqGen;
    const previewGen = ++this.previewReqGen;
    const st = this.getState();
    const vaultRoot = st.vault?.root_path || null;
    const relPath = st.currentFile;
    this.previewBinding = null;
    this.previewStale = false;
    this.selectedVersion = null;
    this.selectedVersionNoteId = null;
    this.loadedContent = null;
    this.renderPreviewPane();

    if (!relPath) {
      this.subtitleEl.textContent = "No active note";
      this.noteData = null;
      this.setWarning(this.config.warning || null);
      this.renderListEmpty("Open a note or switch to Deleted Notes to browse older versions.");
      this.renderPreviewPane();
      this.syncSettingsUi();
      return;
    }

    this.subtitleEl.textContent = relPath;
    this.renderListEmpty("Loading versions...");

    try {
      const [disk, data] = await Promise.all([
        this.invoke("check_note_on_disk", { relPath }),
        this.invoke("history_list_note_versions", { relPath }),
      ]);
      const latestSt = this.getState();
      if (
        !this.isOpen() ||
        sessionId !== this.modalSessionId ||
        listGen !== this.listReqGen ||
        this.activeTab !== "note" ||
        (latestSt.vault?.root_path || null) !== vaultRoot ||
        latestSt.currentFile !== relPath
      ) {
        return;
      }

      this.noteData = data;
      this.config = {
        enabled: Boolean(data.enabled),
        share_in_git: Boolean(data.share_in_git),
        warning: data.warning || this.config.warning || null,
      };

      if (!disk?.exists) {
        this.currentCompareMd = "";
        this.previewBinding = null;
        this.previewStale = true;
        this.setWarning("This note was deleted or moved on disk. Switch to Deleted Notes to recover it.");
      } else {
        this.currentCompareMd = disk.raw_md ?? "";
        this.previewBinding = {
          vaultRoot,
          relPath,
          noteId: data.note_id || null,
          diskHash: disk.disk_hash || "",
          diskMd: disk.raw_md ?? "",
        };
        if (this.hasConflict?.() || this.isDirty?.()) {
          this.previewStale = true;
          this.setWarning("Unsaved edits or disk conflict detected; resolve before restoring.", {
            showRefresh: true,
          });
        } else {
          this.previewStale = false;
          this.setWarning(data.warning || null);
        }
      }

      this.syncSettingsUi();
      this.renderNoteVersionList();
      if (data.versions?.length && previewGen === this.previewReqGen) {
        await this.selectVersion(data.note_id, data.versions[0]);
      } else {
        this.selectedVersion = null;
        this.selectedVersionNoteId = null;
        this.loadedContent = null;
        this.renderPreviewPane();
      }
    } catch (err) {
      if (sessionId !== this.modalSessionId || listGen !== this.listReqGen) return;
      this.setWarning(`Failed to load note history: ${err}`, { showRefresh: true });
      this.renderListEmpty("History unavailable");
      this.renderPreviewPane();
    }
  }

  async loadDeletedHistory() {
    const sessionId = this.modalSessionId;
    const listGen = ++this.listReqGen;
    this.previewReqGen += 1;
    const st = this.getState();
    const vaultRoot = st.vault?.root_path || null;
    this.previewBinding = null;
    this.previewStale = false;
    this.selectedTrashedItem = null;
    this.selectedTrashedPreview = null;
    this.selectedDeletedNote = null;
    this.selectedDeletedVersions = [];
    this.selectedVersion = null;
    this.selectedVersionNoteId = null;
    this.loadedContent = null;
    this.subtitleEl.textContent = st.vault?.root_name || "Deleted Notes";
    this.setWarning(this.config.warning || null);
    this.renderPreviewPane();
    this.renderListEmpty("Loading deleted notes...");
    try {
      const [trashRes, historyRes] = await Promise.allSettled([
        this.invoke("list_trashed_entries"),
        this.invoke("history_list_deleted_notes"),
      ]);
      const latestSt = this.getState();
      if (
        !this.isOpen() ||
        sessionId !== this.modalSessionId ||
        listGen !== this.listReqGen ||
        this.activeTab !== "deleted" ||
        (latestSt.vault?.root_path || null) !== vaultRoot
      ) {
        return;
      }
      this.trashedItems =
        trashRes.status === "fulfilled" && Array.isArray(trashRes.value) ? trashRes.value : [];
      this.deletedItems =
        historyRes.status === "fulfilled" && Array.isArray(historyRes.value)
          ? historyRes.value
          : [];
      if (trashRes.status === "rejected" && historyRes.status === "rejected") {
        throw trashRes.reason;
      }
      this.syncSettingsUi();
      this.renderDeletedList();
      this.renderPreviewPane();
    } catch (err) {
      if (sessionId !== this.modalSessionId || listGen !== this.listReqGen) return;
      this.setWarning(`Failed to load deleted history: ${err}`, { showRefresh: true });
      this.renderListEmpty("Unavailable");
    }
  }

  renderListEmpty(text) {
    if (this.listEl) {
      this.listEl.innerHTML = `<div class="history-empty-list">${escapeHtml(text)}</div>`;
    }
  }

  renderNoteVersionList() {
    const versions = this.noteData?.versions || [];
    if (!versions.length) {
      this.renderListEmpty(
        this.config.enabled
          ? "No previous saved versions captured for this note yet."
          : "Version history is turned off for this folder."
      );
      return;
    }
    const nowMs = Date.now();
    let lastGroup = "";
    const parts = [];
    for (const v of versions) {
      const group = formatHistoryGroup(v.timestamp_ms, nowMs);
      if (group !== lastGroup) {
        lastGroup = group;
        parts.push(`<div class="history-date-group">${escapeHtml(group)}</div>`);
      }
      const active = this.selectedVersion?.record_id === v.record_id ? " active" : "";
      const badge = v.explicit ? " history-badge-explicit" : "";
      const rel = formatRelativeTime(v.timestamp_ms, nowMs) || "Saved";
      parts.push(`<button class="history-rev-item${active}" type="button" data-record-id="${escapeHtml(String(v.record_id))}">
          <div class="history-rev-top">
            <span class="history-rev-trigger${badge}">${escapeHtml(rel)}</span>
            <span class="history-rev-size">${escapeHtml(formatTrigger(v.trigger))}</span>
          </div>
          <div class="history-rev-time">${escapeHtml(formatHistoryExactTime(v.timestamp_ms, nowMs))} &middot; ${escapeHtml(formatBytes(v.byte_len))}</div>
        </button>`);
    }
    this.listEl.innerHTML = parts.join("");

    this.listEl.querySelectorAll(".history-rev-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = Number(btn.dataset.recordId);
        const found = versions.find((v) => v.record_id === rid);
        if (found && this.noteData?.note_id) {
          this.selectVersion(this.noteData.note_id, found);
        }
      });
    });
  }

  renderDeletedList() {
    if (this.selectedDeletedNote) {
      const head = `<div class="history-deleted-nav">
        <button id="history-deleted-back" class="secondary-btn history-back-btn" type="button">Back to Deleted Notes</button>
        <div class="history-deleted-path" title="${escapeHtml(this.selectedDeletedNote.last_rel_path)}">${escapeHtml(this.selectedDeletedNote.last_rel_path)}</div>
      </div>`;
      const itemsHtml = this.selectedDeletedVersions
        .map((v) => {
          const active = this.selectedVersion?.record_id === v.record_id ? " active" : "";
          return `<button class="history-rev-item${active}" type="button" data-record-id="${escapeHtml(String(v.record_id))}">
            <div class="history-rev-top">
              <span class="history-rev-trigger">${escapeHtml(formatTrigger(v.trigger))}</span>
              <span class="history-rev-size">${escapeHtml(formatBytes(v.byte_len))}</span>
            </div>
            <div class="history-rev-time">${escapeHtml(formatTimestamp(v.timestamp_ms))}</div>
          </button>`;
        })
        .join("");
      this.listEl.innerHTML =
        head + (itemsHtml || '<div class="history-empty-list">No older versions found.</div>');

      this.listEl.querySelector("#history-deleted-back")?.addEventListener("click", () => {
        this.selectedDeletedNote = null;
        this.selectedDeletedVersions = [];
        this.selectedVersion = null;
        this.loadedContent = null;
        this.syncSettingsUi();
        this.renderDeletedList();
        this.renderPreviewPane();
      });

      this.listEl.querySelectorAll(".history-rev-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          const rid = Number(btn.dataset.recordId);
          const found = this.selectedDeletedVersions.find((v) => v.record_id === rid);
          if (found && this.selectedDeletedNote) {
            this.selectVersion(this.selectedDeletedNote.note_id, found);
          }
        });
      });
      return;
    }

    if (!this.trashedItems.length && !this.deletedItems.length) {
      this.renderListEmpty("No deleted notes yet.");
      return;
    }

    const trashHtml = this.trashedItems
      .map((item) => {
        const active = this.selectedTrashedItem?.id === item.id ? " active" : "";
        const tag = item.is_dir
          ? `Folder · ${item.note_count} note${item.note_count === 1 ? "" : "s"}`
          : "Deleted";
        return `<div class="history-rev-item history-trash-row${active}" role="button" tabindex="0" data-trash-id="${escapeHtml(item.id)}">
          <div class="history-rev-top">
            <span class="history-rev-trigger">${escapeHtml(tag)}</span>
            <span class="history-rev-size">${escapeHtml(formatBytes(item.size_bytes))}</span>
          </div>
          <div class="history-deleted-title">${escapeHtml(item.original_rel)}</div>
          <div class="history-rev-time">${escapeHtml(formatTimestamp(item.deleted_at_ms))}</div>
          <div class="history-trash-actions" style="display:flex;gap:6px;margin-top:6px;">
            <button type="button" class="secondary-btn" data-trash-restore="${escapeHtml(item.id)}">Restore</button>
            <button type="button" class="secondary-btn history-danger-btn" data-trash-forever="${escapeHtml(item.id)}">Delete forever</button>
          </div>
        </div>`;
      })
      .join("");

    const historyHtml = this.deletedItems
      .map((item) => {
        const isAmbiguous = item.status?.kind === "ambiguous";
        const tag = isAmbiguous ? "Needs review" : "Old version";
        return `<button class="history-rev-item" type="button" data-note-id="${escapeHtml(item.note_id)}">
          <div class="history-rev-top">
            <span class="history-rev-trigger${isAmbiguous ? " history-badge-warn" : ""}">${escapeHtml(tag)}</span>
            <span class="history-rev-size">${item.snapshot_count} rev</span>
          </div>
          <div class="history-deleted-title">${escapeHtml(item.last_rel_path)}</div>
          <div class="history-rev-time">${escapeHtml(formatTimestamp(item.deleted_at_ms))}</div>
        </button>`;
      })
      .join("");

    this.listEl.innerHTML = trashHtml + historyHtml;

    this.listEl.querySelectorAll("[data-trash-restore]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await this.restoreTrashedById(btn.dataset.trashRestore);
      });
    });

    this.listEl.querySelectorAll("[data-trash-forever]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        await this.deleteTrashedForeverById(btn.dataset.trashForever);
      });
    });

    this.listEl.querySelectorAll("[data-trash-id]").forEach((row) => {
      row.addEventListener("click", async () => {
        if (this.busyAction) return;
        const tid = row.dataset.trashId;
        const item = this.trashedItems.find((t) => t.id === tid);
        if (!item) return;
        this.selectedTrashedItem = item;
        this.selectedTrashedPreview = null;
        this.selectedDeletedNote = null;
        this.selectedVersion = null;
        this.selectedVersionNoteId = null;
        this.loadedContent = null;
        const sessionId = this.modalSessionId;
        const reqGen = ++this.previewReqGen;
        this.renderDeletedList();
        if (this.bodyEl) {
          this.bodyEl.innerHTML = '<div class="diff-empty">Loading preview...</div>';
        }
        try {
          const text = await this.invoke("read_trashed_entry_preview", { trashId: tid });
          if (
            !this.isOpen() ||
            sessionId !== this.modalSessionId ||
            reqGen !== this.previewReqGen ||
            this.selectedTrashedItem?.id !== tid
          ) {
            return;
          }
          this.selectedTrashedPreview = String(text ?? "");
          this.renderPreviewPane();
        } catch (err) {
          if (sessionId !== this.modalSessionId || reqGen !== this.previewReqGen) return;
          this.selectedTrashedPreview = null;
          this.renderPreviewPane();
          if (this.bodyEl) {
            this.bodyEl.innerHTML = `<div class="diff-empty">${escapeHtml(String(err))}</div>`;
          }
        }
      });
    });

    this.listEl.querySelectorAll(".history-rev-item[data-note-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (this.busyAction) return;
        const noteId = btn.dataset.noteId;
        const item = this.deletedItems.find((d) => d.note_id === noteId);
        if (!item) return;
        const sessionId = this.modalSessionId;
        const listGen = ++this.listReqGen;
        const previewGen = ++this.previewReqGen;
        this.selectedDeletedNote = item;
        this.selectedDeletedVersions = [];
        this.selectedVersion = null;
        this.selectedVersionNoteId = null;
        this.loadedContent = null;
        this.renderPreviewPane();
        this.syncSettingsUi();
        try {
          const versions = await this.invoke("history_list_versions_by_id", { noteId });
          if (
            !this.isOpen() ||
            sessionId !== this.modalSessionId ||
            listGen !== this.listReqGen ||
            this.activeTab !== "deleted" ||
            this.selectedDeletedNote?.note_id !== noteId
          ) {
            return;
          }
          this.selectedDeletedVersions = Array.isArray(versions) ? versions : [];
          this.renderDeletedList();
          if (this.selectedDeletedVersions.length && previewGen === this.previewReqGen) {
            await this.selectVersion(noteId, this.selectedDeletedVersions[0]);
          }
        } catch (err) {
          if (sessionId !== this.modalSessionId || listGen !== this.listReqGen) return;
          this.showToast(`Failed to load deleted note versions: ${err}`, true);
        }
      });
    });
  }

  _hasMatchedLoadedSnapshot() {
    return Boolean(
      this.loadedContent &&
        this.selectedVersion &&
        this.selectedVersionNoteId &&
        this.loadedContent.note_id === this.selectedVersionNoteId &&
        this.loadedContent.record_id === this.selectedVersion.record_id
    );
  }

  async selectVersion(noteId, version) {
    if (!noteId || !version) return;
    const sessionId = this.modalSessionId;
    const reqGen = ++this.previewReqGen;
    this.selectedVersion = version;
    this.selectedVersionNoteId = noteId;
    this.loadedContent = null;
    if (this.copyBtn) this.copyBtn.disabled = true;
    if (this.restoreBtn) this.restoreBtn.disabled = true;
    if (this.activeTab === "note") {
      this.renderNoteVersionList();
    } else {
      this.renderDeletedList();
    }
    if (this.bodyEl) {
      this.bodyEl.innerHTML = '<div class="diff-empty">Loading version...</div>';
    }
    try {
      const snap = await this.invoke("history_read_version", {
        noteId,
        recordId: version.record_id,
      });
      if (
        !this.isOpen() ||
        sessionId !== this.modalSessionId ||
        reqGen !== this.previewReqGen ||
        this.selectedVersionNoteId !== noteId ||
        this.selectedVersion?.record_id !== version.record_id ||
        !snap ||
        snap.note_id !== noteId ||
        snap.record_id !== version.record_id
      ) {
        return;
      }
      this.loadedContent = snap;
      this.renderPreviewPane();
    } catch (err) {
      if (
        !this.isOpen() ||
        sessionId !== this.modalSessionId ||
        reqGen !== this.previewReqGen
      ) {
        return;
      }
      this.loadedContent = null;
      this.renderPreviewPane();
      if (this.bodyEl) {
        this.bodyEl.innerHTML = `<div class="diff-empty">${escapeHtml(String(err))}</div>`;
      }
    }
  }

  async restoreTrashedById(trashId) {
    if (this.busyAction || !trashId) return;
    const st = this.getState();
    const expectedVaultRoot = this.sessionVaultRoot || st.vault?.root_path || null;
    if (!expectedVaultRoot || (st.vault?.root_path || null) !== expectedVaultRoot) return;
    this.busyAction = true;
    try {
      const res = await this.invoke("restore_trashed_entry", { trashId, expectedVaultRoot });
      this.showToast(
        res.renamed_due_to_conflict
          ? `Restored as "${res.restored_rel}" (original name was already in use)`
          : `Restored "${res.restored_rel}"`
      );
      this.close();
      await this.onRestored?.({
        created_new: true,
        rel_path: !res.is_dir && /\.md$/i.test(res.restored_rel) ? res.restored_rel : null,
      });
    } catch (err) {
      this.showToast(`Restore failed: ${err}`, true);
    } finally {
      this.busyAction = false;
    }
  }

  async deleteTrashedForeverById(trashId) {
    if (this.busyAction || !trashId) return;
    const item = this.trashedItems.find((t) => t.id === trashId);
    const st = this.getState();
    const expectedVaultRoot = this.sessionVaultRoot || st.vault?.root_path || null;
    if (!expectedVaultRoot || !item) return;
    const ok = await this.modal?.confirm?.({
      title: "Delete Forever?",
      description: `Permanently delete "${item.original_rel}"? This cannot be undone.`,
      confirmLabel: "Delete forever",
      danger: true,
      focusCancel: true,
    });
    if (!ok) return;
    this.busyAction = true;
    try {
      await this.invoke("delete_trashed_entry_forever", { trashId, expectedVaultRoot });
      this.showToast(`Permanently deleted "${item.original_rel}"`);
      this.busyAction = false;
      await this.loadDeletedHistory();
    } catch (err) {
      this.showToast(`Delete failed: ${err}`, true);
      this.busyAction = false;
    }
  }

  renderPreviewPane() {
    if (this.activeTab === "deleted" && this.selectedTrashedItem) {
      const item = this.selectedTrashedItem;
      const hasPreview = this.selectedTrashedPreview !== null;
      this.viewPreviewBtn?.classList.toggle("active", true);
      this.viewDiffBtn?.classList.toggle("active", false);
      if (this.copyBtn) this.copyBtn.disabled = !hasPreview || this.busyAction;
      if (this.restoreBtn) this.restoreBtn.disabled = this.busyAction;
      if (this.previewMetaEl) {
        this.previewMetaEl.textContent = `${item.original_rel} · ${formatTimestamp(item.deleted_at_ms)}`;
      }
      if (this.bodyEl && hasPreview) {
        this.bodyEl.innerHTML = `<pre class="history-preview-code">${escapeHtml(this.selectedTrashedPreview)}</pre>`;
      }
      return;
    }
    const hasSnap = this._hasMatchedLoadedSnapshot();
    const canRestore =
      hasSnap &&
      !this.busyAction &&
      (this.activeTab !== "note" || (!this.previewStale && Boolean(this.previewBinding)));
    this.viewPreviewBtn?.classList.toggle("active", this.viewMode === "preview");
    this.viewDiffBtn?.classList.toggle("active", this.viewMode === "diff");
    if (this.copyBtn) this.copyBtn.disabled = !hasSnap || this.busyAction;
    if (this.restoreBtn) this.restoreBtn.disabled = !canRestore;

    if (!hasSnap) {
      if (this.previewMetaEl) this.previewMetaEl.textContent = "Select a version";
      if (this.bodyEl) {
        this.bodyEl.innerHTML =
          '<div class="diff-empty">Select an older version on the left to preview or restore.</div>';
      }
      return;
    }

    const snap = this.loadedContent;
    if (this.previewMetaEl) {
      this.previewMetaEl.textContent = `${formatTrigger(snap.trigger)} · ${formatTimestamp(snap.timestamp_ms)}`;
    }

    if (this.viewMode === "diff" && this.activeTab === "note") {
      const { rows } = computeLineDiff(this.currentCompareMd, snap.content);
      if (!rows.length) {
        this.bodyEl.innerHTML = '<div class="diff-empty">Empty note.</div>';
        return;
      }
      const displayRows = collapseUnchangedContext(rows, 3);
      const htmlRows = displayRows
        .map((row) => {
          if (row.type === "sep") {
            return `<div class="diff-row diff-row-sep"><span class="diff-sep-label">... ${row.skipped} unchanged line${row.skipped === 1 ? "" : "s"} ...</span></div>`;
          }
          const cls =
            row.type === "add"
              ? "diff-row diff-row-add"
              : row.type === "del"
                ? "diff-row diff-row-del"
                : "diff-row";
          const curNum = row.mineLine !== null ? String(row.mineLine) : "";
          const histNum = row.diskLine !== null ? String(row.diskLine) : "";
          const sign = row.type === "add" ? "+" : row.type === "del" ? "-" : " ";
          const code = row.text === "" ? " " : escapeHtml(row.text);
          return `<div class="${cls}"><span class="diff-ln">${curNum}</span><span class="diff-ln">${histNum}</span><span class="diff-sign">${sign}</span><span class="diff-code">${code}</span></div>`;
        })
        .join("");
      const legendHtml = `<div class="history-diff-legend" role="note">
        <span class="history-legend-chip is-add">+ Green</span> comes back if you restore.
        <span class="history-legend-chip is-del">&minus; Red</span> goes away from your current note.
      </div>`;
      this.bodyEl.innerHTML = legendHtml + `<div class="diff-table">${htmlRows}</div>`;
      return;
    }

    this.bodyEl.innerHTML = `<pre class="history-preview-code">${escapeHtml(snap.content)}</pre>`;
  }

  async handleCopy() {
    if (this.activeTab === "deleted" && this.selectedTrashedItem && this.selectedTrashedPreview !== null) {
      try {
        await navigator.clipboard.writeText(this.selectedTrashedPreview);
        this.showToast("Copied text");
      } catch (err) {
        this.showToast(`Copy failed: ${err}`, true);
      }
      return;
    }
    if (!this._hasMatchedLoadedSnapshot() || this.busyAction) return;
    try {
      await navigator.clipboard.writeText(this.loadedContent.content);
      this.showToast("Copied version text");
    } catch (err) {
      this.showToast(`Copy failed: ${err}`, true);
    }
  }

  async handleRestore() {
    if (this.isReadMode?.()) {
      this.onReadOnlyBlocked?.("Read Mode is on. Turn it off to restore a version.");
      return;
    }
    if (this.activeTab === "deleted" && this.selectedTrashedItem) {
      await this.restoreTrashedById(this.selectedTrashedItem.id);
      return;
    }
    if (this.busyAction || !this._hasMatchedLoadedSnapshot()) return;
    const st = this.getState();
    const snap = this.loadedContent;
    if (!snap || !st.vault) return;

    const isDeletedRestore = this.activeTab === "deleted";
    const expectedVaultRoot = isDeletedRestore
      ? this.sessionVaultRoot || st.vault.root_path || null
      : this.previewBinding?.vaultRoot || null;
    if (!expectedVaultRoot || (st.vault.root_path || null) !== expectedVaultRoot) {
      this.invalidatePreview("Active folder changed. Refresh history before restoring.");
      return;
    }

    let targetRelPath = isDeletedRestore
      ? this.selectedDeletedNote?.last_rel_path
      : this.previewBinding?.relPath;
    if (!targetRelPath) return;

    let expectedCurrentHash = null;
    if (!isDeletedRestore) {
      const hashChanged =
        this.previewBinding?.diskHash &&
        st.lastKnownDiskHash &&
        st.lastKnownDiskHash !== this.previewBinding.diskHash;
      if (
        this.previewStale ||
        this.hasConflict?.() ||
        this.isDirty?.() ||
        st.currentFile !== this.previewBinding?.relPath ||
        hashChanged
      ) {
        this.invalidatePreview(
          "Note changed after this preview loaded. Click Refresh to review the latest file before restoring."
        );
        return;
      }
      expectedCurrentHash = this.previewBinding.diskHash || null;
      if (!expectedCurrentHash) {
        this.invalidatePreview("Missing current file checksum. Click Refresh before restoring.");
        return;
      }
    }

    this.busyAction = true;
    this.renderPreviewPane();
    this.syncSettingsUi();
    try {
      if (isDeletedRestore) {
        try {
          const disk = await this.invoke("check_note_on_disk", { relPath: targetRelPath });
          if (disk?.exists) {
            const nextPath = await this.modal.prompt({
              title: "Restore Deleted Note As",
              description: `"${targetRelPath}" already exists. Enter a different destination path:`,
              defaultValue: targetRelPath.replace(/\.md$/i, " recovered.md"),
              placeholder: "e.g. folder/note-recovered.md",
              confirmLabel: "Restore",
              fieldLabel: "Destination path",
            });
            if (!nextPath || !nextPath.trim()) return;
            targetRelPath = nextPath.trim();
          }
        } catch {
          // Proceed to strict create_only backend check
        }
      }

      const outcome = await this.invoke("history_restore_version", {
        noteId: snap.note_id,
        recordId: snap.record_id,
        targetRelPath,
        expectedCurrentHash,
        expectedVaultRoot,
        createOnly: isDeletedRestore,
      });
      const warn = combineOutcomeWarnings(outcome);
      if (warn) {
        this.showToast(`Restored "${outcome.rel_path}", with warning: ${warn}`, true);
      } else {
        this.showToast(`Restored "${outcome.rel_path}"`);
      }
      this.close();
      await this.onRestored?.(outcome);
    } catch (err) {
      this.showToast(`Restore failed: ${err}`, true);
    } finally {
      this.busyAction = false;
      if (this.isOpen()) {
        this.renderPreviewPane();
        this.syncSettingsUi();
      }
    }
  }

  async handleSettingsChange(override = null) {
    const st = this.getState();
    if (!st.vault || this.busyAction) {
      this.syncSettingsUi();
      return;
    }
    const enabled = override ? Boolean(override.enabled) : Boolean(this.enabledToggleEl?.checked);
    const shareInGit = override
      ? Boolean(override.shareInGit)
      : Boolean(this.shareGitToggleEl?.checked);
    const prevConfig = { ...this.config };
    const sessionId = this.modalSessionId;
    this.busyAction = true;
    this.syncSettingsUi();
    try {
      const updated = await this.invoke("history_update_settings", {
        enabled,
        shareInGit,
        expectedVaultRoot: st.vault.root_path || null,
      });
      if (!this.isOpen() || sessionId !== this.modalSessionId) return;
      this.config = {
        enabled: Boolean(updated?.enabled),
        share_in_git: Boolean(updated?.share_in_git),
        warning: updated?.warning || null,
      };
      this.setWarning(this.config.warning || null);
      this.showToast("Updated history settings");
      if (this.activeTab === "note") {
        this.busyAction = false;
        await this.loadNoteHistory();
      }
    } catch (err) {
      if (this.isOpen() && sessionId === this.modalSessionId) {
        this.config = prevConfig;
        this.showToast(`Failed to update history settings: ${err}`, true);
      }
    } finally {
      this.busyAction = false;
      if (this.isOpen() && sessionId === this.modalSessionId) {
        this.syncSettingsUi();
        this.renderPreviewPane();
      }
    }
  }

  async handlePurgeNote() {
    if (this.busyAction) return;
    const st = this.getState();
    const noteId =
      this.activeTab === "note" ? this.noteData?.note_id : this.selectedDeletedNote?.note_id;
    const label =
      this.activeTab === "note"
        ? st.currentFile
        : this.selectedDeletedNote?.last_rel_path || noteId;
    if (!st.vault || !noteId) return;
    const expectedVaultRoot = st.vault.root_path || null;
    const sessionId = this.modalSessionId;

    const confirmed = await this.modal.confirm({
      title: "Delete old versions of this note?",
      description: `Permanently delete all saved older versions for "${label}"? This cannot be undone.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed || !this.isOpen() || sessionId !== this.modalSessionId) return;

    this.busyAction = true;
    this.syncSettingsUi();
    this.renderPreviewPane();
    try {
      const res = await this.invoke("history_purge_note", {
        noteIdOrRel: noteId,
        expectedVaultRoot,
      });
      if (!this.isOpen() || sessionId !== this.modalSessionId) return;
      if (res.warning) {
        this.showToast(`Purge incomplete: ${res.warning}`, true);
      } else {
        this.showToast(`Purged note history (${formatBytes(res.removed_bytes)})`);
      }
      this.listReqGen += 1;
      this.previewReqGen += 1;
      this.selectedDeletedNote = null;
      this.selectedDeletedVersions = [];
      this.selectedVersion = null;
      this.selectedVersionNoteId = null;
      this.loadedContent = null;
      this.busyAction = false;
      if (this.activeTab === "note") {
        await this.loadNoteHistory();
      } else {
        await this.loadDeletedHistory();
      }
    } catch (err) {
      this.showToast(`Purge failed: ${err}`, true);
    } finally {
      this.busyAction = false;
      if (this.isOpen() && sessionId === this.modalSessionId) {
        this.syncSettingsUi();
        this.renderPreviewPane();
      }
    }
  }

  async handlePurgeVault() {
    if (this.busyAction) return;
    const st = this.getState();
    if (!st.vault) return;
    const expectedVaultRoot = st.vault.root_path || null;
    const sessionId = this.modalSessionId;

    const confirmed = await this.modal.confirm({
      title: "Delete all old versions?",
      description: `Permanently delete all older versions in "${st.vault.root_name}"?`,
      confirmLabel: "Delete all",
      danger: true,
    });
    if (!confirmed || !this.isOpen() || sessionId !== this.modalSessionId) return;

    this.busyAction = true;
    this.syncSettingsUi();
    this.renderPreviewPane();
    try {
      const res = await this.invoke("history_purge_vault", {
        expectedVaultRoot,
      });
      if (!this.isOpen() || sessionId !== this.modalSessionId) return;
      if (res.warning) {
        this.showToast(`Vault purge incomplete: ${res.warning}`, true);
      } else {
        this.showToast(
          `Purged ${res.removed_packs} history pack${res.removed_packs === 1 ? "" : "s"} (${formatBytes(res.removed_bytes)})`
        );
      }
      this.listReqGen += 1;
      this.previewReqGen += 1;
      this.selectedDeletedNote = null;
      this.selectedDeletedVersions = [];
      this.selectedVersion = null;
      this.selectedVersionNoteId = null;
      this.loadedContent = null;
      this.busyAction = false;
      if (this.activeTab === "note") {
        await this.loadNoteHistory();
      } else {
        await this.loadDeletedHistory();
      }
    } catch (err) {
      this.showToast(`Vault purge failed: ${err}`, true);
    } finally {
      this.busyAction = false;
      if (this.isOpen() && sessionId === this.modalSessionId) {
        this.syncSettingsUi();
        this.renderPreviewPane();
      }
    }
  }
}
