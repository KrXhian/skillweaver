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

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { HistoryModal, formatHistoryWarning } from "../ui/history.js";
import { SettingsModal } from "../ui/app/settings.js";
import {
  formatHistoryClockTime,
  getHistoryMinuteKey,
} from "../ui/app/relative-time.js";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeSimpleEl(id = "") {
  const cls = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: "10",
    textContent: "",
    innerHTML: "",
    dataset: {},
    style: {},
    classList: {
      add: (...xs) => xs.forEach((x) => cls.add(x)),
      remove: (...xs) => xs.forEach((x) => cls.delete(x)),
      toggle: (x, f) => {
        const next = f === undefined ? !cls.has(x) : Boolean(f);
        if (next) cls.add(x);
        else cls.delete(x);
        return next;
      },
      contains: (x) => cls.has(x),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    removeAttribute: (k) => attrs.delete(k),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch: async (ev) => {
      for (const fn of listeners.get(ev) || []) {
        await fn({ target: el, preventDefault() {}, stopPropagation() {} });
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    contains: () => false,
  };
  return el;
}

test("V3: HistoryModal shows 'Same as your current note' and disables Restore when text matches", () => {
  const bodyEl = makeSimpleEl("history-body");
  const restoreBtn = makeSimpleEl("history-restore");
  const copyBtn = makeSimpleEl("history-copy");
  const previewMetaEl = makeSimpleEl("history-preview-meta");
  const viewPreviewBtn = makeSimpleEl("history-view-preview");
  const viewDiffBtn = makeSimpleEl("history-view-diff");
  const closeBtn = makeSimpleEl("history-modal-close");
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = false;

  const modal = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl(),
      closeBtn,
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl: makeSimpleEl(),
      previewMetaEl,
      viewPreviewBtn,
      viewDiffBtn,
      copyBtn,
      restoreBtn,
      bodyEl,
    },
    {
      invoke: async () => null,
      modal: { confirm: async () => false },
      getState: () => ({ vault: { root_path: "C:\\V" }, currentFile: "a.md", lastKnownDiskHash: "h1" }),
      getCurrentMarkdown: () => "hello world",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  modal.activeTab = "note";
  modal.viewMode = "diff";
  modal.previewStale = false;
  modal.previewBinding = { vaultRoot: "C:\\V", relPath: "a.md", diskHash: "h1" };
  modal.currentCompareMd = "hello world";
  modal.selectedVersionNoteId = "01";
  modal.selectedVersion = { record_id: 7, trigger: "manual_save", timestamp_ms: 1000, byte_len: 11 };
  modal.loadedContent = { note_id: "01", record_id: 7, trigger: "manual_save", timestamp_ms: 1000, content: "hello world" };

  modal.renderPreviewPane();
  assert.equal(bodyEl.innerHTML, '<div class="diff-empty">Same as your current note</div>');
  assert.equal(restoreBtn.disabled, true);

  // Different content re-enables Restore and renders diff.
  modal.loadedContent = { note_id: "01", record_id: 7, trigger: "manual_save", timestamp_ms: 1000, content: "older text" };
  modal.renderPreviewPane();
  assert.equal(restoreBtn.disabled, false);
  assert.match(bodyEl.innerHTML, /older text/);
});

test("Times in list: line 1 shows clock time with seconds only on same-minute collision, line 2 shows age/reason/size", () => {
  const listEl = makeSimpleEl("history-list");
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = false;
  const modal = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl,
      previewMetaEl: makeSimpleEl(),
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl: makeSimpleEl(),
    },
    {
      invoke: async () => null,
      modal: { confirm: async () => false },
      getState: () => ({ vault: { root_path: "C:\\V" }, currentFile: "a.md" }),
      getCurrentMarkdown: () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  const sameMinA = new Date(2026, 11, 30, 16, 21, 5).getTime();
  const sameMinB = new Date(2026, 11, 30, 16, 21, 42).getTime();
  const diffMin = new Date(2026, 11, 30, 15, 10, 19).getTime();
  assert.equal(getHistoryMinuteKey(sameMinA), getHistoryMinuteKey(sameMinB));
  assert.notEqual(getHistoryMinuteKey(sameMinA), getHistoryMinuteKey(diffMin));

  modal.noteData = {
    note_id: "01",
    versions: [
      { record_id: 3, timestamp_ms: sameMinB, trigger: "manual_save", byte_len: 512, explicit: false },
      { record_id: 2, timestamp_ms: sameMinA, trigger: "pre_ai_edit", byte_len: 2048, explicit: true },
      { record_id: 1, timestamp_ms: diffMin, trigger: "auto_save", byte_len: 128, explicit: false },
    ],
  };
  modal.renderNoteVersionList();

  const expectedWithSecB = formatHistoryClockTime(sameMinB, { includeSeconds: true });
  const expectedWithSecA = formatHistoryClockTime(sameMinA, { includeSeconds: true });
  const expectedNoSec = formatHistoryClockTime(diffMin, { includeSeconds: false });
  assert.ok(listEl.innerHTML.includes(expectedWithSecB));
  assert.ok(listEl.innerHTML.includes(expectedWithSecA));
  assert.ok(listEl.innerHTML.includes(expectedNoSec));
  assert.ok(!listEl.innerHTML.includes(":19"));
  assert.match(listEl.innerHTML, /Manual save &middot; 512 B/);
  assert.match(listEl.innerHTML, /Before AI edit &middot; 2\.0 KiB/);
  assert.match(listEl.innerHTML, /Auto-save &middot; 128 B/);
});

test("V4/V5/V6: Settings history limit dropdown HTML, Cancel/Confirm lowering, No limit warning, and broken repair", async () => {
  const html = fs.readFileSync(path.join(ROOT, "ui/index.html"), "utf8");
  assert.match(html, /Old versions to keep for each note/);
  assert.match(html, /id="settings-history-limit"/);
  for (const opt of ["10", "25", "50", "100", "unlimited"]) {
    assert.match(html, new RegExp(`<option value="${opt}">`));
  }

  const byId = new Map();
  const makeEl = (id) => {
    const el = makeSimpleEl(id);
    byId.set(id, el);
    return el;
  };
  const backdrop = makeEl("settings-modal");
  backdrop.hidden = false;
  backdrop.querySelector = (sel) => byId.get(sel.replace(/^#/, "")) || null;
  const select = makeEl("settings-history-limit");
  const warningEl = makeEl("settings-history-warning");
  makeEl("settings-vault-path");
  makeEl("settings-switch-history-enabled");
  makeEl("settings-switch-history-git");
  makeEl("settings-history-open-btn");
  makeEl("settings-history-purge-note");
  makeEl("settings-history-purge-vault");

  const calls = [];
  const confirms = [];
  let nextConfirmReply = null;
  let serverCfg = {
    enabled: true,
    share_in_git: false,
    max_versions: 50,
    retention_broken: false,
    history_bytes: 12 * 1024 * 1024,
    warning: null,
  };

  const settings = new SettingsModal(
    { backdropEl: backdrop, closeBtn: makeEl("settings-modal-close"), tabEls: [], panelEls: [] },
    {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "history_get_settings") return { ...serverCfg };
        if (cmd === "history_preview_retention_limit") {
          return {
            max_versions: args.maxVersions,
            versions_to_delete: args.maxVersions === 10 ? 23 : 0,
            notes_affected: args.maxVersions === 10 ? 2 : 0,
            history_bytes: 12 * 1024 * 1024,
          };
        }
        if (cmd === "history_set_retention_limit") {
          serverCfg = { ...serverCfg, max_versions: args.maxVersions, retention_broken: false, warning: null };
          return { config: { ...serverCfg }, deleted_versions: args.maxVersions === 10 ? 23 : 0, notes_updated: 1 };
        }
        return null;
      },
      modal: {
        confirm: async (opts) => {
          confirms.push(opts);
          return nextConfirmReply;
        },
      },
      getState: () => ({ vaultRoot: "C:\\Vault", currentFile: "a.md" }),
      showToast: () => {},
    }
  );

  await settings._loadHistorySettings();
  assert.equal(select.value, "50");

  // 1. Lower 50 -> 10, Cancel -> keeps 50, never calls set
  nextConfirmReply = null;
  select.value = "10";
  await select.dispatch("change");
  assert.equal(select.value, "50");
  assert.equal(confirms[0].title, "Keep only 10 versions?");
  assert.equal(
    confirms[0].description,
    "23 older versions in this folder will be deleted. You cannot undo this."
  );
  assert.equal(calls.filter(([c]) => c === "history_set_retention_limit").length, 0);

  // 2. Lower 50 -> 10, Confirm -> applies 10
  nextConfirmReply = true;
  select.value = "10";
  await select.dispatch("change");
  assert.equal(select.value, "10");
  assert.equal(calls.filter(([c]) => c === "history_set_retention_limit").length, 1);

  // 3. No limit -> primary button "Use a limit" cancels
  nextConfirmReply = true;
  select.value = "unlimited";
  await select.dispatch("change");
  assert.equal(select.value, "10");
  assert.equal(confirms[2].confirmLabel, "Use a limit");
  assert.equal(confirms[2].altLabel, "Keep every version");
  assert.equal(confirms[2].hideCancel, true);
  assert.match(confirms[2].description, /12 MB now\./);

  // 4. No limit -> secondary button "Keep every version" (returns "alt") enables unlimited
  nextConfirmReply = "alt";
  select.value = "unlimited";
  await select.dispatch("change");
  assert.equal(select.value, "unlimited");
  assert.equal(serverCfg.max_versions, null);

  // 5. Broken retention shows warning and clears when user picks a limit
  serverCfg = { ...serverCfg, retention_broken: true, warning: "History limit file (retention.json) is unreadable" };
  await settings._loadHistorySettings();
  assert.equal(warningEl.hidden, false);
  assert.match(warningEl.textContent, /retention\.json/);
});

test("V7/V8: formatHistoryWarning keeps size-limit and broken-retention messages direct", () => {
  const noteSize = "Older versions of this note were removed because its history reached the 4 MB size limit.";
  const vaultSize = "Older versions in this folder were removed because folder history reached the 250 MB size limit.";
  const broken = "History limit file (retention.json) is unreadable; keeping all existing versions until you choose a limit again.";
  assert.equal(formatHistoryWarning(noteSize, { isHistorySkip: true }), noteSize);
  assert.equal(formatHistoryWarning(vaultSize, { isHistorySkip: true }), vaultSize);
  assert.equal(formatHistoryWarning(broken, { isHistorySkip: true }), broken);
  const newBrokenRet =
    "Skillweaver could not read how many old versions to keep. Nothing was deleted. Choose a number again in Settings, History & Storage.";
  const newBrokenCfg =
    "Version history is off, because its settings could not be read. Turn it on again in Settings, History & Storage.";
  assert.equal(formatHistoryWarning(newBrokenRet, { isHistorySkip: true }), newBrokenRet);
  assert.equal(formatHistoryWarning(newBrokenCfg, { isHistorySkip: true }), newBrokenCfg);
  assert.equal(
    formatHistoryWarning("Note snapshot exceeds per-note history byte cap", { isHistorySkip: true }),
    "This note is too big for version history, so older versions won't be saved."
  );
});

test("1g Item 1: History settings panel shows real limit, preserves it across reloads, and links to Settings", async () => {
  const html = fs.readFileSync(path.join(ROOT, "ui/index.html"), "utf8");
  assert.match(html, /id="history-limit-value"/);
  assert.match(html, /id="history-open-settings-limit"[^>]*>Change in Settings</);

  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = true;
  const limitValueEl = makeSimpleEl("history-limit-value");
  const openSettingsLimitBtn = makeSimpleEl("history-open-settings-limit");
  const enabledToggleEl = makeSimpleEl("history-toggle-enabled");
  const shareGitToggleEl = makeSimpleEl("history-toggle-share-git");
  const listEl = makeSimpleEl("history-rev-list");
  const bodyEl = makeSimpleEl("history-preview-body");
  const previewMetaEl = makeSimpleEl("history-preview-meta");
  const settingsPanelEl = makeSimpleEl("history-settings-panel");

  let serverCfg = { enabled: true, share_in_git: false, max_versions: 10, retention_broken: false, warning: null };
  let openedSettings = 0;
  const toasts = [];
  const hist = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl("history-subtitle"),
      closeBtn: makeSimpleEl("history-close"),
      tabNoteBtn: makeSimpleEl("history-tab-note"),
      tabDeletedBtn: makeSimpleEl("history-tab-deleted"),
      settingsToggleBtn: makeSimpleEl("history-btn-settings"),
      settingsPanelEl,
      enabledToggleEl,
      shareGitToggleEl,
      limitValueEl,
      openSettingsLimitBtn,
      purgeNoteBtn: makeSimpleEl("history-purge-note"),
      purgeVaultBtn: makeSimpleEl("history-purge-vault"),
      warningBannerEl: makeSimpleEl("history-warning"),
      listEl,
      previewMetaEl,
      viewPreviewBtn: makeSimpleEl("history-view-preview"),
      viewDiffBtn: makeSimpleEl("history-view-diff"),
      copyBtn: makeSimpleEl("history-copy"),
      restoreBtn: makeSimpleEl("history-restore"),
      bodyEl,
    },
    {
      invoke: async (cmd) => {
        if (cmd === "history_get_settings") return { ...serverCfg };
        if (cmd === "check_note_on_disk") return { exists: true, raw_md: "hi", disk_hash: "h1" };
        if (cmd === "history_list_note_versions") {
          return { enabled: serverCfg.enabled, share_in_git: serverCfg.share_in_git, warning: null, note_id: "n1", rel_path: "a.md", versions: [] };
        }
        if (cmd === "history_update_settings") return { ...serverCfg, enabled: false };
        return null;
      },
      modal: { confirm: async () => true, isOpen: () => false },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: "a.md" }),
      getCurrentMarkdown: async () => "hi",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: (msg, isErr) => toasts.push([msg, Boolean(isErr)]),
      onRestored: async () => {},
      onOpenSettingsHistoryLimit: () => {
        openedSettings += 1;
      },
    }
  );

  for (const [cfg, expected] of [
    [{ max_versions: 10, retention_broken: false }, "10"],
    [{ max_versions: 25, retention_broken: false }, "25"],
    [{ max_versions: 50, retention_broken: false }, "50"],
    [{ max_versions: 100, retention_broken: false }, "100"],
    [{ max_versions: null, retention_broken: false }, "No limit"],
    [{ max_versions: null, retention_broken: true }, "not set"],
    [{ max_versions: 25, retention_broken: true }, "not set"],
  ]) {
    serverCfg = { enabled: true, share_in_git: false, warning: null, ...cfg };
    await hist.open();
    assert.equal(limitValueEl.textContent, expected);
    assert.equal(openSettingsLimitBtn.disabled, false);
  }

  // Preserves max_versions and retention_broken across loadNoteHistory() and handleSettingsChange().
  serverCfg = { enabled: true, share_in_git: false, max_versions: 50, retention_broken: false, warning: null };
  await hist.open();
  assert.equal(limitValueEl.textContent, "50");
  await hist.handleSettingsChange({ enabled: false, shareInGit: false });
  assert.equal(hist.config.max_versions, 50);
  assert.equal(limitValueEl.textContent, "50");
  assert.deepEqual(toasts[toasts.length - 1], ["Version history is off", false]);

  // Disabled while busyAction is true.
  hist.busyAction = true;
  hist.syncSettingsUi();
  assert.equal(openSettingsLimitBtn.disabled, true);
  hist.busyAction = false;
  hist.syncSettingsUi();

  // Clicking link closes History and calls onOpenSettingsHistoryLimit.
  await openSettingsLimitBtn.dispatch("click");
  assert.equal(hist.isOpen(), false);
  assert.equal(openedSettings, 1);

  // SettingsModal.open("history", { focusSelector: "#settings-history-limit" }) focuses the limit select.
  const byId = new Map();
  const mk = (id) => {
    const el = makeSimpleEl(id);
    byId.set(id, el);
    return el;
  };
  let focused = null;
  let scrolled = false;
  const sBackdrop = mk("settings-modal");
  sBackdrop.hidden = true;
  sBackdrop.querySelector = (sel) => byId.get(sel.replace(/^#/, "")) || null;
  const limitSelect = mk("settings-history-limit");
  limitSelect.focus = () => {
    focused = "settings-history-limit";
  };
  limitSelect.scrollIntoView = () => {
    scrolled = true;
  };
  const sm = new SettingsModal(
    { backdropEl: sBackdrop, closeBtn: mk("settings-modal-close"), tabEls: [], panelEls: [] },
    {
      invoke: async () => ({ enabled: true, share_in_git: false, max_versions: 25, retention_broken: false, history_bytes: 0, warning: null }),
      modal: { confirm: async () => true },
      getState: () => ({ vaultRoot: "C:\\V", currentFile: "a.md" }),
      showToast: () => {},
    }
  );
  sm.open("history", { focusSelector: "#settings-history-limit" });
  assert.equal(focused, "settings-history-limit");
  assert.equal(scrolled, true);
});

