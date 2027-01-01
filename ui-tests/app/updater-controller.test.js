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
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_MESSAGES,
  createUpdateController,
} from "../../ui/app/updater.js";

test("Updater: up-to-date message matches exact wording", async () => {
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      if (cmd === "get_update_environment") {
        return { is_installed: true, current_version: "1.7.1", just_updated_to: null, has_active_mcp: false };
      }
      if (cmd === "check_for_updates") {
        return { update_available: false, current_version: "1.7.1", latest_version: "1.7.1", is_installed: true };
      }
      return null;
    },
  });
  await ctrl.init();
  const snap = await ctrl.checkForUpdates({ manual: true });
  assert.equal(snap.phase, "up_to_date");
  assert.equal(snap.statusText, UPDATE_MESSAGES.upToDate("1.7.1"));
});

test("Updater: once-after-update toast fires once on init", async () => {
  const toasts = [];
  const ctrl = createUpdateController({
    invoke: async () => ({
      is_installed: true,
      current_version: "1.7.2",
      just_updated_to: "1.7.2",
      has_active_mcp: false,
    }),
    showToast: (msg) => toasts.push(msg),
  });
  await ctrl.init();
  assert.deepEqual(toasts, ["Skillweaver was updated to 1.7.2."]);
});

test("Updater: daily check switch OFF makes zero network checks over simulated 3 days", async () => {
  let checks = 0;
  let clock = 1_000_000;
  const prefs = { auto_check_updates: false, last_update_check_ms: 0 };
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      if (cmd === "check_for_updates") checks += 1;
      return { update_available: false, current_version: "1.7.1", latest_version: "1.7.1" };
    },
    getPrefs: () => prefs,
    setPrefsPatch: (p) => Object.assign(prefs, p),
    now: () => clock,
    isDocumentHidden: () => false,
  });

  for (let day = 0; day < 4; day += 1) {
    clock += UPDATE_CHECK_INTERVAL_MS;
    assert.equal(await ctrl.maybeRunDailyCheck(), false);
  }
  assert.equal(checks, 0);
});

test("Updater: daily check waits until window is visible, runs once per 24h, sets dot without popup", async () => {
  let checks = 0;
  let hidden = true;
  let visCb = null;
  let clock = 10_000;
  const toasts = [];
  const dotEl = { hidden: true };
  const prefs = { auto_check_updates: true, last_update_check_ms: 0 };
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      if (cmd === "check_for_updates") {
        checks += 1;
        return { update_available: true, current_version: "1.7.1", latest_version: "1.7.2", is_installed: true };
      }
      return null;
    },
    getPrefs: () => prefs,
    setPrefsPatch: (p) => Object.assign(prefs, p),
    persistPrefs: () => {},
    showToast: (m) => toasts.push(m),
    dotEl,
    now: () => clock,
    isDocumentHidden: () => hidden,
    addVisibilityListener: (fn) => {
      visCb = fn;
      return () => { visCb = null; };
    },
  });

  assert.equal(await ctrl.maybeRunDailyCheck(), false);
  assert.equal(checks, 0);
  hidden = false;
  visCb?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(checks, 1);
  assert.equal(dotEl.hidden, false);
  assert.equal(toasts.length, 0, "No popup/toast should appear for an available update");

  // Second call within 24h must skip
  clock += UPDATE_CHECK_INTERVAL_MS - 1000;
  assert.equal(await ctrl.maybeRunDailyCheck(), false);
  assert.equal(checks, 1);

  // After 24h, checks again
  clock += 2000;
  assert.equal(await ctrl.maybeRunDailyCheck(), true);
  assert.equal(checks, 2);
});

test("Updater: 8-step install order checks conflict, downloads, saves, warns MCP, installs", async () => {
  const order = [];
  let allowExit = false;
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      order.push(`invoke:${cmd}`);
      if (cmd === "get_update_environment") {
        return { is_installed: true, current_version: "1.7.1", just_updated_to: null, has_active_mcp: true };
      }
      if (cmd === "check_for_updates") {
        return { update_available: true, current_version: "1.7.1", latest_version: "1.7.2", is_installed: true, has_active_mcp: true };
      }
      if (cmd === "updater_download_update") return { version: "1.7.2", bytes: 100 };
      if (cmd === "updater_has_active_mcp") return true;
      if (cmd === "updater_install_downloaded_update") return null;
      return null;
    },
    closeGuard: {
      prepareForUpdate: async () => {
        order.push("save");
        return { ok: true };
      },
      allowUpdateExit: () => {
        allowExit = true;
        order.push("allowExit");
      },
      disallowUpdateExit: () => {
        allowExit = false;
      },
    },
    modal: {
      confirm: async (opts) => {
        order.push(`confirm:${opts.description}`);
        return true;
      },
    },
  });

  await ctrl.init();
  await ctrl.checkForUpdates({ manual: true });
  order.length = 0;
  const ok = await ctrl.startInstallFlow();
  assert.equal(ok, true);
  assert.equal(allowExit, true);
  assert.deepEqual(order, [
    "invoke:updater_download_update",
    "save",
    "invoke:updater_has_active_mcp",
    `confirm:${UPDATE_MESSAGES.mcpWarning}`,
    "save",
    "allowExit",
    "invoke:updater_install_downloaded_update",
  ]);
});

