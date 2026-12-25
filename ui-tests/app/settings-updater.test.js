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

test("F1: Settings has no install-and-restart path", () => {
  assert.equal(typeof SettingsModal.prototype._installUpdate, "undefined");
});

test("F1: update available opens the release page and installs nothing", async () => {
  const calls = [];
  const { modal, status, btn } = makeModal(async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "check_for_updates") {
      return {
        update_available: true,
        latest_version: "1.6.7",
        current_version: "1.6.6",
        release_url: "https://github.com/KrXhian/skillweaver/releases/tag/v1.6.7",
      };
    }
    return null;
  });
  await modal._checkForUpdates();
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["check_for_updates", "open_external_url"]
  );
  assert.equal(calls[1][1].url, "https://github.com/KrXhian/skillweaver/releases/tag/v1.6.7");
  assert.match(status.textContent, /Update available: v1\.6\.7/);
  assert.equal(btn.disabled, false);
});

test("F1: up to date does not open a page", async () => {
  const calls = [];
  const { modal, status } = makeModal(async (cmd) => {
    calls.push(cmd);
    return { update_available: false, current_version: "1.6.6", latest_version: "1.6.6" };
  });
  await modal._checkForUpdates();
  assert.deepEqual(calls, ["check_for_updates"]);
  assert.match(status.textContent, /up to date/);
});