test("1g Items 2, 3, 4: purge param/messages, empty copy, confirm text, on/off toasts, and demo-shim parity", async () => {
  const byId = new Map();
  const mk = (id) => {
    const el = makeSimpleEl(id);
    byId.set(id, el);
    return el;
  };
  const sBackdrop = mk("settings-modal");
  sBackdrop.hidden = false;
  sBackdrop.querySelector = (sel) => byId.get(sel.replace(/^#/, "")) || null;
  mk("settings-history-limit");
  mk("settings-history-warning");
  mk("settings-vault-path");
  mk("settings-switch-history-enabled");
  mk("settings-switch-history-git");
  mk("settings-history-open-btn");
  mk("settings-history-purge-note");
  mk("settings-history-purge-vault");

  const calls = [];
  const toasts = [];
  let purgeReply = { removed_packs: 1, removed_bytes: 2048, warning: null };
  const settings = new SettingsModal(
    { backdropEl: sBackdrop, closeBtn: mk("settings-modal-close"), tabEls: [], panelEls: [] },
    {
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "history_get_settings") return { enabled: true, share_in_git: false, max_versions: 10, retention_broken: false, history_bytes: 0, warning: null };
        if (cmd === "history_update_settings") return { enabled: Boolean(args.enabled), share_in_git: Boolean(args.shareInGit), max_versions: 10, retention_broken: false, history_bytes: 0, warning: null };
        if (cmd === "history_purge_note" || cmd === "history_purge_vault") return purgeReply;
        return null;
      },
      modal: { confirm: async () => true },
      getState: () => ({ vaultRoot: "C:\\Vault", currentFile: "alpha.md" }),
      showToast: (msg, isErr) => toasts.push([msg, Boolean(isErr)]),
    }
  );

  // Item 2: sends noteIdOrRel (not relPath) and handles success / empty / warning.
  await settings._purgeNoteHistory();
  assert.deepEqual(calls.find(([c]) => c === "history_purge_note")[1], {
    noteIdOrRel: "alpha.md",
    expectedVaultRoot: "C:\\Vault",
  });
  assert.deepEqual(toasts.pop(), ["Deleted old versions of this note (2.0 KiB)", false]);

  purgeReply = { removed_packs: 0, removed_bytes: 0, warning: null };
  await settings._purgeNoteHistory();
  assert.deepEqual(toasts.pop(), ["This note has no older versions", false]);

  purgeReply = { removed_packs: 0, removed_bytes: 0, warning: "file busy" };
  await settings._purgeNoteHistory();
  assert.deepEqual(toasts.pop(), ["Some old versions could not be deleted: file busy", true]);

  // Item 4: Settings on/off toasts match History window (history is currently on from _loadHistorySettings).
  await settings._updateHistorySettings(false, false);
  assert.deepEqual(toasts.pop(), ["Version history is off", false]);
  await settings._updateHistorySettings(true, false);
  assert.deepEqual(toasts.pop(), ["Version history is on", false]);

  // Item 3: History window empty list/right pane (on vs off), purge toasts, and confirm text.
  const hBackdrop = makeSimpleEl("history-backdrop");
  hBackdrop.hidden = false;
  const hList = makeSimpleEl("history-rev-list");
  const hBody = makeSimpleEl("history-preview-body");
  const hMeta = makeSimpleEl("history-preview-meta");
  const hToasts = [];
  const hConfirms = [];
  let hPurgeReply = { removed_packs: 1, removed_bytes: 12288, warning: null };
  const hModal = new HistoryModal(
    {
      backdropEl: hBackdrop,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl: hList,
      previewMetaEl: hMeta,
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl: hBody,
    },
    {
      invoke: async (cmd) => {
        if (cmd === "history_purge_note" || cmd === "history_purge_vault") return hPurgeReply;
        if (cmd === "check_note_on_disk") return { exists: true, raw_md: "", disk_hash: "h0" };
        if (cmd === "history_list_note_versions") return { enabled: true, share_in_git: false, note_id: "n1", rel_path: "a.md", versions: [] };
        return null;
      },
      modal: {
        confirm: async (opts) => {
          hConfirms.push(opts);
          return true;
        },
        isOpen: () => false,
      },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: "a.md" }),
      getCurrentMarkdown: async () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: (msg, isErr) => hToasts.push([msg, Boolean(isErr)]),
      onRestored: async () => {},
    }
  );
  hModal.activeTab = "note";
  hModal.noteData = { note_id: "n1", versions: [] };
  hModal.loadedNoteRelPath = "a.md";
  hModal.config.enabled = true;
  hModal.renderNoteVersionList();
  hModal.renderPreviewPane();
  assert.match(hList.innerHTML, /No older versions of this note yet\./);
  assert.match(hBody.innerHTML, /When you change this note, its older versions show up here\./);

  hModal.config.enabled = false;
  hModal.renderPreviewPane();
  assert.equal(hBody.innerHTML, "");

  hModal.config.enabled = true;
  await hModal.handlePurgeNote();
  assert.deepEqual(hToasts[0], ["Deleted old versions of this note (12.0 KiB)", false]);

  hPurgeReply = { removed_packs: 3, removed_bytes: 3 * 1024 * 1024, warning: null };
  await hModal.handlePurgeVault();
  assert.equal(
    hConfirms[1].description,
    "Permanently delete all saved older versions for this notes folder? This cannot be undone."
  );
  assert.deepEqual(hToasts[1], ["Deleted all old versions (3.00 MiB)", false]);

  // Verify demo-shim.js reads args.noteIdOrRel and returns removed_packs / removed_bytes / warning.
  const shim = fs.readFileSync(path.join(ROOT, "docs/demo/demo-shim.js"), "utf8");
  assert.match(shim, /case "history_purge_note":[\s\S]*?args\.noteIdOrRel/);
  assert.match(shim, /case "history_purge_note":[\s\S]*?removed_packs:/);
  assert.match(shim, /case "history_purge_vault":[\s\S]*?removed_packs:/);
});

