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

const IDLE_PAUSE_MS = 4000;
const ACTIVITY_THROTTLE_MS = 1000;

/**
 * Controls the bottom-right Frobbly circular floating action button and its periodic eye blink.
 * Strictly pauses all timers when hidden, blurred, inactive (>4s), or when prefers-reduced-motion
 * is active so the idle CPU/GPU budget remains at baseline.
 */
export class FrobblyFabController {
  constructor({ wrapEl, btnEl, frogSvgEl }, { onActivate, shouldHide, isPerformanceMode, onVisibilityChange } = {}) {
    this.wrapEl = wrapEl;
    this.btnEl = btnEl;
    this.frogSvgEl = frogSvgEl;
    this.onActivate = onActivate || (() => {});
    this.shouldHide = shouldHide || (() => false);
    this.isPerformanceMode = isPerformanceMode || (() => false);
    this.onVisibilityChange = onVisibilityChange || null;

    this._blinkTimer = null;
    this._subTimers = new Set();
    this._windowFocused = typeof document !== "undefined" ? document.hasFocus() : true;
    this._lastActivityAt = Date.now();
    this._wakeBound = false;
    this._reduceMotionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this._reduceMotion = Boolean(this._reduceMotionQuery?.matches);

    this._onWake = () => {
      this._unbindWake();
      this._lastActivityAt = Date.now();
      this._syncBlinkState();
    };

    this._onActivity = () => {
      const now = Date.now();
      if (now - this._lastActivityAt < ACTIVITY_THROTTLE_MS) return;
      this._lastActivityAt = now;
      if (this._blinkTimer === null) {
        this._syncBlinkState();
      }
    };

    this.btnEl?.addEventListener("click", () => this.onActivate());

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => this._syncBlinkState());
      document.addEventListener("pointerdown", this._onActivity, { passive: true });
      document.addEventListener("keydown", this._onActivity, { passive: true });
      document.addEventListener("wheel", this._onActivity, { passive: true });
      document.addEventListener("pointermove", this._onActivity, { passive: true });
    }

    if (typeof window !== "undefined") {
      window.addEventListener("focus", () => {
        this._windowFocused = true;
        this._lastActivityAt = Date.now();
        this._syncBlinkState();
      });
      window.addEventListener("blur", () => {
        this._windowFocused = false;
        this._stopBlinking();
      });
    }

    if (this._reduceMotionQuery) {
      const onMotionChange = (e) => {
        this._reduceMotion = Boolean(e.matches);
        this._syncBlinkState();
      };
      if (typeof this._reduceMotionQuery.addEventListener === "function") {
        this._reduceMotionQuery.addEventListener("change", onMotionChange);
      } else if (typeof this._reduceMotionQuery.addListener === "function") {
        this._reduceMotionQuery.addListener(onMotionChange);
      }
    }
  }

  _bindWake() {
    if (this._wakeBound || typeof document === "undefined") return;
    this._wakeBound = true;
    document.addEventListener("pointerdown", this._onWake, { once: true, passive: true });
    document.addEventListener("keydown", this._onWake, { once: true, passive: true });
    document.addEventListener("pointermove", this._onWake, { once: true, passive: true });
    document.addEventListener("wheel", this._onWake, { once: true, passive: true });
  }

  _unbindWake() {
    if (!this._wakeBound || typeof document === "undefined") return;
    this._wakeBound = false;
    document.removeEventListener("pointerdown", this._onWake);
    document.removeEventListener("keydown", this._onWake);
    document.removeEventListener("pointermove", this._onWake);
    document.removeEventListener("wheel", this._onWake);
  }

  _clearTimers() {
    if (this._blinkTimer !== null) {
      clearTimeout(this._blinkTimer);
      this._blinkTimer = null;
    }
    for (const id of this._subTimers) {
      clearTimeout(id);
    }
    this._subTimers.clear();
  }

  _stopBlinking() {
    this._clearTimers();
    this.frogSvgEl?.classList.remove("is-blinking");
  }

  _canBlink() {
    if (!this.wrapEl || !this.frogSvgEl) return false;
    if (this.wrapEl.hidden) return false;
    if (this.isPerformanceMode()) return false;
    if (this._reduceMotion) return false;
    if (typeof document !== "undefined" && document.hidden) return false;
    if (!this._windowFocused) return false;
    return true;
  }

  _scheduleSub(fn, delayMs) {
    const id = setTimeout(() => {
      this._subTimers.delete(id);
      fn();
    }, delayMs);
    this._subTimers.add(id);
  }

  _scheduleNextBlink() {
    if (!this._canBlink()) {
      this._stopBlinking();
      return;
    }
    if (Date.now() - this._lastActivityAt > IDLE_PAUSE_MS) {
      this._stopBlinking();
      this._bindWake();
      return;
    }
    this._clearTimers();
    this._blinkTimer = setTimeout(() => {
      this._blinkTimer = null;
      if (!this._canBlink()) {
        this._stopBlinking();
        return;
      }
      if (Date.now() - this._lastActivityAt > IDLE_PAUSE_MS) {
        this._stopBlinking();
        this._bindWake();
        return;
      }
      this.frogSvgEl.classList.add("is-blinking");
      this._scheduleSub(() => {
        this.frogSvgEl?.classList.remove("is-blinking");
        if (Math.random() < 0.25 && this._canBlink()) {
          this._scheduleSub(() => {
            if (!this._canBlink()) {
              this._scheduleNextBlink();
              return;
            }
            this.frogSvgEl?.classList.add("is-blinking");
            this._scheduleSub(() => {
              this.frogSvgEl?.classList.remove("is-blinking");
              this._scheduleNextBlink();
            }, 110);
          }, 130);
        } else {
          this._scheduleNextBlink();
        }
      }, 125);
    }, 2600 + Math.random() * 2400);
  }

  _syncBlinkState() {
    if (!this._canBlink()) {
      this._stopBlinking();
      return;
    }
    if (Date.now() - this._lastActivityAt > IDLE_PAUSE_MS) {
      this._stopBlinking();
      this._bindWake();
      return;
    }
    this._unbindWake();
    if (this._blinkTimer === null && this._subTimers.size === 0) {
      this._scheduleNextBlink();
    }
  }

  updateVisibility() {
    if (!this.wrapEl) return;
    const hide = Boolean(this.shouldHide());
    this.wrapEl.hidden = hide;
    if (typeof document !== "undefined" && document.documentElement?.classList) {
      document.documentElement.classList.toggle("sw-fab-visible", !hide);
    }
    this._syncBlinkState();
    this.onVisibilityChange?.(!hide);
  }
}

