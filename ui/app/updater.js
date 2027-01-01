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

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DOWNLOAD_PAGE_URL = "https://skillweaver.ai/download/";

export const UPDATE_MESSAGES = {
  upToDate: (ver) => `You have the newest version (${ver}).`,
  readyToInstall: (ver) => `Version ${ver} is ready to install.`,
  portableAvailable: (ver) => `Version ${ver} is available.`,
  mcpWarning:
    "AI tools that use Skillweaver will be disconnected. Start them again after the update.",
  conflictBlocked:
    "Skillweaver can't update yet, because this note has a conflict.",
  saveFailedBlocked:
    "Skillweaver can't update yet, because a note could not be saved.",
  checkFailed:
    "Could not check for updates. Try again later.",
  downloadFailed:
    "The update could not be downloaded. Your app was not changed.",
  updatedToast: (ver) => `Skillweaver was updated to ${ver}.`,
  checking: "Checking for updates...",
  downloading: (pct) =>
    Number.isFinite(pct) && pct >= 0
      ? `Downloading update... ${Math.min(100, Math.round(pct))}%`
      : "Downloading update...",
  installing: "Saving notes and installing update...",
};

/**
 * Coordinates automatic daily update checks, Settings > About status/progress UI,
 * and the safe 8-step update flow (conflict check, download, signature check, save,
 * AI tools warning, install, visible relaunch).
 */
