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
import test from "node:test";
import { HistoryModal } from "../ui/history.js";
import { ModalDialog } from "../ui/sidebar.js";

function createHistoryDomEnv() {
  const docListeners = new Map();
  let activeElement = null;

  class ClassList {
    constructor() {
      this.set = new Set();
    }
    add(...items) {
      for (const i of items) this.set.add(i);
    }
    remove(...items) {
      for (const i of items) this.set.delete(i);
    }
    toggle(item, force) {
      const next = force === undefined ? !this.set.has(item) : Boolean(force);
      if (next) this.set.add(item);
      else this.set.delete(item);
      return next;
    }
    contains(item) {
      return this.set.has(item);
    }
  }

  class El {
    constructor(tag = "div", id = "") {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.inert = false;
      this.style = {};
      this.attributes = new Map();
      this.value = "";
      this.placeholder = "";
      this.textContent = "";
      this.dataset = {};
      this.classList = new ClassList();
      this.listeners = new Map();
      this.children = [];
      this.selectorMap = new Map();
      this.isConnected = true;
      this.offsetParent = {};
      this._innerHTML = "";
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val || "");
      this.children = [];
      if (this.id === "history-list") {
        // Parse lightweight mock revision items so click handlers can attach cleanly.
        const revMatches = this._innerHTML.matchAll(
          /<button class="history-rev-item[^"]*"[^>]*?(?:data-record-id="([^"]+)"|data-note-id="([^"]+)")[^>]*>/g
        );
        for (const m of revMatches) {
          const btn = new El("button");
          btn.classList.add("history-rev-item");
          if (m[1]) btn.dataset.recordId = m[1];
          if (m[2]) btn.dataset.noteId = m[2];
          this.children.push(btn);
        }
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatch(type, event = {}) {
      const ev = {
        target: this,
        key: "",
        shiftKey: false,
        defaultPrevented: false,
        stopped: false,
        stoppedImmediate: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
        stopImmediatePropagation() {
          this.stoppedImmediate = true;
        },
        ...event,
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(ev);
        if (ev.stoppedImmediate) break;
      }
      return ev;
    }
    click() {
      return this.dispatch("click");
    }
    focus() {
      activeElement = this;
    }
    select() {}
    setAttribute(k, v) {
      this.attributes.set(String(k), String(v));
    }
    removeAttribute(k) {
      this.attributes.delete(String(k));
    }
    querySelector(sel) {
      if (this.selectorMap.has(sel)) return this.selectorMap.get(sel);
      return null;
    }
    querySelectorAll(sel) {
      if (sel === ".history-rev-item") {
        return this.children.filter((c) => c.classList.contains("history-rev-item"));
      }
      return this.selectorMap.get(sel) || [];
    }
    contains(node) {
      return Boolean(node && (node === this || this.children.includes(node)));
    }
  }

  const backdropEl = new El("div", "history-backdrop");
  backdropEl.hidden = true;
  backdropEl.classList.add("modal-backdrop");
  const panelEl = new El("div", "history-panel");
  const closeBtn = new El("button", "history-modal-close");
  panelEl.selectorMap.set("#history-modal-close", closeBtn);
  backdropEl.selectorMap.set(".modal-panel", panelEl);

  const warningBannerEl = new El("div", "history-warning");
  warningBannerEl.hidden = true;
  const warningTextEl = new El("span", "history-warning-text");
  const warningRefreshBtn = new El("button", "history-warning-refresh");
  warningRefreshBtn.hidden = true;
  warningBannerEl.selectorMap.set("#history-warning-text", warningTextEl);
  warningBannerEl.selectorMap.set("#history-warning-refresh", warningRefreshBtn);

  const introBannerEl = new El("div", "history-intro-banner");
  introBannerEl.hidden = true;
  const introEnableBtn = new El("button", "history-intro-enable");
  const introDismissBtn = new El("button", "history-intro-dismiss");
  backdropEl.selectorMap.set("#history-intro-banner", introBannerEl);
  backdropEl.selectorMap.set("#history-intro-enable", introEnableBtn);
  backdropEl.selectorMap.set("#history-intro-dismiss", introDismissBtn);

  const inputBackdrop = new El("div", "input-backdrop");
  inputBackdrop.hidden = true;
  inputBackdrop.classList.add("modal-backdrop");
  const inputPanel = new El("div", "input-panel");
  inputBackdrop.selectorMap.set(".modal-panel", inputPanel);
  const inputTitle = new El("h3");
  const inputDesc = new El("p");
  const inputField = new El("input");
  const inputCancel = new El("button");
  const inputConfirm = new El("button");

  const documentMock = {
    get activeElement() {
      return activeElement;
    },
    addEventListener(type, fn, opts = {}) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push({ fn, capture: Boolean(opts.capture) });
    },
    querySelectorAll(sel) {
      if (sel === ".modal-backdrop") {
        return [backdropEl, inputBackdrop];
      }
      return [];
    },
    dispatchKeydown(key, targetEl = backdropEl) {
      const ev = {
        key,
        target: targetEl,
        shiftKey: false,
        defaultPrevented: false,
        stopped: false,
        stoppedImmediate: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          this.stopped = true;
        },
        stopImmediatePropagation() {
          this.stoppedImmediate = true;
        },
      };
      const captureListeners = (docListeners.get("keydown") || []).filter((l) => l.capture);
      for (const l of captureListeners) {
        l.fn(ev);
        if (ev.stoppedImmediate) break;
      }
      if (!ev.stopped) {
        backdropEl.dispatch("keydown", ev);
      }
      return ev;
    },
  };

  return {
    documentMock,
    elements: {
      backdropEl,
      subtitleEl: new El("div", "history-subtitle"),
      closeBtn,
      tabNoteBtn: new El("button"),
      tabDeletedBtn: new El("button"),
      settingsToggleBtn: new El("button"),
      settingsPanelEl: new El("div"),
      enabledToggleEl: new El("input"),
      shareGitToggleEl: new El("input"),
      purgeNoteBtn: new El("button"),
      purgeVaultBtn: new El("button"),
      introBannerEl,
      introEnableBtn,
      introDismissBtn,
      warningBannerEl,
      warningTextEl,
      warningRefreshBtn,
      listEl: new El("div", "history-list"),
      previewMetaEl: new El("div"),
      viewPreviewBtn: new El("button"),
      viewDiffBtn: new El("button"),
      copyBtn: new El("button"),
      restoreBtn: new El("button"),
      bodyEl: new El("div", "history-body"),
    },
    modalElements: {
      inputBackdrop,
      inputTitle,
      inputDesc,
      inputField,
      inputCancel,
      inputConfirm,
    },
  };
}

