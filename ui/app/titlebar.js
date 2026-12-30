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

const MAXIMIZE_ICON_SVG =
  '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>';
const RESTORE_ICON_SVG =
  '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.5h5.5V7" fill="none" stroke="currentColor" stroke-width="1.05"/><rect x="1.5" y="3" width="5.5" height="5.5" fill="none" stroke="currentColor" stroke-width="1.05"/></svg>';

/**
 * Custom frameless titlebar window controls, drag/double-click maximize, and ••• Page Menu popover.
 */
export class TitlebarController {
  constructor(
    {
      titlebarEl,
      winMinBtn,
      winMaxBtn,
      winCloseBtn,
      pageMenuBtn,
      pageMenuEl,
      readModeSwitch = null,
      formatBarSwitch,
      wideWidthSwitch,
      performanceModeSwitch,
      collapseAllBtn,
      expandAllBtn,
      rawModeBtn,
      terminalBtn,
    },
    {
      onToggleReadMode,
      onToggleFormatBar,
      onToggleWideWidth,
      onTogglePerformanceMode,
      onCollapseAll,
      onExpandAll,
      onToggleRaw,
      onToggleTerminal,
      onRequestClose,
    } = {}
  ) {
    this.titlebarEl = titlebarEl;
    this.winMaxBtn = winMaxBtn;
    this.pageMenuBtn = pageMenuBtn;
    this.pageMenuEl = pageMenuEl;
    this.readModeSwitch = readModeSwitch;
    this.formatBarSwitch = formatBarSwitch;
    this.wideWidthSwitch = wideWidthSwitch;
    this.performanceModeSwitch = performanceModeSwitch;
    this.collapseAllBtn = collapseAllBtn;
    this.expandAllBtn = expandAllBtn;
    this.rawModeBtn = rawModeBtn;
    this.terminalBtn = terminalBtn;

    this._onToggleReadMode = onToggleReadMode || (() => {});
    this._onToggleFormatBar = onToggleFormatBar || (() => {});
    this._onToggleWideWidth = onToggleWideWidth || (() => {});
    this._onTogglePerformanceMode = onTogglePerformanceMode || (() => {});
    this._onCollapseAll = onCollapseAll || (() => {});
    this._onExpandAll = onExpandAll || (() => {});
    this._onToggleRaw = onToggleRaw || (() => {});
    this._onToggleTerminal = onToggleTerminal || (() => {});
    this._onRequestClose = onRequestClose || null;

    const getAppWindow = () => {
      try {
        return window.__TAURI__?.window?.getCurrentWindow?.() || null;
      } catch {
        return null;
      }
    };

    const syncMaxIcon = async () => {
      if (!this.winMaxBtn) return;
      const win = getAppWindow();
      if (!win || typeof win.isMaximized !== "function") return;
      try {
        const maximized =
          (await win.isMaximized()) ||
          (typeof win.isFullscreen === "function"
            ? await win.isFullscreen().catch(() => false)
            : false);
        this.winMaxBtn.innerHTML = maximized ? RESTORE_ICON_SVG : MAXIMIZE_ICON_SVG;
        this.winMaxBtn.title = maximized ? "Restore" : "Maximize";
        this.winMaxBtn.setAttribute("aria-label", maximized ? "Restore" : "Maximize");
      } catch {
        // Ignore window state query failures
      }
    };

    this._getAppWindow = getAppWindow;
    this._syncMaxIcon = syncMaxIcon;

    const toggleMaximizeOrExitFullscreen = async () => {
      const win = getAppWindow();
      if (!win) return;
      try {
        if (typeof win.isFullscreen === "function" && (await win.isFullscreen())) {
          await win.setFullscreen?.(false);
        } else {
          await win.toggleMaximize?.();
        }
      } catch {
        // Ignore window state transition failures
      }
      await syncMaxIcon();
    };

    // Custom drag region and double-click maximize (without data-tauri-drag-region to avoid double-fire).
    this.titlebarEl?.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (
        e.target.closest?.(
          "button, input, textarea, select, a, .popover, .breadcrumb-link, [data-no-drag]"
        )
      ) {
        return;
      }
      const win = getAppWindow();
      if (!win) return;
      if (e.detail === 2) {
        e.preventDefault();
        toggleMaximizeOrExitFullscreen();
      } else {
        const clearDragging = () => {
          this.titlebarEl?.classList.remove("is-dragging");
        };
        this.titlebarEl?.classList.add("is-dragging");
        window.addEventListener("mouseup", clearDragging, { once: true });
        window.addEventListener("pointerup", clearDragging, { once: true });
        window.addEventListener("blur", clearDragging, { once: true });
        Promise.resolve(win.startDragging?.())
          .catch(() => {})
          .finally(() => {
            // Native drag swallows mouseup on some platforms; keep class clear safe.
            setTimeout(clearDragging, 160);
          });
      }
    });

    winMinBtn?.addEventListener("click", () => {
      getAppWindow()?.minimize?.().catch(() => {});
    });
    winMaxBtn?.addEventListener("click", () => {
      toggleMaximizeOrExitFullscreen();
    });
    winCloseBtn?.addEventListener("click", () => {
      const win = getAppWindow();
      if (win?.close) {
        win.close().catch(() => {
          this._onRequestClose?.();
        });
      } else {
        this._onRequestClose?.();
      }
    });

    let resizeSyncTimer = null;
    window.addEventListener("resize", () => {
      if (resizeSyncTimer !== null) clearTimeout(resizeSyncTimer);
      resizeSyncTimer = setTimeout(() => {
        resizeSyncTimer = null;
        syncMaxIcon();
      }, 120);
    });
    setTimeout(() => syncMaxIcon(), 450);

    // ••• Page Menu popover
    this.pageMenuBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = this.pageMenuEl?.hidden !== false;
      this.setPageMenuOpen(willOpen);
    });

    document.addEventListener("click", (e) => {
      if (!this.isPageMenuOpen()) return;
      if (
        !this.pageMenuEl?.contains(e.target) &&
        !this.pageMenuBtn?.contains(e.target)
      ) {
        this.closePageMenu();
      }
    });

    this.readModeSwitch?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._onToggleReadMode();
    });

    this.formatBarSwitch?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._onToggleFormatBar();
    });

    this.wideWidthSwitch?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._onToggleWideWidth();
    });

    this.performanceModeSwitch?.addEventListener("click", (e) => {
      e.stopPropagation();
      this._onTogglePerformanceMode();
    });

    this.collapseAllBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.collapseAllBtn.disabled) return;
      this.closePageMenu();
      this._onCollapseAll();
    });

    this.expandAllBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.expandAllBtn.disabled) return;
      this.closePageMenu();
      this._onExpandAll();
    });

    this.rawModeBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.rawModeBtn.disabled) return;
      this.closePageMenu();
      this._onToggleRaw();
    });

    this.terminalBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closePageMenu();
      this._onToggleTerminal();
    });
  }

  isPageMenuOpen() {
    return Boolean(this.pageMenuEl && !this.pageMenuEl.hidden);
  }

  setPageMenuOpen(open) {
    if (!this.pageMenuEl || !this.pageMenuBtn) return;
    const next = Boolean(open);
    this.pageMenuEl.hidden = !next;
    this.pageMenuBtn.setAttribute("aria-expanded", String(next));
    this.pageMenuBtn.classList.toggle("active", next);
  }

  closePageMenu() {
    this.setPageMenuOpen(false);
  }

  async toggleFullscreen() {
    const win = this._getAppWindow?.();
    if (
      win &&
      typeof win.isFullscreen === "function" &&
      typeof win.setFullscreen === "function"
    ) {
      try {
        const next = !(await win.isFullscreen());
        await win.setFullscreen(next);
        await this._syncMaxIcon?.();
        return next;
      } catch {
        return null;
      }
    }
    if (typeof document !== "undefined") {
      try {
        if (document.fullscreenElement) {
          await document.exitFullscreen?.();
          return false;
        }
        await document.documentElement?.requestFullscreen?.();
        return true;
      } catch {
        return null;
      }
    }
    return null;
  }

  _setSwitchState(el, checked) {
    if (!el) return;
    const on = Boolean(checked);
    el.setAttribute("aria-checked", String(on));
    const track = el.querySelector(".sw-switch");
    if (track) track.classList.toggle("is-on", on);
  }

  syncPageMenu({
    hasFile = false,
    rawMode = false,
    readMode = false,
    showFullGraph = false,
    showFolder = false,
    formatBarVisible = true,
    wideWidth = false,
    performanceMode = false,
    terminalOpen = false,
  } = {}) {
    const canBlockEdit = hasFile && !rawMode && !showFullGraph && !showFolder;
    const canToggleRaw = hasFile && !showFullGraph && !showFolder;

    this._setSwitchState(this.readModeSwitch, readMode);

    this._setSwitchState(this.formatBarSwitch, formatBarVisible);
    if (this.formatBarSwitch) this.formatBarSwitch.disabled = !canBlockEdit || Boolean(readMode);

    this._setSwitchState(this.wideWidthSwitch, wideWidth);
    if (this.wideWidthSwitch) this.wideWidthSwitch.disabled = !canBlockEdit;

    this._setSwitchState(this.performanceModeSwitch, performanceMode);

    if (this.collapseAllBtn) this.collapseAllBtn.disabled = !canBlockEdit;
    if (this.expandAllBtn) this.expandAllBtn.disabled = !canBlockEdit;

    if (this.rawModeBtn) {
      this.rawModeBtn.disabled = !canToggleRaw;
      this.rawModeBtn.classList.toggle("is-checked", Boolean(rawMode && canToggleRaw));
      const check = this.rawModeBtn.querySelector(".page-menu-check");
      if (check) check.textContent = rawMode && canToggleRaw ? "✓" : "";
    }

    if (this.terminalBtn) {
      this.terminalBtn.classList.toggle("is-checked", Boolean(terminalOpen));
      const check = this.terminalBtn.querySelector(".page-menu-check");
      if (check) check.textContent = terminalOpen ? "✓" : "";
    }
  }
}