test("1h Item 1: handlePurgeNote guards against active note switches and failed loads", async () => {
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = true;
  const purgeNoteBtn = makeSimpleEl("history-purge-note");
  const state = {
    vault: { root_path: "C:\\V", root_name: "V" },
    currentFile: "a.md",
  };
  const purgeCalls = [];
  const confirms = [];
  const toasts = [];
  let failList = false;
  let confirmHandler = async () => true;
  let listReplyFor = (relPath) => ({
    enabled: true,
    share_in_git: false,
    note_id: relPath === "a.md" ? "id-a" : "id-b",
    rel_path: relPath,
    versions: [],
    warning: null,
  });

  const history = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl("history-subtitle"),
      closeBtn: makeSimpleEl("history-close"),
      tabNoteBtn: makeSimpleEl("history-tab-note"),
      tabDeletedBtn: makeSimpleEl("history-tab-deleted"),
      settingsToggleBtn: makeSimpleEl("history-btn-settings"),
      settingsPanelEl: makeSimpleEl("history-settings-panel"),
      enabledToggleEl: makeSimpleEl("history-toggle-enabled"),
      shareGitToggleEl: makeSimpleEl("history-toggle-share-git"),
      purgeNoteBtn,
      purgeVaultBtn: makeSimpleEl("history-purge-vault"),
      warningBannerEl: makeSimpleEl("history-warning"),
      listEl: makeSimpleEl("history-rev-list"),
      previewMetaEl: makeSimpleEl("history-preview-meta"),
      viewPreviewBtn: makeSimpleEl("history-view-preview"),
      viewDiffBtn: makeSimpleEl("history-view-diff"),
      copyBtn: makeSimpleEl("history-copy"),
      restoreBtn: makeSimpleEl("history-restore"),
      bodyEl: makeSimpleEl("history-preview-body"),
    },
    {
      invoke: async (cmd, args) => {
        if (cmd === "history_get_settings") {
          return { enabled: true, share_in_git: false, max_versions: 10, retention_broken: false, warning: null };
        }
        if (cmd === "check_note_on_disk") {
          return { exists: true, raw_md: "body", disk_hash: "h1" };
        }
        if (cmd === "history_list_note_versions") {
          if (failList) throw new Error("disk error");
          return listReplyFor(args.relPath);
        }
        if (cmd === "history_purge_note") {
          purgeCalls.push(args);
          return { removed_packs: 1, removed_bytes: 512, warning: null };
        }
        return null;
      },
      modal: {
        confirm: async (opts) => {
          confirms.push(opts);
          return confirmHandler(opts);
        },
        isOpen: () => false,
      },
      getState: () => state,
      getCurrentMarkdown: async () => "body",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: (msg, isErr) => toasts.push([msg, Boolean(isErr)]),
      onRestored: async () => {},
    }
  );

  // 1. Load a.md, switch active note to b.md, invalidatePreview disables Delete immediately.
  await history.open();
  assert.equal(purgeNoteBtn.disabled, false);

  state.currentFile = "b.md";
  history.invalidatePreview("Active note switched. Refresh to view the current note's history.");
  assert.equal(purgeNoteBtn.disabled, true);
  await history.handlePurgeNote();
  assert.equal(confirms.length, 0);
  assert.equal(purgeCalls.length, 0);

  // Refresh loads b.md and re-enables Delete.
  await history.loadNoteHistory();
  assert.equal(purgeNoteBtn.disabled, false);

  // 2. Switch back to a.md, start Delete, change note while confirm dialog is open.
  state.currentFile = "a.md";
  await history.loadNoteHistory();
  assert.equal(purgeNoteBtn.disabled, false);
  // Even if server response returns a different rel_path, dialog uses remembered relPath ("a.md").
  listReplyFor = () => ({
    enabled: true,
    share_in_git: false,
    note_id: "id-a",
    rel_path: "server-other.md",
    versions: [],
    warning: null,
  });
  await history.loadNoteHistory();
  confirmHandler = async () => {
    state.currentFile = "b.md";
    return true;
  };
  await history.handlePurgeNote();
  assert.match(confirms[confirms.length - 1].description, /"a\.md"/);
  assert.equal(purgeCalls.length, 0);
  assert.deepEqual(toasts[toasts.length - 1], ["The open note changed. Nothing was deleted.", true]);

  // 3. Reload fails after a good load: old noteData and loadedNoteRelPath are cleared, Delete disabled.
  state.currentFile = "a.md";
  await history.loadNoteHistory();
  assert.equal(purgeNoteBtn.disabled, false);
  failList = true;
  const prevConfirms = confirms.length;
  await history.loadNoteHistory();
  assert.equal(history.noteData, null);
  assert.equal(history.loadedNoteRelPath, null);
  assert.equal(purgeNoteBtn.disabled, true);
  await history.handlePurgeNote();
  assert.equal(confirms.length, prevConfirms);
  assert.equal(purgeCalls.length, 0);

  // 4. Normal delete on a.md works, and Deleted Notes tab delete still works.
  failList = false;
  confirmHandler = async () => true;
  await history.loadNoteHistory();
  assert.equal(purgeNoteBtn.disabled, false);
  await history.handlePurgeNote();
  assert.match(confirms[confirms.length - 1].description, /"a\.md"/);
  assert.deepEqual(purgeCalls[0], { noteIdOrRel: "id-a", expectedVaultRoot: "C:\\V" });

  history.activeTab = "deleted";
  history.selectedDeletedNote = { note_id: "dead-1", last_rel_path: "old.md" };
  history.syncSettingsUi();
  assert.equal(purgeNoteBtn.disabled, false);
  await history.handlePurgeNote();
  assert.match(confirms[confirms.length - 1].description, /"old\.md"/);
  assert.deepEqual(purgeCalls[1], { noteIdOrRel: "dead-1", expectedVaultRoot: "C:\\V" });
});