function withDomEnv(fn) {
  const env = createHistoryDomEnv();
  const prevDocument = globalThis.document;
  const prevStorage = globalThis.localStorage;
  const storageMap = new Map();
  globalThis.document = env.documentMock;
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
  };
  return Promise.resolve()
    .then(() => fn(env))
    .finally(() => {
      globalThis.document = prevDocument;
      globalThis.localStorage = prevStorage;
    });
}

test("QA-02 & QA-11: HistoryModal open guards flush/conflict/dirty and fails closed on settings error", async () => {
  await withDomEnv(async ({ elements, modalElements }) => {
    const toasts = [];
    let state = {
      vault: { root_path: "C:\\VaultA", root_name: "VaultA" },
      currentFile: "note.md",
      lastKnownDiskHash: "h-cur",
    };
    let flushResult = true;
    let conflict = false;
    let dirty = false;

    const modal = new ModalDialog(
      modalElements.inputBackdrop,
      modalElements.inputTitle,
      modalElements.inputDesc,
      modalElements.inputField,
      modalElements.inputCancel,
      modalElements.inputConfirm
    );
    const history = new HistoryModal(elements, {
      invoke: async (cmd) => {
        if (cmd === "history_get_settings") throw new Error("corrupt config");
        if (cmd === "history_list_note_versions") {
          return { note_id: "01", versions: [], warning: null };
        }
        if (cmd === "check_note_on_disk") {
          return { exists: true, disk_hash: "h-cur", raw_md: "current" };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      modal,
      getState: () => state,
      getCurrentMarkdown: () => "current",
      flushSave: async () => flushResult,
      hasConflict: () => conflict,
      isDirty: () => dirty,
      showToast: (msg, isErr) => toasts.push({ msg, isErr }),
      onRestored: async () => {},
    });

    // 1. Default config starts disabled.
    assert.deepEqual(history.config, {
      enabled: false,
      share_in_git: false,
      max_versions: 10,
      retention_broken: false,
      warning: null,
    });

    // 2. Active conflict blocks opening history.
    conflict = true;
    await history.open();
    assert.equal(history.isOpen(), false);
    assert.match(toasts[0].msg, /Resolve the disk conflict/);
    conflict = false;

    // 3. Failed flushSave aborts opening cleanly.
    flushResult = false;
    await history.open();
    assert.equal(history.isOpen(), false);
    flushResult = true;

    // 4. Dirty editor after flush also blocks opening history.
    dirty = true;
    await history.open();
    assert.equal(history.isOpen(), false);
    dirty = false;

    // 5. Failing history_get_settings fails closed to enabled=false with warning banner.
    await history.open();
    assert.equal(history.isOpen(), true);
    assert.equal(history.config.enabled, false);
    assert.match(history.config.warning || "", /Failed to read history settings/);
    assert.equal(elements.enabledToggleEl.checked, false);
    assert.equal(elements.introBannerEl.hidden, true);
  });
});

test("QA-03 & QA-02 & QA-09: out-of-order IPC replies, stale restore guard, and Escape ordering", async () => {
  await withDomEnv(async ({ elements, modalElements, documentMock }) => {
    const pendingReads = [];
    const restoreCalls = [];
    const state = {
      vault: { root_path: "C:\\VaultA", root_name: "VaultA" },
      currentFile: "alpha.md",
      lastKnownDiskHash: "h-disk-1",
    };

    const modal = new ModalDialog(
      modalElements.inputBackdrop,
      modalElements.inputTitle,
      modalElements.inputDesc,
      modalElements.inputField,
      modalElements.inputCancel,
      modalElements.inputConfirm
    );
    const history = new HistoryModal(elements, {
      invoke: async (cmd, args) => {
        if (cmd === "history_get_settings") {
          return { enabled: true, share_in_git: false, warning: null };
        }
        if (cmd === "history_update_settings") {
          throw new Error("read-only filesystem");
        }
        if (cmd === "history_list_note_versions") {
          return {
            note_id: "01",
            enabled: true,
            share_in_git: false,
            versions: [
              { record_id: 2, trigger: "manual_save", timestamp_ms: 2000, byte_len: 10 },
              { record_id: 1, trigger: "auto_save", timestamp_ms: 1000, byte_len: 10 },
            ],
            warning: null,
          };
        }
        if (cmd === "check_note_on_disk") {
          if (args?.relPath === "gone.md") {
            return { exists: false };
          }
          return { exists: true, disk_hash: "h-disk-1", raw_md: "latest on disk" };
        }
        if (cmd === "history_read_version") {
          return new Promise((resolve) => {
            pendingReads.push({ args, resolve });
          });
        }
        if (cmd === "history_restore_version") {
          restoreCalls.push(args);
          return { rel_path: args.targetRelPath };
        }
        throw new Error(`Unexpected command: ${cmd}`);
      },
      modal,
      getState: () => state,
      getCurrentMarkdown: () => "latest on disk",
      flushSave: async () => true,
      hasConflict: () => false,
      isDirty: () => false,
      showToast: () => {},
      onRestored: async () => {},
    });

    const openPromise = history.open();
    // Wait until initial read request (record 2) is queued.
    while (pendingReads.length < 1) {
      await Promise.resolve();
    }
    // Start a second selection (record 1) BEFORE slow request 0 (record 2) finishes.
    const selectSlow = openPromise;
    const selectFast = history.selectVersion("01", {
      record_id: 1,
      trigger: "auto_save",
      timestamp_ms: 1000,
      byte_len: 10,
    });
    assert.equal(pendingReads.length, 2);

    // Resolve fast (record 1) FIRST, then slow (record 2) AFTER -> slow reply must be ignored!
    pendingReads[1].resolve({
      note_id: "01",
      record_id: 1,
      trigger: "auto_save",
      timestamp_ms: 1000,
      content: "snapshot 1 body",
    });
    await selectFast;
    pendingReads[0].resolve({
      note_id: "01",
      record_id: 2,
      trigger: "manual_save",
      timestamp_ms: 2000,
      content: "snapshot 2 stale body",
    });
    await selectSlow;

    assert.equal(history.loadedContent.record_id, 1);
    assert.equal(history.loadedContent.content, "snapshot 1 body");
    assert.equal(elements.restoreBtn.disabled, false);

    // QA-09: Nested ModalDialog intercepts Escape cleanly without closing HistoryModal.
    const confirmPromise = modal.confirm({
      title: "Nested Prompt",
      description: "Test Esc",
      confirmLabel: "Ok",
    });
    documentMock.dispatchKeydown("Escape");
    assert.equal(await confirmPromise, null);
    assert.equal(history.isOpen(), true);

    // QA-11: Failed settings toggle reverts checkbox state instead of faking success.
    elements.enabledToggleEl.checked = false;
    await history.handleSettingsChange({ enabled: false, shareInGit: false });
    assert.equal(elements.enabledToggleEl.checked, true);

    // QA-02: Invalidate preview blocks Restore until refreshed; fresh Restore sends expectedCurrentHash + createOnly=false.
    history.invalidatePreview("External edit happened");
    assert.equal(elements.restoreBtn.disabled, true);
    await history.handleRestore();
    assert.equal(restoreCalls.length, 0);

    history.previewStale = false;
    await history.handleRestore();
    assert.equal(restoreCalls.length, 1);
    assert.equal(restoreCalls[0].recordId, 1);
    assert.equal(restoreCalls[0].expectedCurrentHash, "h-disk-1");
    assert.equal(restoreCalls[0].createOnly, false);
    assert.equal(history.isOpen(), false);

    // QA-02: Deleted note recovery sends createOnly=true.
    history.modalSessionId += 1;
    elements.backdropEl.hidden = false;
    history.activeTab = "deleted";
    history.selectedDeletedNote = { note_id: "dead01", last_rel_path: "gone.md" };
    history.selectedVersionNoteId = "dead01";
    history.selectedVersion = { record_id: 9, trigger: "pre_delete", timestamp_ms: 9000, byte_len: 12 };
    history.loadedContent = { note_id: "dead01", record_id: 9, content: "recovered body" };
    await history.handleRestore();
    assert.equal(restoreCalls.length, 2);
    assert.equal(restoreCalls[1].noteId, "dead01");
    assert.equal(restoreCalls[1].targetRelPath, "gone.md");
    assert.equal(restoreCalls[1].expectedCurrentHash, null);
    assert.equal(restoreCalls[1].createOnly, true);
  });
});