export function createUpdateController({
  invoke,
  listen = async () => () => {},
  modal,
  closeGuard,
  hasConflict = () => false,
  getPrefs = () => ({ auto_check_updates: true, last_update_check_ms: 0 }),
  setPrefsPatch = () => {},
  persistPrefs = () => {},
  showToast = () => {},
  dotEl = null,
  now = () => Date.now(),
  isDocumentHidden = () => (typeof document !== "undefined" ? Boolean(document.hidden) : false),
  addVisibilityListener = (fn) => {
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", fn);
      return () => document.removeEventListener?.("visibilitychange", fn);
    }
    return () => {};
  },
} = {}) {
  let state = {
    phase: "idle", // idle | checking | up_to_date | available | downloading | failed | blocked
    isInstalled: false,
    currentVersion: "1.7.1",
    latestVersion: null,
    releaseUrl: "",
    downloadUrl: DEFAULT_DOWNLOAD_PAGE_URL,
    hasActiveMcp: false,
    progressPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    statusText: "Check for newer versions of Skillweaver.",
    errorDetail: "",
    failedAction: null, // null | "check" | "install"
  };

  let initialized = false;
  let unlistenProgress = null;
  let removeVisListener = null;
  let listeners = new Set();
  let busy = false;

  function emit() {
    const snap = getSnapshot();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch {
        // Ignore subscriber failures
      }
    }
    syncDot();
  }

  function syncDot() {
    if (!dotEl) return;
    dotEl.hidden = state.phase !== "available" && state.phase !== "downloading";
  }

  function getSnapshot() {
    return { ...state };
  }

  function subscribe(fn) {
    listeners.add(fn);
    fn(getSnapshot());
    return () => listeners.delete(fn);
  }

  async function init() {
    if (initialized) return getSnapshot();
    initialized = true;
    try {
      const env = await invoke?.("get_update_environment");
      if (env) {
        state.isInstalled = Boolean(env.is_installed);
        if (env.current_version) state.currentVersion = String(env.current_version);
        state.hasActiveMcp = Boolean(env.has_active_mcp);
        if (env.just_updated_to) {
          showToast(UPDATE_MESSAGES.updatedToast(String(env.just_updated_to)));
        }
      }
    } catch {
      // Leave defaults in non-desktop environments
    }

    try {
      unlistenProgress = await listen("updater:download-progress", (event) => {
        const p = event?.payload || {};
        state.downloadedBytes = Number(p.downloaded) || 0;
        state.totalBytes = p.total == null ? null : Number(p.total);
        state.progressPercent =
          p.percent == null || !Number.isFinite(Number(p.percent))
            ? state.totalBytes > 0
              ? Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100))
              : null
            : Math.min(100, Math.max(0, Math.round(Number(p.percent))));
        if (state.phase === "downloading") {
          state.statusText = UPDATE_MESSAGES.downloading(state.progressPercent);
          emit();
        }
      });
    } catch {
      unlistenProgress = null;
    }

    emit();
    return getSnapshot();
  }

  async function openUrl(url) {
    const target = String(url || "").trim();
    if (!target) return;
    try {
      await invoke?.("open_external_url", { url: target });
    } catch {
      showToast("Could not open page. Try again later.", true);
    }
  }

  async function checkForUpdates({ manual = false } = {}) {
    if (busy || state.phase === "downloading") return getSnapshot();
    busy = true;
    if (manual) {
      state.phase = "checking";
      state.statusText = UPDATE_MESSAGES.checking;
      state.errorDetail = "";
      state.failedAction = null;
      emit();
    }
    try {
      const res = await invoke?.("check_for_updates");
      const curVer = String(res?.current_version || state.currentVersion || "1.7.1");
      const latestVer = String(res?.latest_version || curVer);
      state.currentVersion = curVer;
      state.isInstalled = Boolean(res?.is_installed ?? state.isInstalled);
      state.latestVersion = latestVer;
      state.releaseUrl = String(res?.release_url || "");
      state.downloadUrl = String(res?.download_url || DEFAULT_DOWNLOAD_PAGE_URL);
      state.hasActiveMcp = Boolean(res?.has_active_mcp);
      state.errorDetail = "";
      state.failedAction = null;
      state.progressPercent = null;

      setPrefsPatch({ last_update_check_ms: Number(now()) });
      persistPrefs();

      if (res?.update_available) {
        state.phase = "available";
        state.statusText = state.isInstalled
          ? UPDATE_MESSAGES.readyToInstall(latestVer)
          : UPDATE_MESSAGES.portableAvailable(latestVer);
      } else {
        state.phase = "up_to_date";
        state.statusText = UPDATE_MESSAGES.upToDate(curVer);
      }
      emit();
      return getSnapshot();
    } catch (err) {
      state.errorDetail = String(err?.message || err || "");
      if (manual) {
        state.phase = "failed";
        state.failedAction = "check";
        state.statusText = UPDATE_MESSAGES.checkFailed;
        emit();
      }
      return getSnapshot();
    } finally {
      busy = false;
    }
  }

  async function maybeRunDailyCheck() {
    const prefs = getPrefs() || {};
    if (prefs.auto_check_updates === false) {
      return false;
    }
    if (isDocumentHidden()) {
      if (!removeVisListener) {
        removeVisListener = addVisibilityListener(() => {
          if (!isDocumentHidden()) {
            const detach = removeVisListener;
            removeVisListener = null;
            detach?.();
            maybeRunDailyCheck();
          }
        });
      }
      return false;
    }
    const lastMs = Number(prefs.last_update_check_ms) || 0;
    const curMs = Number(now());
    if (lastMs > 0 && curMs - lastMs < UPDATE_CHECK_INTERVAL_MS) {
      return false;
    }
    await checkForUpdates({ manual: false });
    return true;
  }

  async function startInstallFlow() {
    if (busy || state.phase === "downloading") return false;
    if (!state.isInstalled) {
      await openUrl(state.downloadUrl || DEFAULT_DOWNLOAD_PAGE_URL);
      return false;
    }

    busy = true;
    try {
      // Step 2: Refuse immediately if a note conflict is already open.
      if (hasConflict?.()) {
        state.phase = "blocked";
        state.failedAction = "install";
        state.statusText = UPDATE_MESSAGES.conflictBlocked;
        emit();
        return false;
      }

      // Step 3 & 4: Download update with progress and verify signature in Rust.
      state.phase = "downloading";
      state.failedAction = null;
      state.progressPercent = 0;
      state.downloadedBytes = 0;
      state.totalBytes = null;
      state.statusText = UPDATE_MESSAGES.downloading(0);
      emit();

      try {
        await invoke?.("updater_download_update");
      } catch (err) {
        state.phase = "failed";
        state.failedAction = "install";
        state.progressPercent = null;
        state.errorDetail = String(err?.message || err || "");
        state.statusText = UPDATE_MESSAGES.downloadFailed;
        emit();
        return false;
      }

      // Step 5: Save everything again (user may have typed while downloading).
      state.statusText = UPDATE_MESSAGES.installing;
      emit();
      if (closeGuard?.prepareForUpdate) {
        const prep = await closeGuard.prepareForUpdate();
        if (!prep?.ok) {
          state.phase = "blocked";
          state.failedAction = "install";
          state.progressPercent = null;
          state.statusText =
            prep?.reason === "conflict"
              ? UPDATE_MESSAGES.conflictBlocked
              : UPDATE_MESSAGES.saveFailedBlocked;
          emit();
          return false;
        }
      }

      // Step 6: Warn before installing if any AI tool (--mcp) is connected.
      let mcpRunning = false;
      try {
        mcpRunning = Boolean(await invoke?.("updater_has_active_mcp"));
      } catch {
        mcpRunning = false;
      }
      state.hasActiveMcp = mcpRunning;
      if (mcpRunning && typeof modal?.confirm === "function") {
        const ok = await modal.confirm({
          title: "AI tools connected",
          description: UPDATE_MESSAGES.mcpWarning,
          confirmLabel: "Update and restart",
          cancelLabel: "Cancel",
          danger: false,
        });
        if (!ok) {
          state.phase = "available";
          state.progressPercent = null;
          state.statusText = UPDATE_MESSAGES.readyToInstall(state.latestVersion || "");
          emit();
          return false;
        }
        // Re-check saves once more if user edited while the confirmation was open.
        if (closeGuard?.prepareForUpdate) {
          const rePrep = await closeGuard.prepareForUpdate();
          if (!rePrep?.ok) {
            state.phase = "blocked";
            state.failedAction = "install";
            state.progressPercent = null;
            state.statusText =
              rePrep?.reason === "conflict"
                ? UPDATE_MESSAGES.conflictBlocked
                : UPDATE_MESSAGES.saveFailedBlocked;
            emit();
            return false;
          }
        }
      }

      // Step 7: Allow exit and launch the verified installer.
      closeGuard?.allowUpdateExit?.();
      try {
        await invoke?.("updater_install_downloaded_update");
        return true;
      } catch (err) {
        closeGuard?.disallowUpdateExit?.();
        state.phase = "failed";
        state.failedAction = "install";
        state.progressPercent = null;
        state.errorDetail = String(err?.message || err || "");
        state.statusText = UPDATE_MESSAGES.downloadFailed;
        emit();
        return false;
      }
    } finally {
      busy = false;
    }
  }

  function destroy() {
    if (typeof unlistenProgress === "function") {
      try {
        unlistenProgress();
      } catch {
        // Ignore cleanup failure
      }
      unlistenProgress = null;
    }
    if (typeof removeVisListener === "function") {
      removeVisListener();
      removeVisListener = null;
    }
    listeners.clear();
  }

  return {
    init,
    getSnapshot,
    subscribe,
    checkForUpdates,
    maybeRunDailyCheck,
    startInstallFlow,
    openWhatsNew: () => openUrl(state.releaseUrl || state.downloadUrl),
    openDownloadPage: () => openUrl(state.downloadUrl || DEFAULT_DOWNLOAD_PAGE_URL),
    destroy,
  };
}