const POND_PERCHES = [
  { x: 55, y: 58 },
  { x: 84, y: 57 },
  { x: 146, y: 59 },
  { x: 184, y: 58 },
];
const POND_CALLOUTS = ["ribbit!", "boing!", "hop!", "wheee!", "croak!"];
const POND_HOP_DURATION_MS = 480;
const POND_SPEECH_MS = 850;
const POND_COMBO_WINDOW_MS = 1400;

/**
 * Playful interactive mini frog sitting on the sidebar lotus pads.
 * Arms zero timers and zero requestAnimationFrame loops at rest, and stops immediately
 * in Performance mode, on blur, or when the page is hidden.
 */
export class PondFrogController {
  constructor({ frogEl, bodyEl, rippleEl, speechEl }, { isPerformanceMode } = {}) {
    this.frogEl = frogEl;
    this.bodyEl = bodyEl;
    this.rippleEl = rippleEl;
    this.speechEl = speechEl;
    this.isPerformanceMode = isPerformanceMode || (() => false);

    this.perchIdx = 0;
    this._raf = null;
    this._speechTimer = null;
    this._lastClickAt = 0;
    this._combo = 0;
    this._calloutIdx = 0;
    this._reduceMotionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this._reduceMotion = Boolean(this._reduceMotionQuery?.matches);

    if (this.frogEl) {
      this.frogEl.addEventListener("click", (e) => {
        e?.stopPropagation?.();
        this.hop();
      });
    }

    if (this._reduceMotionQuery) {
      const onMotionChange = (e) => {
        this._reduceMotion = Boolean(e.matches);
        if (this._reduceMotion) this.stop();
      };
      if (typeof this._reduceMotionQuery.addEventListener === "function") {
        this._reduceMotionQuery.addEventListener("change", onMotionChange);
      } else if (typeof this._reduceMotionQuery.addListener === "function") {
        this._reduceMotionQuery.addListener(onMotionChange);
      }
    }

    if (typeof window !== "undefined") {
      window.addEventListener("blur", () => this.stop());
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) this.stop();
      });
    }
  }

  _clearRaf() {
    if (this._raf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._raf);
    }
    this._raf = null;
  }

  _clearSpeech() {
    if (this._speechTimer !== null) {
      clearTimeout(this._speechTimer);
      this._speechTimer = null;
    }
    if (this.speechEl) {
      this.speechEl.hidden = true;
    }
  }

  _setFrogPos(x, y) {
    this.frogEl?.setAttribute?.("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
  }

  _showSpeech(perch, text) {
    if (!this.speechEl) return;
    this._clearSpeech();
    const pctX = Math.max(14, Math.min(86, (perch.x / 228) * 100));
    const pctY = Math.max(4, ((perch.y - 18) / 84) * 100);
    this.speechEl.textContent = text;
    this.speechEl.style.left = `${pctX.toFixed(1)}%`;
    this.speechEl.style.top = `${pctY.toFixed(1)}%`;
    this.speechEl.hidden = false;
    this._speechTimer = setTimeout(() => {
      this._speechTimer = null;
      if (this.speechEl) this.speechEl.hidden = true;
    }, POND_SPEECH_MS);
  }

  stop() {
    this._clearRaf();
    this._clearSpeech();
    const cur = POND_PERCHES[this.perchIdx];
    this._setFrogPos(cur.x, cur.y);
    if (this.bodyEl?.style) this.bodyEl.style.transform = "";
    if (this.rippleEl?.style) this.rippleEl.style.opacity = "0";
  }

  syncMode() {
    if (this.isPerformanceMode()) {
      this.stop();
    }
  }

  hop() {
    if (!this.frogEl || this.isPerformanceMode()) return;
    const now = Date.now();
    this._combo = now - this._lastClickAt <= POND_COMBO_WINDOW_MS ? this._combo + 1 : 1;
    this._lastClickAt = now;

    const from = POND_PERCHES[this.perchIdx];
    this.perchIdx = (this.perchIdx + 1) % POND_PERCHES.length;
    const to = POND_PERCHES[this.perchIdx];
    const callout =
      this._combo >= 3 ? "wheee!" : POND_CALLOUTS[this._calloutIdx++ % POND_CALLOUTS.length];

    this._clearRaf();
    if (this._reduceMotion || typeof requestAnimationFrame !== "function") {
      this._setFrogPos(to.x, to.y);
      if (this.bodyEl?.style) this.bodyEl.style.transform = "";
      this._showSpeech(to, callout);
      return;
    }

    const doFlip = this._combo >= 3;
    const jumpHeight = Math.abs(to.x - from.x) > 50 ? 28 : 20;
    const startedAt = now;

    const step = () => {
      if (this.isPerformanceMode()) {
        this.stop();
        return;
      }
      const elapsed = Date.now() - startedAt;
      const t = Math.max(0, Math.min(1, elapsed / POND_HOP_DURATION_MS));
      const x = from.x + (to.x - from.x) * t;
      const lift = jumpHeight * 4 * t * (1 - t);
      const y = from.y + (to.y - from.y) * t - lift;
      this._setFrogPos(x, y);

      if (this.bodyEl?.style) {
        let sx = 1;
        let sy = 1;
        if (t < 0.16) {
          sx = 1.12;
          sy = 0.88;
        } else if (t > 0.84) {
          sx = 1.14;
          sy = 0.86;
        } else {
          sx = 0.92;
          sy = 1.1;
        }
        const rot = doFlip ? Math.round(t * 360) : 0;
        this.bodyEl.style.transform = rot
          ? `scale(${sx.toFixed(2)}, ${sy.toFixed(2)}) rotate(${rot}deg)`
          : `scale(${sx.toFixed(2)}, ${sy.toFixed(2)})`;
      }

      if (this.rippleEl) {
        if (t >= 0.72) {
          const rt = (t - 0.72) / 0.28;
          this.rippleEl.setAttribute?.("cx", String(to.x.toFixed(1)));
          this.rippleEl.setAttribute?.("cy", String((to.y + 5.5).toFixed(1)));
          this.rippleEl.setAttribute?.("rx", String((9 + rt * 13).toFixed(1)));
          this.rippleEl.setAttribute?.("ry", String((2.4 + rt * 3).toFixed(1)));
          if (this.rippleEl.style) this.rippleEl.style.opacity = String((1 - rt).toFixed(2));
        } else if (this.rippleEl.style) {
          this.rippleEl.style.opacity = "0";
        }
      }

      if (t >= 1) {
        this._raf = null;
        this._setFrogPos(to.x, to.y);
        if (this.bodyEl?.style) this.bodyEl.style.transform = "";
        if (this.rippleEl?.style) this.rippleEl.style.opacity = "0";
        this._showSpeech(to, callout);
        return;
      }

      this._raf = requestAnimationFrame(step);
    };

    this._raf = requestAnimationFrame(step);
  }
}
