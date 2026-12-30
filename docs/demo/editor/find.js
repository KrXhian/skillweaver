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

import { getCalloutDisplayBody } from "./helpers.js";

/**
 * Model-level in-editor Find controller (Ctrl+F) compatible with virtualized and folded blocks.
 */
export class EditorFindController {
  constructor(editor, { barEl = null, inputEl = null, countEl = null, prevBtn = null, nextBtn = null, closeBtn = null, isRawMode = null, getRawEditor = null } = {}) {
    this.editor = editor;
    this.barEl = barEl;
    this.inputEl = inputEl;
    this.countEl = countEl;
    this.prevBtn = prevBtn;
    this.nextBtn = nextBtn;
    this.closeBtn = closeBtn;
    this.isRawMode = typeof isRawMode === "function" ? isRawMode : () => false;
    this.getRawEditor = typeof getRawEditor === "function" ? getRawEditor : () => null;
    this.query = "";
    this.matches = [];
    this.activeIndex = -1;
    this.isOpen = false;
    this._bindEvents();
  }

  _bindEvents() {
    this.inputEl?.addEventListener("input", () => this.setQuery(this.inputEl.value));
    this.inputEl?.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.shiftKey) this.prev();
        else this.next();
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.close(true);
      }
    });
    this.prevBtn?.addEventListener("click", () => this.prev());
    this.nextBtn?.addEventListener("click", () => this.next());
    this.closeBtn?.addEventListener("click", () => this.close(true));
  }

  open(initialQuery = null) {
    this.isOpen = true;
    if (this.barEl) this.barEl.hidden = false;
    if (typeof initialQuery === "string") {
      this.query = initialQuery;
      if (this.inputEl) this.inputEl.value = initialQuery;
    }
    this.setQuery(this.inputEl ? this.inputEl.value : this.query, { jump: Boolean(this.query) });
    if (this.inputEl) {
      this.inputEl.focus?.();
      this.inputEl.select?.();
    }
  }

  close(restoreFocus = false) {
    const activeMatch = this.activeIndex >= 0 ? this.matches[this.activeIndex] : null;
    this.isOpen = false;
    if (this.barEl) this.barEl.hidden = true;
    this._clearDomHit();
    if (restoreFocus) {
      if (this.isRawMode()) {
        this.getRawEditor()?.textarea?.focus?.();
      } else if (!this.editor?._isComposing) {
        if (activeMatch?.blockId && this.editor?.indexOfBlockId?.(activeMatch.blockId) !== -1) {
          if (activeMatch.field === "table_cell") {
            this.editor.focusBlock?.(activeMatch.blockId, {
              row: activeMatch.cellRow,
              col: activeMatch.cellCol,
              atEnd: false,
            });
          } else if (typeof activeMatch.offset === "number") {
            this.editor.focusBlock?.(activeMatch.blockId, "offset", activeMatch.offset);
          } else {
            this.editor.focusBlock?.(activeMatch.blockId, "end");
          }
        } else if (this.editor?._lastFocusedBlockId) {
          this.editor.focusBlock?.(this.editor._lastFocusedBlockId, "end");
        }
      }
    }
  }

  _clearDomHit() {
    this.editor?.containerEl?.querySelectorAll?.(".block-find-hit")?.forEach?.((el) => {
      el.classList.remove("block-find-hit");
    });
  }

  _collectTextFields(block) {
    if (!block) return [];
    if (block.type === "table" && Array.isArray(block.rows)) {
      const out = [];
      for (let r = 0; r < block.rows.length; r++) {
        const row = block.rows[r] || [];
        for (let c = 0; c < row.length; c++) {
          const text = String(row[c] ?? "");
          if (text) out.push({ field: "table_cell", cellRow: r, cellCol: c, text });
        }
      }
      return out;
    }
    const field = block.type === "frontmatter" || block.type === "raw_markdown" ? "raw" : block.type === "image" ? "alt" : "content";
    const text =
      field === "content" && block.type === "quote"
        ? getCalloutDisplayBody(block)
        : String(block[field] ?? "");
    return text ? [{ field, text }] : [];
  }

  setQuery(rawQuery, { jump = true } = {}) {
    const q = String(rawQuery ?? "");
    this.query = q;
    this.matches = [];
    this.activeIndex = -1;
    this._clearDomHit();

    const needle = q.toLowerCase();
    if (!needle) {
      this._updateCount();
      return this.matches;
    }

    if (this.isRawMode()) {
      const rawEd = this.getRawEditor();
      const hay = String(rawEd?.getValue?.() ?? "").toLowerCase();
      let pos = 0;
      while ((pos = hay.indexOf(needle, pos)) !== -1) {
        this.matches.push({ mode: "raw", offset: pos, length: q.length });
        pos += Math.max(1, q.length);
      }
      if (this.matches.length > 0) {
        this.activeIndex = 0;
        if (jump) this.jumpToActive();
      }
      this._updateCount();
      return this.matches;
    }

    const blocks = this.editor?.blocks || [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      for (const part of this._collectTextFields(b)) {
        const hay = part.text.toLowerCase();
        let pos = 0;
        while ((pos = hay.indexOf(needle, pos)) !== -1) {
          this.matches.push({
            blockIdx: i,
            blockId: b.id,
            field: part.field,
            cellRow: part.cellRow,
            cellCol: part.cellCol,
            offset: pos,
            length: q.length,
          });
          pos += Math.max(1, q.length);
        }
      }
    }

    if (this.matches.length > 0) {
      this.activeIndex = 0;
      if (jump) this.jumpToActive();
    }
    this._updateCount();
    return this.matches;
  }

  next() {
    if (!this.matches.length) return null;
    this.activeIndex = (this.activeIndex + 1) % this.matches.length;
    this._updateCount();
    return this.jumpToActive();
  }

  prev() {
    if (!this.matches.length) return null;
    this.activeIndex = (this.activeIndex - 1 + this.matches.length) % this.matches.length;
    this._updateCount();
    return this.jumpToActive();
  }

  _updateCount() {
    if (!this.countEl) return;
    if (!this.query) this.countEl.textContent = "";
    else if (!this.matches.length) this.countEl.textContent = "0 / 0";
    else this.countEl.textContent = `${this.activeIndex + 1} / ${this.matches.length}`;
  }

  jumpToActive() {
    if (this.activeIndex < 0 || this.activeIndex >= this.matches.length) return null;
    const match = this.matches[this.activeIndex];
    this._clearDomHit();
    if (match.mode === "raw") {
      this.getRawEditor()?.centerOnOffset?.(match.offset, match.length, { focus: false });
      return match;
    }
    this.editor?.revealBlock?.(match.blockIdx, {
      expandFolded: true,
      focus: false,
      highlightMatch: match,
    });
    return match;
  }
}