test("Updater: blocks on conflict, save failure, and download failure with exact plain wording", async () => {
  // 1. Conflict before download
  {
    const ctrl = createUpdateController({
      invoke: async (cmd) => {
        if (cmd === "get_update_environment") return { is_installed: true, current_version: "1.7.1" };
        if (cmd === "updater_download_update") throw new Error("should not download");
        return null;
      },
      hasConflict: () => true,
    });
    await ctrl.init();
    assert.equal(await ctrl.startInstallFlow(), false);
    assert.equal(ctrl.getSnapshot().statusText, UPDATE_MESSAGES.conflictBlocked);
  }

  // 2. Download/signature failure
  {
    const ctrl = createUpdateController({
      invoke: async (cmd) => {
        if (cmd === "get_update_environment") return { is_installed: true, current_version: "1.7.1" };
        if (cmd === "updater_download_update") throw new Error("invalid signature");
        return null;
      },
    });
    await ctrl.init();
    assert.equal(await ctrl.startInstallFlow(), false);
    assert.equal(ctrl.getSnapshot().phase, "failed");
    assert.equal(ctrl.getSnapshot().statusText, UPDATE_MESSAGES.downloadFailed);
  }

  // 3. Save failure after download
  {
    let installed = false;
    const ctrl = createUpdateController({
      invoke: async (cmd) => {
        if (cmd === "get_update_environment") return { is_installed: true, current_version: "1.7.1" };
        if (cmd === "updater_download_update") return { version: "1.7.2", bytes: 12 };
        if (cmd === "updater_install_downloaded_update") installed = true;
        return null;
      },
      closeGuard: { prepareForUpdate: async () => ({ ok: false, reason: "save_failed" }) },
    });
    await ctrl.init();
    assert.equal(await ctrl.startInstallFlow(), false);
    assert.equal(installed, false);
    assert.equal(ctrl.getSnapshot().statusText, UPDATE_MESSAGES.saveFailedBlocked);
  }

  // 4. Portable never downloads or installs, only opens download page
  {
    const calls = [];
    const ctrl = createUpdateController({
      invoke: async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === "get_update_environment") return { is_installed: false, current_version: "1.7.1" };
        if (cmd === "check_for_updates") {
          return { update_available: true, current_version: "1.7.1", latest_version: "1.7.2", is_installed: false, download_url: "https://skillweaver.ai/download/" };
        }
        return null;
      },
    });
    await ctrl.init();
    const snap = await ctrl.checkForUpdates({ manual: true });
    assert.equal(snap.statusText, UPDATE_MESSAGES.portableAvailable("1.7.2"));
    assert.equal(await ctrl.startInstallFlow(), false);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["get_update_environment", "check_for_updates", "open_external_url"]
    );
  }
});

test("Updater: failed check shows plain message with no technical details and sets failedAction='check'", async () => {
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      if (cmd === "get_update_environment") return { is_installed: true, current_version: "1.7.1" };
      if (cmd === "check_for_updates") {
        throw new Error("HTTP 404 https://skillweaver.ai/latest.json: manifest parse failed windows-x86_64");
      }
      return null;
    },
  });
  await ctrl.init();
  const snap = await ctrl.checkForUpdates({ manual: true });
  assert.equal(snap.phase, "failed");
  assert.equal(snap.failedAction, "check");
  assert.equal(snap.statusText, "Could not check for updates. Try again later.");
  assert.doesNotMatch(snap.statusText, /404|HTTP|https:|windows|manifest/i);
});

test("Updater: failed download sets failedAction='install'", async () => {
  const ctrl = createUpdateController({
    invoke: async (cmd) => {
      if (cmd === "get_update_environment") return { is_installed: true, current_version: "1.7.1" };
      if (cmd === "updater_download_update") throw new Error("network reset");
      return null;
    },
  });
  await ctrl.init();
  assert.equal(await ctrl.startInstallFlow(), false);
  const snap = ctrl.getSnapshot();
  assert.equal(snap.phase, "failed");
  assert.equal(snap.failedAction, "install");
  assert.equal(snap.statusText, UPDATE_MESSAGES.downloadFailed);
});