test("1h Item 2: separate toasts for history switch and Git box in both windows", async () => {
  // HistoryModal: both boxes, both directions, including Git toggle while history is off.
  const hToasts = [];
  let serverCfg = { enabled: false, share_in_git: false, max_versions: 10, retention_broken: false, warning: null };
  const hBackdrop = makeSimpleEl("history-backdrop");
  hBackdrop.hidden = false;
  const hModal = new HistoryModal(
    {
      backdropEl: hBackdrop,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl: makeSimpleEl(),
      previewMetaEl: makeSimpleEl(),
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl: makeSimpleEl(),
    },
    {
      invoke: async (cmd, args) => {
        if (cmd === "history_update_settings") {
          serverCfg = { ...serverCfg, enabled: Boolean(args.enabled), share_in_git: Boolean(args.shareInGit) };
          return { ...serverCfg };
        }
        if (cmd === "check_note_on_disk") return { exists: true, raw_md: "", disk_hash: "h1" };
        if (cmd === "history_list_note_versions") {
          return { enabled: serverCfg.enabled, share_in_git: serverCfg.share_in_git, note_id: "n1", rel_path: "a.md", versions: [], warning: null };
        }
        return null;
      },
      modal: { confirm: async () => true, isOpen: () => false },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: "a.md" }),
      getCurrentMarkdown: async () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: (msg, isErr) => hToasts.push([msg, Boolean(isErr)]),
      onRestored: async () => {},
    }
  );
  hModal.config = { ...serverCfg };

  // Git box toggled while history is OFF.
  await hModal.handleSettingsChange({ enabled: false, shareInGit: true });
  assert.deepEqual(hToasts.pop(), ["History will be shared in Git", false]);
  await hModal.handleSettingsChange({ enabled: false, shareInGit: false });
  assert.deepEqual(hToasts.pop(), ["History will not be shared in Git", false]);

  // History switch toggled off -> on.
  await hModal.handleSettingsChange({ enabled: true, shareInGit: false });
  assert.deepEqual(hToasts.pop(), ["Version history is on", false]);

  // Git box toggled while history is ON.
  await hModal.handleSettingsChange({ enabled: true, shareInGit: true });
  assert.deepEqual(hToasts.pop(), ["History will be shared in Git", false]);
  await hModal.handleSettingsChange({ enabled: true, shareInGit: false });
  assert.deepEqual(hToasts.pop(), ["History will not be shared in Git", false]);

  // History switch toggled on -> off.
  await hModal.handleSettingsChange({ enabled: false, shareInGit: false });
  assert.deepEqual(hToasts.pop(), ["Version history is off", false]);

  // SettingsModal: both boxes, both directions, including Git toggle while history is off.
  const byId = new Map();
  const mk = (id) => {
    const el = makeSimpleEl(id);
    byId.set(id, el);
    return el;
  };
  const sBackdrop = mk("settings-modal");
  sBackdrop.hidden = false;
  sBackdrop.querySelector = (sel) => byId.get(sel.replace(/^#/, "")) || null;
  mk("settings-history-limit");
  mk("settings-history-warning");
  mk("settings-vault-path");
  mk("settings-switch-history-enabled");
  mk("settings-switch-history-git");
  mk("settings-history-open-btn");
  mk("settings-history-purge-note");
  mk("settings-history-purge-vault");

  const sToasts = [];
  let sCfg = { enabled: false, share_in_git: false, max_versions: 10, retention_broken: false, history_bytes: 0, warning: null };
  const sModal = new SettingsModal(
    { backdropEl: sBackdrop, closeBtn: mk("settings-modal-close"), tabEls: [], panelEls: [] },
    {
      invoke: async (cmd, args) => {
        if (cmd === "history_update_settings") {
          sCfg = { ...sCfg, enabled: Boolean(args.enabled), share_in_git: Boolean(args.shareInGit) };
          return { ...sCfg };
        }
        return null;
      },
      modal: { confirm: async () => true },
      getState: () => ({ vaultRoot: "C:\\V", currentFile: "a.md" }),
      showToast: (msg, isErr) => sToasts.push([msg, Boolean(isErr)]),
    }
  );
  sModal._applyHistoryCfg(sCfg);

  await sModal._updateHistorySettings(false, true);
  assert.deepEqual(sToasts.pop(), ["History will be shared in Git", false]);
  await sModal._updateHistorySettings(false, false);
  assert.deepEqual(sToasts.pop(), ["History will not be shared in Git", false]);
  await sModal._updateHistorySettings(true, false);
  assert.deepEqual(sToasts.pop(), ["Version history is on", false]);
  await sModal._updateHistorySettings(true, true);
  assert.deepEqual(sToasts.pop(), ["History will be shared in Git", false]);
  await sModal._updateHistorySettings(true, false);
  assert.deepEqual(sToasts.pop(), ["History will not be shared in Git", false]);
  await sModal._updateHistorySettings(false, false);
  assert.deepEqual(sToasts.pop(), ["Version history is off", false]);
});

