import test from "node:test";
import assert from "node:assert/strict";
import { SettingsModal } from "../../ui/app/settings.js";

function makeModal(invokeImpl) {
  const status = { textContent: "" };
  const btn = { disabled: false };
  const modal = Object.create(SettingsModal.prototype);
  modal.invoke = invokeImpl;
  modal.checkUpdatesBtn = btn;
  modal.updateStatusEl = status;
  return { modal, status, btn };
}

test("SettingsModal keeps no direct _installUpdate method", () => {
  assert.equal(typeof SettingsModal.prototype._installUpdate, "undefined");
});

test("portable update available opens the download page and installs nothing", async () => {
  const calls = [];
  const { modal, status, btn } = makeModal(async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "check_for_updates") {
      return {
        update_available: true,
        is_installed: false,
        latest_version: "1.7.2",
        current_version: "1.7.1",
        download_url: "https://skillweaver.ai/download/",
        release_url: "https://github.com/KrXhian/skillweaver/releases/tag/v1.7.2",
      };
    }
    return null;
  });
  await modal._checkForUpdates();
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["check_for_updates", "open_external_url"]
  );
  assert.equal(calls[1][1].url, "https://skillweaver.ai/download/");
  assert.equal(status.textContent, "Version 1.7.2 is available.");
  assert.equal(btn.disabled, false);
});

test("installed update available shows ready-to-install message without auto-opening a page", async () => {
  const calls = [];
  const { modal, status, btn } = makeModal(async (cmd, args) => {
    calls.push([cmd, args]);
    return {
      update_available: true,
      is_installed: true,
      latest_version: "1.7.2",
      current_version: "1.7.1",
      release_url: "https://github.com/KrXhian/skillweaver/releases/tag/v1.7.2",
    };
  });
  await modal._checkForUpdates();
  assert.deepEqual(calls.map((c) => c[0]), ["check_for_updates"]);
  assert.equal(status.textContent, "Version 1.7.2 is ready to install.");
  assert.equal(btn.disabled, false);
});

test("up to date shows exact newest-version wording and opens no page", async () => {
  const calls = [];
  const { modal, status } = makeModal(async (cmd) => {
    calls.push(cmd);
    return { update_available: false, current_version: "1.7.1", latest_version: "1.7.1" };
  });
  await modal._checkForUpdates();
  assert.deepEqual(calls, ["check_for_updates"]);
  assert.equal(status.textContent, "You have the newest version (1.7.1).");
});

test("fallback _checkForUpdates error shows plain check-failed wording", async () => {
  const { modal, status, btn } = makeModal(async () => {
    throw new Error("HTTP 404 not found");
  });
  await modal._checkForUpdates();
  assert.equal(status.textContent, "Could not check for updates. Try again later.");
  assert.equal(btn.disabled, false);
});

test("N4: Try again button retries check after failed check and install after failed download", () => {
  function makeActionsEl() {
    let html = "";
    const btns = [];
    return {
      hidden: true,
      get innerHTML() {
        return html;
      },
      set innerHTML(v) {
        html = String(v);
        btns.length = 0;
        for (const m of html.matchAll(/data-update-act="([^"]+)"/g)) {
          const listeners = [];
          btns.push({
            dataset: { updateAct: m[1] },
            addEventListener: (ev, fn) => {
              if (ev === "click") listeners.push(fn);
            },
            click: () => listeners.forEach((fn) => fn()),
          });
        }
      },
      querySelectorAll: () => btns,
      getButtons: () => btns,
    };
  }

  let checkCalls = 0;
  let installCalls = 0;
  const actionsEl = makeActionsEl();
  const modal = Object.create(SettingsModal.prototype);
  modal.updateActionsEl = actionsEl;
  modal.updateStatusEl = { textContent: "" };
  modal.updateController = {
    checkForUpdates: (opts) => {
      assert.deepEqual(opts, { manual: true });
      checkCalls += 1;
    },
    startInstallFlow: () => {
      installCalls += 1;
    },
    openDownloadPage: () => {},
  };

  modal._renderUpdateState({
    phase: "failed",
    failedAction: "check",
    isInstalled: true,
    statusText: "Could not check for updates. Try again later.",
  });
  const checkRetryBtn = actionsEl.getButtons()[0];
  assert.equal(checkRetryBtn.dataset.updateAct, "check");
  checkRetryBtn.click();
  assert.equal(checkCalls, 1);
  assert.equal(installCalls, 0);

  modal._renderUpdateState({
    phase: "failed",
    failedAction: "install",
    isInstalled: true,
    statusText: "The update could not be downloaded. Your app was not changed.",
  });
  const installRetryBtn = actionsEl.getButtons()[0];
  assert.equal(installRetryBtn.dataset.updateAct, "install");
  installRetryBtn.click();
  assert.equal(checkCalls, 1);
  assert.equal(installCalls, 1);
});
