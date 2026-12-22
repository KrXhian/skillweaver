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

export const THEME_STOPS = ["morning", "afternoon", "night"];
export const THEME_LABELS = ["Morning", "Afternoon", "Night"];

/**
 * Normalizes persisted or legacy theme names into one of the 3 Time-of-Day Pond themes.
 */
export function normalizeTheme(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  if (key === "morning" || key === "light") return "morning";
  if (key === "afternoon") return "afternoon";
  if (key === "night" || key === "dark") return "night";
  return "morning";
}

/**
 * Maps a theme name to its 3-stop pill slider index (0 = Morning, 1 = Afternoon, 2 = Night).
 */
export function themeToStopIndex(theme) {
  const norm = normalizeTheme(theme);
  const idx = THEME_STOPS.indexOf(norm);
  return idx >= 0 ? idx : 0;
}

/**
 * Returns true for light-surface themes (Morning, Afternoon) and false for Night.
 */
export function isLightTheme(theme) {
  return normalizeTheme(theme) !== "night";
}

/**
 * Returns the initial/native window background color matching the active Time-of-Day sky.
 */
export function themeWindowBgColor(theme) {
  const norm = normalizeTheme(theme);
  if (norm === "afternoon") return "#f2c9a2";
  if (norm === "night") return "#111b2b";
  return "#7eaec0";
}

/**
 * Aesthetic 3-stop Time-of-Day pill slider controller (click, drag, labels, and keyboard).
 */
export class TimeOfDaySliderController {
  constructor({ sliderEl, fillEl, thumbEl, dotEls, labelEls }, { onChange } = {}) {
    this.sliderEl = sliderEl;
    this.fillEl = fillEl;
    this.thumbEl = thumbEl;
    this.dotEls = Array.from(dotEls || []);
    this.labelEls = Array.from(labelEls || []);
    this.onChange = onChange || (() => {});
    this.currentStop = 0;
    this.dragging = false;
    this.resizeObserver = null;

    if (!this.sliderEl) return;

    this.sliderEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.sliderEl.classList.add("is-dragging");
      try {
        this.sliderEl.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore if pointer capture is unavailable
      }
      const { raw, stop } = this._stopFromClientX(e.clientX);
      if (stop !== this.currentStop) {
        this._commitStop(stop, true);
      }
      this._position(stop, raw);
    });

    this.sliderEl.addEventListener("pointermove", (e) => {
      if (!this.dragging) return;
      const { raw, stop } = this._stopFromClientX(e.clientX);
      if (stop !== this.currentStop) {
        this._commitStop(stop, true);
      }
      this._position(stop, raw);
    });

    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.sliderEl.classList.remove("is-dragging");
      this._position(this.currentStop);
    };

    this.sliderEl.addEventListener("pointerup", endDrag);
    this.sliderEl.addEventListener("pointercancel", endDrag);

    this.sliderEl.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowUp") {
        e.preventDefault();
        this._commitStop(this.currentStop + 1, true);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
        e.preventDefault();
        this._commitStop(this.currentStop - 1, true);
      } else if (e.key === "Home") {
        e.preventDefault();
        this._commitStop(0, true);
      } else if (e.key === "End") {
        e.preventDefault();
        this._commitStop(2, true);
      }
    });

    this.labelEls.forEach((lbl) => {
      lbl.addEventListener("click", () => {
        const stop = Number(lbl.dataset.todLabel);
        if (Number.isFinite(stop)) {
          this._commitStop(stop, true);
        }
      });
    });
  }

  _stopFromClientX(clientX) {
    const rect = this.sliderEl.getBoundingClientRect();
    const pad = 14;
    const usable = Math.max(1, rect.width - pad * 2);
    const raw = Math.max(0, Math.min(1, (clientX - rect.left - pad) / usable));
    return { raw, stop: Math.round(raw * 2) };
  }

  _position(stopIdx, fractionOverride = null) {
    if (!this.sliderEl || !this.fillEl || !this.thumbEl) return;
    if (fractionOverride !== null) {
      const frac = Math.max(0, Math.min(1, fractionOverride));
      this.thumbEl.style.left = `calc(14px + (100% - 28px) * ${frac})`;
      this.fillEl.style.width = `calc(28px + (100% - 28px) * ${frac})`;
      return;
    }
    if (stopIdx <= 0) {
      this.thumbEl.style.left = "14px";
      this.fillEl.style.width = "28px";
    } else if (stopIdx === 1) {
      this.thumbEl.style.left = "50%";
      this.fillEl.style.width = "calc(50% + 14px)";
    } else {
      this.thumbEl.style.left = "calc(100% - 14px)";
      this.fillEl.style.width = "100%";
    }
  }

  _commitStop(stopIdx, emit) {
    const clamped = Math.max(0, Math.min(2, Math.round(stopIdx)));
    this.currentStop = clamped;
    this._syncVisuals();
    if (emit) {
      this.onChange(THEME_STOPS[clamped]);
    }
  }

  _syncVisuals() {
    if (!this.sliderEl) return;
    this.sliderEl.setAttribute("aria-valuenow", String(this.currentStop));
    this.sliderEl.setAttribute("aria-valuetext", THEME_LABELS[this.currentStop]);
    this.dotEls.forEach((dot, i) => {
      dot.classList.toggle("is-filled", i < this.currentStop);
    });
    this.labelEls.forEach((lbl, i) => {
      lbl.classList.toggle("is-active", i === this.currentStop);
    });
    this._position(this.currentStop);
  }

  setTheme(theme) {
    const nextStop = themeToStopIndex(theme);
    this.currentStop = nextStop;
    this._syncVisuals();
  }

  refreshLayout() {
    if (!this.dragging) {
      this._position(this.currentStop);
    }
  }
}