test("1h Item 3: empty/loading states on Deleted Notes and Current Note tabs, plus version pluralization", async () => {
  const hBackdrop = makeSimpleEl("history-backdrop");
  hBackdrop.hidden = false;
  const listEl = makeSimpleEl("history-rev-list");
  const bodyEl = makeSimpleEl("history-preview-body");
  const metaEl = makeSimpleEl("history-preview-meta");
  const state = { vault: { root_path: "C:\\V", root_name: "V" }, currentFile: null };

  let pendingResolve = null;
  let pendingDeletedResolve = null;
  const history = new HistoryModal(
    {
      backdropEl: hBackdrop,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl,
      previewMetaEl: metaEl,
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl,
    },
    {
      invoke: async (cmd) => {
        if (cmd === "check_note_on_disk") {
          return { exists: true, raw_md: "hi", disk_hash: "h1" };
        }
        if (cmd === "history_list_note_versions") {
          return new Promise((resolve) => {
            pendingResolve = resolve;
          });
        }
        if (cmd === "list_trashed_entries") {
          return new Promise((resolve) => {
            pendingDeletedResolve = resolve;
          });
        }
        if (cmd === "history_list_deleted_notes") {
          return [];
        }
        return null;
      },
      modal: { confirm: async () => false, isOpen: () => false },
      getState: () => state,
      getCurrentMarkdown: async () => "hi",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  // 1. Deleted Notes empty list leaves right-side heading and body empty.
  history.activeTab = "deleted";
  history.trashedItems = [];
  history.deletedItems = [];
  history.selectedDeletedNote = null;
  history.renderDeletedList();
  history.renderPreviewPane();
  assert.match(listEl.innerHTML, /No deleted notes yet\./);
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, "");

  // 2. Deleted Notes with items and none chosen: body asks to pick one, heading empty, pluralization right.
  history.deletedItems = [
    { note_id: "d1", last_rel_path: "one.md", snapshot_count: 1, deleted_at_ms: 1000, status: { kind: "deleted" } },
    { note_id: "d3", last_rel_path: "three.md", snapshot_count: 3, deleted_at_ms: 2000, status: { kind: "deleted" } },
  ];
  history.renderDeletedList();
  history.renderPreviewPane();
  assert.match(listEl.innerHTML, />1 version</);
  assert.match(listEl.innerHTML, />3 versions</);
  assert.doesNotMatch(listEl.innerHTML, /\d+\s+rev\b/);
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, '<div class="diff-empty">Pick a deleted note on the left to see it here.</div>');

  // 3. Current Note tab with no open note leaves right side empty.
  history.activeTab = "note";
  state.currentFile = null;
  await history.loadNoteHistory();
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, "");

  // 4. While note list is loading, right side stays empty.
  state.currentFile = "a.md";
  const noteLoadPromise = history.loadNoteHistory();
  assert.equal(history.loadingList, true);
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, "");
  pendingResolve({ enabled: true, share_in_git: false, note_id: "n1", rel_path: "a.md", versions: [] });
  await noteLoadPromise;
  assert.equal(history.loadingList, false);

  // 5. While deleted list is loading, right side stays empty.
  history.activeTab = "deleted";
  history.deletedItems = [{ note_id: "d1", last_rel_path: "one.md", snapshot_count: 1, deleted_at_ms: 1000, status: { kind: "deleted" } }];
  const delLoadPromise = history.loadDeletedHistory();
  assert.equal(history.loadingList, true);
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, "");
  pendingDeletedResolve([]);
  await delLoadPromise;
  assert.equal(history.loadingList, false);
  assert.equal(metaEl.textContent, "");
  assert.equal(bodyEl.innerHTML, "");
});

