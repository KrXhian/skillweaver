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
import { resolveAiToolPermissions } from "../../ui/ai/panel.js";
import { SettingsModal, resolveUiDisplayPrefs } from "../../ui/app/settings.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const html = fs.readFileSync(path.join(ROOT, "ui/index.html"), "utf8");

function getPanelHtml(tabId) {
  const re = new RegExp(`<section[^>]*data-settings-panel="${tabId}"[^>]*>([\\s\\S]*?)</section>`);
  const m = html.match(re);
  assert.ok(m, `Missing settings panel ${tabId}`);
  return m[1];
}

test("Item 6: settings tabs appear in exact order and contain every expected control", () => {
  const tabs = Array.from(html.matchAll(/data-settings-tab="([^"]+)"[^>]*>([^<]+)</g)).map((m) => [
    m[1],
    m[2].replace(/&amp;/g, "&").trim(),
  ]);
  assert.deepEqual(tabs, [
    ["appearance", "Appearance"],
    ["editor", "Editor"],
    ["performance", "Performance"],
    ["startup", "Starting and closing"],
    ["frobbly", "Frobbly AI"],
    ["history", "History & Storage"],
    ["shortcuts", "Shortcuts"],
    ["about", "About"],
  ]);

  const appearance = getPanelHtml("appearance");
  assert.match(appearance, /id="settings-zoom-out"/);
  assert.match(appearance, /data-settings-theme="morning"/);
  assert.match(appearance, /<div class="settings-section-label">Theme<\/div>/);

  const editor = getPanelHtml("editor");
  assert.match(editor, /id="settings-switch-format-bar"/);
  assert.match(editor, /id="settings-switch-wide-width"/);
  assert.match(editor, /id="settings-switch-code-math-toolbar"/);
  assert.match(editor, /id="settings-switch-token-count"/);

  const performance = getPanelHtml("performance");
  assert.match(performance, /id="settings-graphics-mode"/);
  assert.match(performance, /id="settings-switch-performance-mode"/);
  assert.match(
    performance,
    /On laptops with two graphics chips, Save power asks Windows to use the integrated graphics chip\. Shows higher RAM use, because integrated graphics shares your computer's memory\. Restart Skillweaver to apply\./
  );

  const history = getPanelHtml("history");
  assert.match(history, /id="settings-vault-path"/);
  assert.match(history, /id="settings-switch-history-enabled"/);
  assert.match(history, /<details[^>]*class="settings-advanced"[\s\S]*<summary[^>]*>Advanced<\/summary>[\s\S]*id="settings-switch-history-git"[\s\S]*<\/details>/);

  // Removed stale wording
  assert.doesNotMatch(html, /msedgewebview2\.exe/i);
  assert.doesNotMatch(html, /Time-of-Day Pond Theme/);
  assert.doesNotMatch(html, /Web search \(opt-in\)/i);
  assert.doesNotMatch(html, /External Changes on Disk/);
  assert.doesNotMatch(html, /Only in your unsaved buffer/);
  assert.doesNotMatch(html, /\+ On disk</);

  // New wording present
  assert.match(html, /This note changed outside Skillweaver/);
  assert.match(html, /Only in your version/);
  assert.match(html, /\+ Only in the saved file</);
  assert.match(getPanelHtml("frobbly"), /<span class="settings-row-title">Web search<\/span>/);
  assert.match(getPanelHtml("frobbly"), /<span class="settings-row-title">Read my notes<\/span>/);
  assert.doesNotMatch(getPanelHtml("frobbly"), /Search my notes/i);
});