function makeDeletedListEl() {
  const listenersByNode = new WeakMap();
  const makeNode = (tag, dataset = {}, id = "") => {
    const cls = new Set();
    const nodeListeners = new Map();
    listenersByNode.set({}, nodeListeners);
    const node = {
      tag,
      id,
      dataset,
      disabled: false,
      focused: false,
      classList: {
        add: (...xs) => xs.forEach((x) => cls.add(x)),
        remove: (...xs) => xs.forEach((x) => cls.delete(x)),
        toggle: (x, f) => {
          const next = f === undefined ? !cls.has(x) : Boolean(f);
          if (next) cls.add(x);
          else cls.delete(x);
          return next;
        },
        contains: (x) => cls.has(x),
      },
      addEventListener: (ev, fn) => {
        if (!nodeListeners.has(ev)) nodeListeners.set(ev, []);
        nodeListeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        const evt = {
          target: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
          ...eventObj,
        };
        for (const fn of nodeListeners.get(ev) || []) {
          await fn(evt);
        }
        return evt;
      },
      focus() {
        node.focused = true;
      },
      contains: () => false,
    };
    return node;
  };

  let html = "";
  const nodes = {
    back: null,
    trashRows: [],
    trashRestoreBtns: [],
    trashForeverBtns: [],
    noteRows: [],
    recordRows: [],
  };

  const rebuild = () => {
    nodes.back = null;
    nodes.trashRows = [];
    nodes.trashRestoreBtns = [];
    nodes.trashForeverBtns = [];
    nodes.noteRows = [];
    nodes.recordRows = [];

    if (/id="history-deleted-back"/.test(html)) {
      nodes.back = makeNode("button", {}, "history-deleted-back");
    }
    for (const m of html.matchAll(/data-trash-id="([^"]+)"/g)) {
      nodes.trashRows.push(makeNode("div", { trashId: m[1] }));
    }
    for (const m of html.matchAll(/data-trash-restore="([^"]+)"/g)) {
      nodes.trashRestoreBtns.push(makeNode("button", { trashRestore: m[1] }));
    }
    for (const m of html.matchAll(/data-trash-forever="([^"]+)"/g)) {
      nodes.trashForeverBtns.push(makeNode("button", { trashForever: m[1] }));
    }
    for (const m of html.matchAll(/class="history-rev-item"[^>]*data-note-id="([^"]+)"/g)) {
      nodes.noteRows.push(makeNode("button", { noteId: m[1] }));
    }
    for (const m of html.matchAll(/class="history-rev-item[^"]*"[^>]*data-record-id="([^"]+)"/g)) {
      nodes.recordRows.push(makeNode("button", { recordId: m[1] }));
    }
  };

  const listEl = {
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val ?? "");
      rebuild();
    },
    querySelector(sel) {
      if (sel === "#history-deleted-back") return nodes.back;
      const trashMatch = sel.match(/^\[data-trash-id="([^"]+)"\]$/);
      if (trashMatch) {
        return nodes.trashRows.find((n) => n.dataset.trashId === trashMatch[1]) || null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-trash-id]") return nodes.trashRows;
      if (sel === "[data-trash-restore]") return nodes.trashRestoreBtns;
      if (sel === "[data-trash-forever]") return nodes.trashForeverBtns;
      if (sel === ".history-rev-item[data-note-id]") return nodes.noteRows;
      if (sel === ".history-rev-item") return nodes.recordRows;
      return [];
    },
    _nodes: nodes,
  };
  return listEl;
}

test("1i Item 1: Deleted Notes switches cleanly between deleted row and old versions for preview, Copy, and Restore", async () => {
  const prevNavigator = globalThis.navigator;
  const prevClipboardDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const copied = [];
  const fakeClipboard = {
    writeText: async (text) => {
      copied.push(text);
    },
  };
  try {
    if (prevNavigator && typeof prevNavigator === "object") {
      try {
        Object.defineProperty(prevNavigator, "clipboard", {
          configurable: true,
          value: fakeClipboard,
        });
      } catch {
        Object.defineProperty(globalThis, "navigator", {
          configurable: true,
          value: { clipboard: fakeClipboard },
        });
      }
    } else {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { clipboard: fakeClipboard },
      });
    }

    const backdropEl = makeSimpleEl("history-backdrop");
    backdropEl.hidden = false;
    const listEl = makeDeletedListEl();
    const bodyEl = makeSimpleEl("history-preview-body");
    const metaEl = makeSimpleEl("history-preview-meta");
    const restoreCalls = [];
    const trashRestoreCalls = [];

    const history = new HistoryModal(
      {
        backdropEl,
        subtitleEl: makeSimpleEl(),
        closeBtn: makeSimpleEl(),
        tabNoteBtn: makeSimpleEl(),
        tabDeletedBtn: makeSimpleEl(),
        settingsToggleBtn: makeSimpleEl(),
        settingsPanelEl: makeSimpleEl(),
        enabledToggleEl: makeSimpleEl(),
        shareGitToggleEl: makeSimpleEl(),
        purgeNoteBtn: makeSimpleEl(),
        purgeVaultBtn: makeSimpleEl(),
        warningBannerEl: makeSimpleEl(),
        listEl,
        previewMetaEl: metaEl,
        viewPreviewBtn: makeSimpleEl(),
        viewDiffBtn: makeSimpleEl(),
        copyBtn: makeSimpleEl(),
        restoreBtn: makeSimpleEl(),
        bodyEl,
      },
      {
        invoke: async (cmd, args) => {
          if (cmd === "list_trashed_entries") {
            return [
              { id: "t1", original_rel: "gamma.md", is_dir: false, note_count: 1, size_bytes: 20, deleted_at_ms: 2000 },
            ];
          }
          if (cmd === "history_list_deleted_notes") {
            return [
              { note_id: "n1", last_rel_path: "gamma.md", snapshot_count: 2, deleted_at_ms: 2000, status: { kind: "deleted" } },
            ];
          }
          if (cmd === "read_trashed_entry_preview") {
            return "TRASHED LATEST TEXT";
          }
          if (cmd === "history_list_versions_by_id") {
            return [
              { record_id: 2, trigger: "manual_save", timestamp_ms: 1500, byte_len: 11 },
              { record_id: 1, trigger: "auto_save", timestamp_ms: 1000, byte_len: 19 },
            ];
          }
          if (cmd === "history_read_version") {
            return {
              note_id: args.noteId,
              record_id: args.recordId,
              trigger: args.recordId === 1 ? "auto_save" : "manual_save",
              timestamp_ms: args.recordId === 1 ? 1000 : 1500,
              content: args.recordId === 1 ? "OLDEST VERSION TEXT" : "MIDDLE TEXT",
            };
          }
          if (cmd === "check_note_on_disk") {
            return { exists: false };
          }
          if (cmd === "history_restore_version") {
            restoreCalls.push(args);
            return { rel_path: args.targetRelPath };
          }
          if (cmd === "restore_trashed_entry") {
            trashRestoreCalls.push(args);
            return { restored_rel: "gamma.md", is_dir: false, renamed_due_to_conflict: false };
          }
          return null;
        },
        modal: { confirm: async () => true, isOpen: () => false },
        getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: "alpha.md" }),
        getCurrentMarkdown: async () => "",
        flushSave: async () => true,
        hasConflict: () => false,
        showToast: () => {},
        onRestored: async () => {},
      }
    );

    history.activeTab = "deleted";
    await history.loadDeletedHistory();

    // Click deleted row first.
    await listEl.querySelector('[data-trash-id="t1"]').dispatch("click");
    assert.match(bodyEl.innerHTML, /TRASHED LATEST TEXT/);

    // Click "Old versions" row, then pick oldest version (record_id: 1).
    await listEl.querySelectorAll(".history-rev-item[data-note-id]")[0].dispatch("click");
    const oldestBtn = listEl.querySelectorAll(".history-rev-item").find((b) => b.dataset.recordId === "1");
    await oldestBtn.dispatch("click");

    assert.match(bodyEl.innerHTML, /OLDEST VERSION TEXT/);
    assert.doesNotMatch(bodyEl.innerHTML, /TRASHED LATEST TEXT/);

    await history.handleCopy();
    assert.equal(copied.pop(), "OLDEST VERSION TEXT");

    await history.handleRestore();
    assert.equal(trashRestoreCalls.length, 0);
    assert.equal(restoreCalls.length, 1);
    assert.equal(restoreCalls[0].noteId, "n1");
    assert.equal(restoreCalls[0].recordId, 1);

    // Reverse flow: Old version -> Back -> deleted row.
    backdropEl.hidden = false;
    history.activeTab = "deleted";
    await history.loadDeletedHistory();
    await listEl.querySelectorAll(".history-rev-item[data-note-id]")[0].dispatch("click");
    await listEl.querySelector("#history-deleted-back").dispatch("click");
    await listEl.querySelector('[data-trash-id="t1"]').dispatch("click");

    assert.deepEqual(history.selectedDeletedVersions, []);
    assert.match(bodyEl.innerHTML, /TRASHED LATEST TEXT/);

    await history.handleCopy();
    assert.equal(copied.pop(), "TRASHED LATEST TEXT");

    await history.handleRestore();
    assert.equal(restoreCalls.length, 1);
    assert.equal(trashRestoreCalls.length, 1);
    assert.equal(trashRestoreCalls[0].trashId, "t1");
  } finally {
    if (prevClipboardDesc && prevNavigator && typeof prevNavigator === "object") {
      try {
        delete prevNavigator.clipboard;
      } catch {}
    }
    if (prevClipboardDesc) {
      try {
        Object.defineProperty(globalThis, "navigator", prevClipboardDesc);
      } catch {}
    }
  }
});