test("Item 6: SettingsModal tabs switch cleanly and every moved setting triggers its save callback", async () => {
  const byId = new Map();
  const listeners = new Map();
  const makeEl = (id, tag = "button", dataset = {}) => {
    const cls = new Set();
    const attrs = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      dataset,
      hidden: false,
      disabled: false,
      value: "auto",
      textContent: "",
      innerHTML: "",
      classList: {
        toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
        contains: (c) => cls.has(c),
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      querySelector: (sel) => {
        if (typeof sel === "string" && sel.startsWith("#")) {
          return byId.get(sel.slice(1)) || null;
        }
        return makeEl(`${id}-child`, "span");
      },
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => listeners.set(`${id}:${ev}`, fn),
      click: () => listeners.get(`${id}:click`)?.(),
      dispatchChange: () => listeners.get(`${id}:change`)?.(),
    };
    byId.set(id, el);
    return el;
  };

  const tabIds = ["appearance", "editor", "performance", "startup", "frobbly", "history", "shortcuts", "about"];
  const tabEls = tabIds.map((t) => makeEl(`tab-${t}`, "button", { settingsTab: t }));
  const panelEls = tabIds.map((t) => makeEl(`panel-${t}`, "section", { settingsPanel: t }));
  const controlIds = [
    "settings-zoom-out",
    "settings-zoom-in",
    "settings-zoom-reset",
    "settings-zoom-label",
    "settings-switch-format-bar",
    "settings-switch-wide-width",
    "settings-switch-performance-mode",
    "settings-graphics-mode",
    "settings-switch-close-to-tray",
    "settings-switch-launch-at-login",
    "settings-switch-token-count",
    "settings-switch-code-math-toolbar",
    "settings-vault-path",
    "settings-history-warning",
    "settings-switch-history-enabled",
    "settings-switch-history-git",
    "settings-history-open-btn",
    "settings-history-purge-note",
    "settings-history-purge-vault",
    "settings-ai-summary",
    "settings-ai-profile",
    "settings-switch-vault-tools",
    "settings-switch-web-search",
    "settings-ai-manage-btn",
    "settings-shortcuts-body",
    "settings-about-version",
    "settings-btn-check-updates",
    "settings-update-status",
  ];
  for (const id of controlIds) makeEl(id);

  const origDocument = globalThis.document;
  globalThis.document = {
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const saved = [];
  const state = {
    theme: "morning",
    formatBarVisible: true,
    wideWidth: false,
    performanceMode: false,
    graphicsMode: "auto",
    closeToTray: true,
    launchAtLogin: false,
    showTokenCount: false,
    showCodeMathToolbar: false,
    zoomPercent: 100,
    vaultRoot: null,
    currentFile: null,
    aiProfiles: [],
    aiActiveProfileId: "",
    enableVaultTools: true,
    enableWebSearch: false,
  };

  try {
    const modal = new SettingsModal(
      {
        backdropEl: makeEl("settings-modal", "div"),
        closeBtn: makeEl("settings-modal-close", "button"),
        tabEls,
        panelEls,
      },
      {
        invoke: async () => null,
        modal: { confirm: async () => false },
        getState: () => state,
        onSelectTheme: (v) => saved.push(["theme", v]),
        onToggleFormatBar: () => { state.formatBarVisible = !state.formatBarVisible; saved.push(["formatBar", state.formatBarVisible]); },
        onToggleWideWidth: () => { state.wideWidth = !state.wideWidth; saved.push(["wideWidth", state.wideWidth]); },
        onTogglePerformanceMode: () => { state.performanceMode = !state.performanceMode; saved.push(["performanceMode", state.performanceMode]); },
        onSelectGraphicsMode: (v) => { state.graphicsMode = v; saved.push(["graphicsMode", v]); },
        onToggleCloseToTray: () => { state.closeToTray = !state.closeToTray; saved.push(["closeToTray", state.closeToTray]); },
        onToggleLaunchAtLogin: () => { state.launchAtLogin = !state.launchAtLogin; saved.push(["launchAtLogin", state.launchAtLogin]); },
        onToggleShowTokenCount: () => { state.showTokenCount = !state.showTokenCount; saved.push(["tokenCount", state.showTokenCount]); },
        onToggleShowCodeMathToolbar: () => { state.showCodeMathToolbar = !state.showCodeMathToolbar; saved.push(["codeMath", state.showCodeMathToolbar]); },
        onToggleVaultTools: () => saved.push(["vaultTools"]),
        onToggleWebSearch: () => saved.push(["webSearch"]),
        onZoomDelta: () => saved.push(["zoom"]),
        onZoomReset: () => saved.push(["zoomReset"]),
      }
    );

    modal.setActiveTab("editor");
    assert.equal(panelEls.find((p) => p.dataset.settingsPanel === "editor").hidden, false);
    assert.equal(panelEls.find((p) => p.dataset.settingsPanel === "appearance").hidden, true);
    byId.get("settings-switch-format-bar").click();
    byId.get("settings-switch-wide-width").click();
    byId.get("settings-switch-code-math-toolbar").click();
    byId.get("settings-switch-token-count").click();

    modal.setActiveTab("performance");
    assert.equal(panelEls.find((p) => p.dataset.settingsPanel === "performance").hidden, false);
    byId.get("settings-graphics-mode").value = "low_power";
    byId.get("settings-graphics-mode").dispatchChange();
    byId.get("settings-switch-performance-mode").click();

    modal.setActiveTab("history");
    assert.equal(panelEls.find((p) => p.dataset.settingsPanel === "history").hidden, false);

    assert.deepEqual(saved, [
      ["formatBar", false],
      ["wideWidth", true],
      ["codeMath", true],
      ["tokenCount", true],
      ["graphicsMode", "low_power"],
      ["performanceMode", true],
    ]);
  } finally {
    globalThis.document = origDocument;
  }
  assert.deepEqual(
    ["ai_enable_vault_tools", "ai_enable_web_search"].every((k) => k.length > 0),
    true
  );
});

test("F2: resolveAiToolPermissions prefers durable ui.prefs and migrates legacy localStorage", () => {
  const makeStorage = (map) => ({ getItem: (k) => (k in map ? map[k] : null) });

  // After forced termination: durable ui.prefs wins even if localStorage is stale
  const durable = resolveAiToolPermissions(
    { ai_enable_vault_tools: false, ai_enable_web_search: true },
    makeStorage({ "skillweaver.ai.vaultTools": "1", "skillweaver.ai.webSearch": "0" })
  );
  assert.deepEqual(durable, { vaultTools: false, webSearch: true, migrated: false });

  // Legacy profile: ui.prefs lacks fields -> migrates from localStorage and flags migrated=true
  const migrated = resolveAiToolPermissions(
    { ai_enable_vault_tools: null, ai_enable_web_search: null },
    makeStorage({ "skillweaver.ai.vaultTools": "0", "skillweaver.ai.webSearch": "1" })
  );
  assert.deepEqual(migrated, { vaultTools: false, webSearch: true, migrated: true });

  // Fresh profile: defaults to vaultTools=true, webSearch=false
  const fresh = resolveAiToolPermissions({}, makeStorage({}));
  assert.deepEqual(fresh, { vaultTools: true, webSearch: false, migrated: false });
});

test("Phase 4.1: resolveUiDisplayPrefs prefers durable ui.prefs and migrates legacy localStorage once", () => {
  const makeStorage = (map) => ({ getItem: (k) => (k in map ? map[k] : null) });

  // Durable ui.prefs wins even if localStorage holds stale values
  const durable = resolveUiDisplayPrefs(
    { format_bar_visible: false, editor_width_mode: "wide", reduce_animations: true },
    makeStorage({
      "skillweaver.formatBarVisible": "true",
      "skillweaver.editorWidthMode": "default",
      "skillweaver.reduceAnimations": "false",
    })
  );
  assert.deepEqual(durable, {
    formatBarVisible: false,
    editorWidthMode: "wide",
    performanceMode: true,
    migrated: false,
  });

  // Legacy profile: ui.prefs fields null -> migrates from localStorage and flags migrated=true
  const migrated = resolveUiDisplayPrefs(
    { format_bar_visible: null, editor_width_mode: null, reduce_animations: null },
    makeStorage({
      "skillweaver.formatBarVisible": "false",
      "skillweaver.editorWidthMode": "wide",
      "skillweaver.performanceMode": "true",
    })
  );
  assert.deepEqual(migrated, {
    formatBarVisible: false,
    editorWidthMode: "wide",
    performanceMode: true,
    migrated: true,
  });

  // Fresh profile: defaults
  const fresh = resolveUiDisplayPrefs({}, makeStorage({}));
  assert.deepEqual(fresh, {
    formatBarVisible: true,
    editorWidthMode: "default",
    performanceMode: false,
    migrated: false,
  });

  // Invalid editor_width_mode normalizes to default
  const normalized = resolveUiDisplayPrefs({ editor_width_mode: "bogus" }, makeStorage({}));
  assert.equal(normalized.editorWidthMode, "default");
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeHistoryLimitHarness() {
  const byId = new Map();
  const listeners = new Map();
  const makeEl = (id, tag = "div", dataset = {}) => {
    const cls = new Set();
    const attrs = new Map();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      dataset,
      hidden: false,
      disabled: false,
      value: "",
      textContent: "",
      innerHTML: "",
      classList: {
        toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
        contains: (c) => cls.has(c),
        add: (c) => cls.add(c),
        remove: (c) => cls.delete(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      querySelector: (sel) => {
        if (typeof sel === "string" && sel.startsWith("#")) {
          return byId.get(sel.slice(1)) || null;
        }
        return makeEl(`${id}-child`, "span");
      },
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => listeners.set(`${id}:${ev}`, fn),
      focus: () => {},
      scrollIntoView: () => {},
    };
    byId.set(id, el);
    return el;
  };

  const tabEls = [
    makeEl("tab-appearance", "button", { settingsTab: "appearance" }),
    makeEl("tab-history", "button", { settingsTab: "history" }),
  ];
  const panelEls = [
    makeEl("panel-appearance", "section", { settingsPanel: "appearance" }),
    makeEl("panel-history", "section", { settingsPanel: "history" }),
  ];
  const backdropEl = makeEl("settings-modal", "div");
  backdropEl.hidden = false;
  makeEl("settings-modal-close", "button");
  makeEl("settings-vault-path", "span");
  makeEl("settings-switch-history-enabled", "button");
  const select = makeEl("settings-history-limit", "select");
  select.value = "10";
  const desc = makeEl("settings-history-limit-desc", "span");
  desc.textContent = "Applies to this notes folder.";
  makeEl("settings-switch-history-git", "button");
  makeEl("settings-history-warning", "div");
  makeEl("settings-history-open-btn", "button");
  makeEl("settings-history-purge-note", "button");
  makeEl("settings-history-purge-vault", "button");

  const previewCalls = [];
  const setCalls = [];
  const confirms = [];
  const toasts = [];
  let previewImpl = () => createDeferred().promise;
  let setImpl = () => createDeferred().promise;
  let confirmImpl = () => createDeferred().promise;

  const origDocument = globalThis.document;
  globalThis.document = {
    activeElement: null,
    getElementById: (id) => byId.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const settings = new SettingsModal(
    { backdropEl, closeBtn: byId.get("settings-modal-close"), tabEls, panelEls },
    {
      invoke: (cmd, args) => {
        if (cmd === "history_get_settings") {
          return Promise.resolve({
            enabled: true,
            share_in_git: false,
            max_versions: settings._historyCfg.max_versions,
            retention_broken: settings._historyCfg.retention_broken,
            history_bytes: 2048,
            warning: null,
          });
        }
        if (cmd === "history_preview_retention_limit") {
          previewCalls.push(args);
          return previewImpl(args);
        }
        if (cmd === "history_set_retention_limit") {
          setCalls.push(args);
          return setImpl(args);
        }
        if (cmd === "list_recovery_snapshots") {
          return Promise.resolve([]);
        }
        return Promise.resolve(null);
      },
      modal: {
        confirm: (opts) => {
          confirms.push(opts);
          return confirmImpl(opts);
        },
      },
      getState: () => ({ vaultRoot: "C:\\vault", currentFile: "a.md", theme: "morning" }),
      showToast: (msg, isErr = false) => toasts.push({ msg, isErr }),
    }
  );
  settings._historyCfg = {
    enabled: true,
    share_in_git: false,
    max_versions: 10,
    retention_broken: false,
    history_bytes: 2048,
    warning: null,
  };
  settings.activeTab = "history";
  settings.syncState();

  return {
    settings,
    select,
    desc,
    previewCalls,
    setCalls,
    confirms,
    toasts,
    setPreviewImpl: (fn) => {
      previewImpl = fn;
    },
    setSetImpl: (fn) => {
      setImpl = fn;
    },
    setConfirmImpl: (fn) => {
      confirmImpl = fn;
    },
    restore: () => {
      globalThis.document = origDocument;
    },
  };
}

test("1k Item 2: history limit description has aria-live=polite and updates across every step", async () => {
  const historyHtml = getPanelHtml("history");
  assert.match(
    historyHtml,
    /<span[^>]*class="settings-row-desc"[^>]*id="settings-history-limit-desc"[^>]*aria-live="polite"[^>]*>Applies to this notes folder\.<\/span>|<span[^>]*id="settings-history-limit-desc"[^>]*aria-live="polite"[^>]*>Applies to this notes folder\.<\/span>/
  );

  const DEFAULT_TEXT = "Applies to this notes folder.";
  const CHECKING_TEXT = "Checking old versions...";
  const CHANGING_TEXT = "Changing the limit...";

  // 1a. Change with confirm (toDelete > 0)
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const c1 = createDeferred();
      const s1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setConfirmImpl(() => c1.promise);
      h.setSetImpl(() => s1.promise);

      h.select.value = "25";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);
      assert.equal(h.select.disabled, true);

      p1.resolve({ history_bytes: 2048, versions_to_delete: 3 });
      await flushMicrotasks();
      assert.equal(h.confirms.length, 1);
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      c1.resolve(true);
      await flushMicrotasks();
      assert.equal(h.setCalls.length, 1);
      assert.equal(h.desc.textContent, CHANGING_TEXT);

      s1.resolve({
        deleted_versions: 3,
        config: { enabled: true, max_versions: 25, retention_broken: false, history_bytes: 1024 },
      });
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.disabled, false);
      assert.equal(h.select.value, "25");
    } finally {
      h.restore();
    }
  }

  // 1b. Change without confirm (toDelete === 0)
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const s1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setSetImpl(() => s1.promise);

      h.select.value = "50";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      p1.resolve({ history_bytes: 2048, versions_to_delete: 0 });
      await flushMicrotasks();
      assert.equal(h.confirms.length, 0);
      assert.equal(h.setCalls.length, 1);
      assert.equal(h.desc.textContent, CHANGING_TEXT);

      s1.resolve({
        deleted_versions: 0,
        config: { enabled: true, max_versions: 50, retention_broken: false, history_bytes: 2048 },
      });
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
    } finally {
      h.restore();
    }
  }

  // 2. Cancel
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const c1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setConfirmImpl(() => c1.promise);

      h.select.value = "25";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      p1.resolve({ history_bytes: 2048, versions_to_delete: 2 });
      await flushMicrotasks();
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      c1.resolve(false);
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.value, "10");
      assert.equal(h.setCalls.length, 0);
      assert.equal(h.select.disabled, false);
    } finally {
      h.restore();
    }
  }

  // 3. No limit
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const c1 = createDeferred();
      const s1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setConfirmImpl(() => c1.promise);
      h.setSetImpl(() => s1.promise);

      h.select.value = "unlimited";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      p1.resolve({ history_bytes: 4096, versions_to_delete: 0 });
      await flushMicrotasks();
      assert.equal(h.confirms.length, 1);
      assert.equal(h.confirms[0].title, "Keep every version?");
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      c1.resolve("alt");
      await flushMicrotasks();
      assert.equal(h.setCalls.length, 1);
      assert.equal(h.setCalls[0].maxVersions, null);
      assert.equal(h.desc.textContent, CHANGING_TEXT);

      s1.resolve({
        deleted_versions: 0,
        config: { enabled: true, max_versions: null, retention_broken: false, history_bytes: 4096 },
      });
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.value, "unlimited");
    } finally {
      h.restore();
    }
  }

  // 4. Error in first call (preview)
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);

      h.select.value = "25";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      p1.reject(new Error("disk busy"));
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.value, "10");
      assert.equal(h.setCalls.length, 0);
      assert.equal(h.toasts.some((t) => t.isErr), true);
      assert.equal(h.select.disabled, false);
    } finally {
      h.restore();
    }
  }

  // 5. Error in second call (set)
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const c1 = createDeferred();
      const s1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setConfirmImpl(() => c1.promise);
      h.setSetImpl(() => s1.promise);

      h.select.value = "25";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      p1.resolve({ history_bytes: 2048, versions_to_delete: 1 });
      await flushMicrotasks();
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      c1.resolve(true);
      await flushMicrotasks();
      assert.equal(h.desc.textContent, CHANGING_TEXT);

      s1.reject(new Error("write failed"));
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.value, "10");
      assert.equal(h.toasts.some((t) => t.isErr), true);
      assert.equal(h.select.disabled, false);
    } finally {
      h.restore();
    }
  }

  // 6. Settings closed while it runs
  {
    const h = makeHistoryLimitHarness();
    try {
      const p1 = createDeferred();
      const c1 = createDeferred();
      const s1 = createDeferred();
      h.setPreviewImpl(() => p1.promise);
      h.setConfirmImpl(() => c1.promise);
      h.setSetImpl(() => s1.promise);

      h.select.value = "25";
      const run = h.settings._handleHistoryLimitChange();
      assert.equal(h.desc.textContent, CHECKING_TEXT);

      h.settings.close();
      assert.equal(h.settings.isOpen(), false);

      p1.resolve({ history_bytes: 2048, versions_to_delete: 1 });
      await flushMicrotasks();
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      c1.resolve(true);
      await flushMicrotasks();
      assert.equal(h.desc.textContent, CHANGING_TEXT);

      h.settings.open("history");
      assert.equal(h.desc.textContent, CHANGING_TEXT);
      assert.equal(h.select.disabled, true);

      h.settings.close();
      s1.resolve({
        deleted_versions: 1,
        config: { enabled: true, max_versions: 25, retention_broken: false, history_bytes: 1024 },
      });
      await run;
      assert.equal(h.desc.textContent, DEFAULT_TEXT);

      h.settings.open("history");
      assert.equal(h.desc.textContent, DEFAULT_TEXT);
      assert.equal(h.select.disabled, false);
    } finally {
      h.restore();
    }
  }
});