test("1i Item 2: deleted rows respond to Enter and Space, and nested buttons ignore row keydown", async () => {
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = false;
  const listEl = makeDeletedListEl();
  const bodyEl = makeSimpleEl("history-preview-body");
  const previewCalls = [];

  const history = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl,
      previewMetaEl: makeSimpleEl(),
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl,
    },
    {
      invoke: async (cmd, args) => {
        if (cmd === "list_trashed_entries") {
          return [
            { id: "t1", original_rel: "one.md", is_dir: false, note_count: 1, size_bytes: 10, deleted_at_ms: 1000 },
            { id: "t2", original_rel: "two.md", is_dir: false, note_count: 1, size_bytes: 10, deleted_at_ms: 2000 },
          ];
        }
        if (cmd === "history_list_deleted_notes") return [];
        if (cmd === "read_trashed_entry_preview") {
          previewCalls.push(args.trashId);
          return args.trashId === "t1" ? "BODY ONE" : "BODY TWO";
        }
        return null;
      },
      modal: { confirm: async () => false, isOpen: () => false },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: null }),
      getCurrentMarkdown: async () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  history.activeTab = "deleted";
  await history.loadDeletedHistory();

  // Enter on nested button does NOT trigger row selection.
  const row1 = listEl.querySelector('[data-trash-id="t1"]');
  const nestedBtn = listEl.querySelectorAll("[data-trash-restore]")[0];
  const nestedEvt = await row1.dispatch("keydown", { key: "Enter", target: nestedBtn });
  assert.equal(nestedEvt.defaultPrevented, false);
  assert.equal(previewCalls.length, 0);

  // Enter on row selects it.
  const enterEvt = await row1.dispatch("keydown", { key: "Enter", target: row1 });
  assert.equal(enterEvt.defaultPrevented, true);
  assert.deepEqual(previewCalls, ["t1"]);
  assert.match(bodyEl.innerHTML, /BODY ONE/);

  // Space on second row prevents scroll and selects it.
  const row2 = listEl.querySelector('[data-trash-id="t2"]');
  const spaceEvt = await row2.dispatch("keydown", { key: " ", target: row2 });
  assert.equal(spaceEvt.defaultPrevented, true);
  assert.deepEqual(previewCalls, ["t1", "t2"]);
  assert.match(bodyEl.innerHTML, /BODY TWO/);
});

test("1i Item 3: clicking a deleted row cancels a slow old-version load and ignores the late reply", async () => {
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = false;
  const listEl = makeDeletedListEl();
  const bodyEl = makeSimpleEl("history-preview-body");
  const purgeNoteBtn = makeSimpleEl("history-purge-note");
  let resolveSlowVersions = null;

  const history = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn,
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl,
      previewMetaEl: makeSimpleEl(),
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl,
    },
    {
      invoke: async (cmd, args) => {
        if (cmd === "list_trashed_entries") {
          return [
            { id: "t1", original_rel: "gamma.md", is_dir: false, note_count: 1, size_bytes: 12, deleted_at_ms: 2000 },
          ];
        }
        if (cmd === "history_list_deleted_notes") {
          return [
            { note_id: "n1", last_rel_path: "gamma.md", snapshot_count: 3, deleted_at_ms: 2000, status: { kind: "deleted" } },
          ];
        }
        if (cmd === "history_list_versions_by_id") {
          return new Promise((resolve) => {
            resolveSlowVersions = resolve;
          });
        }
        if (cmd === "read_trashed_entry_preview") {
          return "DELETED ROW BODY";
        }
        if (cmd === "history_read_version") {
          return {
            note_id: args.noteId,
            record_id: args.recordId,
            trigger: "auto_save",
            timestamp_ms: 1000,
            content: "STALE OLD VERSION",
          };
        }
        return null;
      },
      modal: { confirm: async () => false, isOpen: () => false },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: null }),
      getCurrentMarkdown: async () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  history.activeTab = "deleted";
  await history.loadDeletedHistory();

  // Start slow old-version load.
  const slowPromise = listEl.querySelectorAll(".history-rev-item[data-note-id]")[0].dispatch("click");
  assert.equal(history.loadingList, true);
  assert.equal(purgeNoteBtn.disabled, false);

  // Click deleted row before slow answer arrives.
  await listEl.querySelector('[data-trash-id="t1"]').dispatch("click");
  assert.equal(history.loadingList, false);
  assert.equal(purgeNoteBtn.disabled, true);
  assert.equal(history.selectedTrashedItem?.id, "t1");
  assert.equal(history.selectedDeletedNote, null);
  assert.deepEqual(history.selectedDeletedVersions, []);
  assert.match(bodyEl.innerHTML, /DELETED ROW BODY/);

  // Late reply arrives and must change nothing.
  resolveSlowVersions([
    { record_id: 1, trigger: "auto_save", timestamp_ms: 1000, byte_len: 17 },
  ]);
  await slowPromise;
  assert.equal(history.loadingList, false);
  assert.equal(history.selectedDeletedNote, null);
  assert.deepEqual(history.selectedDeletedVersions, []);
  assert.equal(history.selectedTrashedItem?.id, "t1");
  assert.match(bodyEl.innerHTML, /DELETED ROW BODY/);
  assert.doesNotMatch(bodyEl.innerHTML, /STALE OLD VERSION/);
});

test("1i Item 4: Deleted Notes tag says 'Old versions' and trigger labels use 'Before AI edit' and 'Before restore'", () => {
  const listEl = makeDeletedListEl();
  const backdropEl = makeSimpleEl("history-backdrop");
  backdropEl.hidden = false;
  const history = new HistoryModal(
    {
      backdropEl,
      subtitleEl: makeSimpleEl(),
      closeBtn: makeSimpleEl(),
      tabNoteBtn: makeSimpleEl(),
      tabDeletedBtn: makeSimpleEl(),
      settingsToggleBtn: makeSimpleEl(),
      settingsPanelEl: makeSimpleEl(),
      enabledToggleEl: makeSimpleEl(),
      shareGitToggleEl: makeSimpleEl(),
      purgeNoteBtn: makeSimpleEl(),
      purgeVaultBtn: makeSimpleEl(),
      warningBannerEl: makeSimpleEl(),
      listEl,
      previewMetaEl: makeSimpleEl(),
      viewPreviewBtn: makeSimpleEl(),
      viewDiffBtn: makeSimpleEl(),
      copyBtn: makeSimpleEl(),
      restoreBtn: makeSimpleEl(),
      bodyEl: makeSimpleEl(),
    },
    {
      invoke: async () => null,
      modal: { confirm: async () => false, isOpen: () => false },
      getState: () => ({ vault: { root_path: "C:\\V", root_name: "V" }, currentFile: "a.md" }),
      getCurrentMarkdown: async () => "",
      flushSave: async () => true,
      hasConflict: () => false,
      showToast: () => {},
      onRestored: async () => {},
    }
  );

  history.activeTab = "deleted";
  history.trashedItems = [];
  history.deletedItems = [
    { note_id: "d3", last_rel_path: "gamma.md", snapshot_count: 3, deleted_at_ms: 2000, status: { kind: "deleted" } },
  ];
  history.renderDeletedList();
  assert.match(listEl.innerHTML, />Old versions</);
  assert.match(listEl.innerHTML, />3 versions</);
  assert.doesNotMatch(listEl.innerHTML, />Old version</);

  history.activeTab = "note";
  history.noteData = {
    note_id: "n1",
    versions: [
      { record_id: 2, timestamp_ms: 2000, trigger: "pre_ai_edit", byte_len: 100, explicit: true },
      { record_id: 1, timestamp_ms: 1000, trigger: "pre_restore", byte_len: 100, explicit: true },
    ],
  };
  history.renderNoteVersionList();
  assert.match(listEl.innerHTML, /Before AI edit/);
  assert.match(listEl.innerHTML, /Before restore/);
  assert.doesNotMatch(listEl.innerHTML, /Pre-AI edit/);
  assert.doesNotMatch(listEl.innerHTML, /Pre-restore/);
});
