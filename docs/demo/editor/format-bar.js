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


import {
  createInlineMathElement,
  createPageLinkElement,
  escapeHtml,
  isValidColorName,
} from "../inline.js";
import {
  attachMathInputEnhancements,
  ensureKatexLoaded,
  hydrateMathElements,
  renderMathToHtml,
} from "../math.js";
import {
  COLOR_OPTIONS,
  LAST_COLOR_STORAGE_KEY,
  createInlineColorSpan,
  genBlockId,
  getColorDisplayLabel,
  isCalloutBlock,
  stripCalloutPrefix,
  updateInlineColorSpanAttrs,
} from "./helpers.js";
import { serializeTableFallbackText } from "./table-utils.js";

/**
 * Selection toolbar, sticky formatting bar, color popover, and inline math popover methods.
 */
export const editorFormatBarMethods = {
  toggleInlineTag(tagName) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const editable =
      (range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
      )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !editable.contains(range.endContainer)) return;
    const matchSelector =
      tagName === "EM"
        ? "em, i"
        : tagName === "STRONG"
          ? "strong, b"
          : tagName === "DEL"
            ? "del, s, strike"
            : tagName;
    const startAncestor = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(matchSelector);
    const endAncestor = (
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement
    )?.closest(matchSelector);

    if (range.collapsed && !(startAncestor && editable.contains(startAncestor))) {
      return;
    }

    const row = editable.closest?.(".block-row");
    const idx = row?.dataset?.id ? this.indexOfBlockId(row.dataset.id) : -1;
    const blockId = idx !== -1 ? this.blocks[idx]?.id : row?.dataset?.id;

    const applyToggleDom = () => {
      if (startAncestor && startAncestor === endAncestor && editable.contains(startAncestor)) {
        const parent = startAncestor.parentNode;
        const text = document.createTextNode(startAncestor.textContent || "");
        parent.replaceChild(text, startAncestor);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(text);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        const selectedText = range.toString();
        if (!selectedText) return false;
        const wrapper = document.createElement(tagName.toLowerCase());
        if (tagName === "CODE") {
          wrapper.className = "inline-code";
          wrapper.spellcheck = false;
          wrapper.setAttribute("spellcheck", "false");
        } else if (tagName === "MARK") {
          wrapper.className = "inline-highlight";
        }
        wrapper.textContent = selectedText;
        range.deleteContents();
        range.insertNode(wrapper);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(wrapper);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
      if (idx !== -1) this.syncEditableElToBlock(editable, idx);
      return true;
    };

    if (idx !== -1) {
      let ran = true;
      this.withBlockUndo(blockId, () => {
        ran = applyToggleDom() !== false;
      });
      if (!ran) return;
    } else if (applyToggleDom() === false) {
      return;
    }
    this.onDirty("auto", { blockId, structural: false, headingChanged: false });
    this.updateSelectionToolbar();
    this.scheduleFormatBarSync();
  },

  updateSelectionToolbar() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      this.hideSelectionToolbar();
      return;
    }
    const range = sel.getRangeAt(0);
    const editable = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !editable.contains(range.endContainer) || !range.toString().trim()) {
      this.hideSelectionToolbar();
      return;
    }

    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      this.hideSelectionToolbar();
      return;
    }

    const inlineState = this.detectInlineMarksInSelection(editable, range);
    const setSelBtnState = (btn, active) => {
      if (!btn) return;
      btn.classList.toggle("active", Boolean(active));
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    };
    setSelBtnState(this.selBoldBtn, inlineState.bold);
    setSelBtnState(this.selItalicBtn, inlineState.italic);
    setSelBtnState(this.selStrikeBtn, inlineState.strike);
    setSelBtnState(this.selCodeBtn, inlineState.code);
    setSelBtnState(this.selHighlightBtn, inlineState.highlight);

    if (this.colorSelBtn) {
      if (isValidColorName(inlineState.color)) this.colorSelBtn.dataset.color = inlineState.color;
      else delete this.colorSelBtn.dataset.color;
      if (isValidColorName(inlineState.bg)) this.colorSelBtn.dataset.bg = inlineState.bg;
      else delete this.colorSelBtn.dataset.bg;
      setSelBtnState(this.colorSelBtn, Boolean(inlineState.color || inlineState.bg));
    }

    this.selectionToolbarEl.hidden = false;
    const tbRect = this.selectionToolbarEl.getBoundingClientRect();
    const left = Math.min(
      window.innerWidth - tbRect.width - 8,
      Math.max(8, rect.left + rect.width / 2 - tbRect.width / 2)
    );
    const top = Math.max(8, rect.top - tbRect.height - 8);
    this.selectionToolbarEl.style.left = `${left}px`;
    this.selectionToolbarEl.style.top = `${top}px`;
  },

  hideSelectionToolbar() {
    this.selectionToolbarEl.hidden = true;
    if (this.colorPopoverEl && !this.colorPopoverEl.hidden && this.colorPopoverEl.dataset.mode === "inline") {
      this.closeColorPopover();
    }
  },

  recordLastUsedColor(kind, value) {
    if (!isValidColorName(value)) return;
    this.lastUsedColor = { kind, value };
    try {
      localStorage.setItem(LAST_COLOR_STORAGE_KEY, JSON.stringify(this.lastUsedColor));
    } catch {
      // Ignore storage error
    }
  },

  openColorPopover({
    mode,
    anchorRect,
    sideFlyout = false,
    activeColor = "",
    activeBg = "",
    onPick,
  }) {
    clearTimeout(this._colorFlyoutTimer);
    if (!this.colorPopoverEl) return;

    const last = this.lastUsedColor || { kind: "bg", value: "yellow" };
    const lastLabel = getColorDisplayLabel(last.kind, last.value);
    const lastSwatch =
      last.kind === "text"
        ? `<span class="color-swatch-text" data-swatch="${escapeHtml(last.value)}">A</span>`
        : `<span class="color-swatch-bg" data-swatch="${escapeHtml(last.value)}"></span>`;

    const textItemsHtml = COLOR_OPTIONS.map((opt) => {
      const isActive = opt.id === "default" ? !activeColor : activeColor === opt.id;
      return `
        <button class="popover-item color-option-btn${isActive ? " selected" : ""}" data-kind="text" data-value="${opt.id}" type="button" role="menuitem">
          <span class="popover-item-main">
            <span class="color-swatch-text" data-swatch="${opt.id}">A</span>
            <span class="popover-item-title">${escapeHtml(opt.label)} text</span>
          </span>
          ${isActive ? '<span class="color-check" aria-hidden="true">✓</span>' : ""}
        </button>
      `;
    }).join("");

    const bgItemsHtml = COLOR_OPTIONS.map((opt) => {
      const isActive = opt.id === "default" ? !activeBg : activeBg === opt.id;
      return `
        <button class="popover-item color-option-btn${isActive ? " selected" : ""}" data-kind="bg" data-value="${opt.id}" type="button" role="menuitem">
          <span class="popover-item-main">
            <span class="color-swatch-bg" data-swatch="${opt.id}"></span>
            <span class="popover-item-title">${escapeHtml(opt.label)} background</span>
          </span>
          ${isActive ? '<span class="color-check" aria-hidden="true">✓</span>' : ""}
        </button>
      `;
    }).join("");

    this.colorPopoverEl.dataset.mode = mode || "block";
    this.colorPopoverEl.innerHTML = `
      <div class="popover-section-label">Last used</div>
      <button class="popover-item color-option-btn" data-kind="${escapeHtml(last.kind)}" data-value="${escapeHtml(last.value)}" type="button" role="menuitem">
        <span class="popover-item-main">
          ${lastSwatch}
          <span class="popover-item-title">${escapeHtml(lastLabel)}</span>
        </span>
        <span class="popover-shortcut">Ctrl+Shift+H</span>
      </button>
      <div class="popover-divider"></div>
      <div class="popover-section-label">Text color</div>
      ${textItemsHtml}
      <div class="popover-divider"></div>
      <div class="popover-section-label">Background color</div>
      ${bgItemsHtml}
    `;

    this.colorPopoverEl.hidden = false;
    this.colorPopoverEl.scrollTop = 0;

    const popRect = this.colorPopoverEl.getBoundingClientRect();
    let left;
    let top;
    if (sideFlyout && anchorRect) {
      left = anchorRect.right + 4;
      if (left + popRect.width > window.innerWidth - 8) {
        left = Math.max(8, anchorRect.left - popRect.width - 4);
      }
      top = Math.max(
        8,
        Math.min(window.innerHeight - popRect.height - 8, anchorRect.top)
      );
    } else if (anchorRect) {
      left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, anchorRect.left));
      top = anchorRect.bottom + 6;
      if (top + popRect.height > window.innerHeight - 8) {
        top = Math.max(8, anchorRect.top - popRect.height - 6);
      }
    } else {
      left = 12;
      top = 12;
    }

    this.colorPopoverEl.style.left = `${left}px`;
    this.colorPopoverEl.style.top = `${top}px`;

    this.colorPopoverEl.querySelectorAll(".color-option-btn").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const kind = btn.dataset.kind;
        const value = btn.dataset.value;
        onPick?.(kind, value);
      });
    });
  },

  closeColorPopover() {
    clearTimeout(this._colorFlyoutTimer);
    if (!this.colorPopoverEl) return;
    this.colorPopoverEl.hidden = true;
    this.colorPopoverEl.innerHTML = "";
    delete this.colorPopoverEl.dataset.mode;
  },

  applyColorToBlocks(blockIds, kind, value) {
    if (!Array.isArray(blockIds) || !blockIds.length) return;
    this.syncAllEditableFromDom();
    const idSet = new Set(blockIds);
    const targets = this.blocks.filter((b) => idSet.has(b.id));
    if (!targets.length) return;

    const field = kind === "text" ? "color" : "bg";
    this.withMultiBlockUndo(
      targets.map((b) => b.id),
      () => {
        for (const b of targets) {
          if (value === "default" || !isValidColorName(value)) {
            delete b[field];
          } else {
            b[field] = value;
          }
        }
      }
    );
    if (value !== "default") {
      this.recordLastUsedColor(kind, value);
    }
    const hadMulti = this.selectedBlockIds.size > 0;
    this.render();
    if (hadMulti) {
      this.syncSelectedClasses();
    }
    this.onDirty();
  },

  getActiveInlineColorState() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return { color: "", bg: "" };
    const range = sel.getRangeAt(0);
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const span = startEl?.closest?.(".sw-inline-color");
    if (!span || !this.containerEl.contains(span)) return { color: "", bg: "" };
    return {
      color: isValidColorName(span.dataset.color) ? span.dataset.color : "",
      bg: isValidColorName(span.dataset.bg) ? span.dataset.bg : "",
    };
  },

  applyInlineColor(kind, value) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const editable = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".block-editable, .table-cell-editable");
    if (!editable || !this.containerEl.contains(editable) || !editable.contains(range.endContainer)) {
      return false;
    }

    const idx = this.findBlockIndexByEl(editable);
    if (idx === -1) return false;

    const cleanVal = value === "default" ? "" : isValidColorName(value) ? value : "";
    if (value !== "default" && !cleanVal) return false;

    const blockId = this.blocks[idx]?.id;
    this.withBlockUndo(blockId, () => {

    const startSpan = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement
    )?.closest(".sw-inline-color");
    const endSpan = (
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement
    )?.closest(".sw-inline-color");

    if (startSpan && startSpan === endSpan && editable.contains(startSpan)) {
      const origColor = isValidColorName(startSpan.dataset.color) ? startSpan.dataset.color : "";
      const origBg = isValidColorName(startSpan.dataset.bg) ? startSpan.dataset.bg : "";
      const nextColor = kind === "text" ? cleanVal : origColor;
      const nextBg = kind === "bg" ? cleanVal : origBg;

      const afterRange = document.createRange();
      afterRange.setStart(range.endContainer, range.endOffset);
      afterRange.setEnd(startSpan, startSpan.childNodes.length);
      const afterFrag = afterRange.extractContents();
      const midFrag = range.extractContents();

      const hasBefore =
        (startSpan.textContent || "").length > 0 || Boolean(startSpan.querySelector(".page-link"));
      const hasAfter =
        (afterFrag.textContent || "").length > 0 || Boolean(afterFrag.querySelector?.(".page-link"));

      let selectTargetStart = null;
      let selectTargetEnd = null;
      const parent = startSpan.parentNode;
      let insertRef = startSpan.nextSibling;

      if (hasAfter) {
        const afterSpan = createInlineColorSpan(origColor, origBg);
        afterSpan.appendChild(afterFrag);
        parent.insertBefore(afterSpan, insertRef);
        insertRef = afterSpan;
      }

      if (nextColor || nextBg) {
        const midSpan = createInlineColorSpan(nextColor, nextBg);
        midSpan.appendChild(midFrag);
        parent.insertBefore(midSpan, insertRef);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(midSpan);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        selectTargetStart = midFrag.firstChild;
        selectTargetEnd = midFrag.lastChild;
        parent.insertBefore(midFrag, insertRef);
        if (selectTargetStart && selectTargetEnd) {
          const nextRange = document.createRange();
          nextRange.setStartBefore(selectTargetStart);
          nextRange.setEndAfter(selectTargetEnd);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }

      if (!hasBefore) {
        startSpan.remove();
      }
    } else {
      const frag = range.extractContents();
      frag.querySelectorAll(".sw-inline-color").forEach((sp) => {
        const curC = kind === "text" ? "" : sp.dataset.color || "";
        const curB = kind === "bg" ? "" : sp.dataset.bg || "";
        if (!curC && !curB) {
          sp.replaceWith(...Array.from(sp.childNodes));
        } else {
          updateInlineColorSpanAttrs(sp, curC, curB);
        }
      });

      if (cleanVal) {
        const wrapper = createInlineColorSpan(
          kind === "text" ? cleanVal : "",
          kind === "bg" ? cleanVal : ""
        );
        wrapper.appendChild(frag);
        range.insertNode(wrapper);
        const nextRange = document.createRange();
        nextRange.selectNodeContents(wrapper);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      } else {
        const first = frag.firstChild;
        const last = frag.lastChild;
        range.insertNode(frag);
        if (first && last) {
          const nextRange = document.createRange();
          nextRange.setStartBefore(first);
          nextRange.setEndAfter(last);
          sel.removeAllRanges();
          sel.addRange(nextRange);
        }
      }
    }

    if (cleanVal) {
      this.recordLastUsedColor(kind, cleanVal);
    }
    this.syncEditableElToBlock(editable, idx);
    });
    this.onDirty("auto", { blockId, structural: false, headingChanged: false });
    this.updateSelectionToolbar();
    this.scheduleFormatBarSync();
    return true;
  },

  applyLastUsedColor() {
    const last = this.lastUsedColor || { kind: "bg", value: "yellow" };
    if (this.applyInlineColor(last.kind, last.value)) {
      return true;
    }
    if (this.selectedBlockIds.size > 0) {
      this.applyColorToBlocks(Array.from(this.selectedBlockIds), last.kind, last.value);
      return true;
    }
    const focused = this.getFocusedBlock();
    if (focused) {
      this.applyColorToBlocks([focused.block.id], last.kind, last.value);
      return true;
    }
    return false;
  },

  initMathPopover() {
    if (!this.mathPopoverEl || !this.mathPopoverInput) return;

    const updatePreview = () => {
      if (!this.mathPopoverPreview) return;
      const val = this.mathPopoverInput.value;
      if (!val.trim()) {
        this.mathPopoverPreview.innerHTML = '<span class="math-live-empty">Live KaTeX preview</span>';
        return;
      }
      if (window.katex?.renderToString) {
        this.mathPopoverPreview.innerHTML = renderMathToHtml(val, false);
      } else {
        this.mathPopoverPreview.textContent = val;
        ensureKatexLoaded()
          .then(() => {
            if (!this.mathPopoverEl.hidden && this.mathPopoverPreview.isConnected) {
              this.mathPopoverPreview.innerHTML = renderMathToHtml(this.mathPopoverInput.value, false);
            }
          })
          .catch(() => {});
      }
    };

    attachMathInputEnhancements(this.mathPopoverInput, {
      onValueChange: () => updatePreview(),
    });
    this._updateMathPopoverPreview = updatePreview;

    this.mathPopoverInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.defaultPrevented) {
        e.preventDefault();
        this.commitMathPopover();
      } else if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        this.closeMathPopover();
      }
    });

    this.mathPopoverApply?.addEventListener("click", () => this.commitMathPopover());
    this.mathPopoverCancel?.addEventListener("click", () => this.closeMathPopover());
    this.mathPopoverDelete?.addEventListener("click", () => this.deleteMathPopoverTarget());
  },

  openMathPopoverForElement(mathSpan) {
    if (!this.mathPopoverEl || !this.mathPopoverInput || !mathSpan) return;
    const editable = mathSpan.closest(".block-editable, .table-cell-editable");
    if (!editable || !this.containerEl.contains(editable)) return;

    this._mathPopoverCtx = {
      mode: "edit",
      mathSpan,
      editable,
      savedRange: null,
    };
    this.mathPopoverInput.value = mathSpan.dataset.latex || "";
    if (this.mathPopoverDelete) this.mathPopoverDelete.hidden = false;
    this.positionMathPopover(mathSpan.getBoundingClientRect());
    this._updateMathPopoverPreview?.();
    this.mathPopoverInput.focus();
    this.mathPopoverInput.select();
  },

  openMathPopoverForInsertion(editable, range, anchorRect) {
    if (!this.mathPopoverEl || !this.mathPopoverInput || !editable || !range) return;
    this._mathPopoverCtx = {
      mode: "insert",
      mathSpan: null,
      editable,
      savedRange: range.cloneRange(),
    };
    this.mathPopoverInput.value = "";
    if (this.mathPopoverDelete) this.mathPopoverDelete.hidden = true;
    this.positionMathPopover(anchorRect);
    this._updateMathPopoverPreview?.();
    this.mathPopoverInput.focus();
  },

  positionMathPopover(anchorRect) {
    if (!this.mathPopoverEl) return;
    this.mathPopoverEl.hidden = false;
    const popRect = this.mathPopoverEl.getBoundingClientRect();
    const rect = anchorRect || { left: 40, top: 80, bottom: 100 };
    const left = Math.min(window.innerWidth - popRect.width - 8, Math.max(8, rect.left));
    let top = rect.bottom + 6;
    if (top + popRect.height > window.innerHeight - 8 && rect.top - popRect.height - 6 > 8) {
      top = rect.top - popRect.height - 6;
    }
    this.mathPopoverEl.style.left = `${left}px`;
    this.mathPopoverEl.style.top = `${Math.max(8, top)}px`;
  },

  closeMathPopover() {
    if (!this.mathPopoverEl) return;
    const ctx = this._mathPopoverCtx;
    this._mathPopoverCtx = null;
    this.mathPopoverEl.hidden = true;
    if (ctx?.editable?.isConnected && ctx.savedRange) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(ctx.savedRange);
    }
  },

  commitMathPopover() {
    const ctx = this._mathPopoverCtx;
    if (!ctx || !ctx.editable?.isConnected) {
      this.closeMathPopover();
      return;
    }
    const latex = (this.mathPopoverInput?.value || "").trim();
    const idx = this.findBlockIndexByEl(ctx.editable);
    if (idx === -1) {
      this.closeMathPopover();
      return;
    }

    if (ctx.mode === "edit" && ctx.mathSpan?.isConnected) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        if (!latex) {
          ctx.mathSpan.remove();
        } else {
          ctx.mathSpan.dataset.latex = latex;
          ctx.mathSpan.setAttribute("aria-label", latex);
          delete ctx.mathSpan.dataset.mathRendered;
          const slot = ctx.mathSpan.querySelector(".sw-inline-math-render");
          if (slot) slot.textContent = latex;
          hydrateMathElements(ctx.editable);
        }
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    } else if (ctx.mode === "insert" && latex && ctx.savedRange) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        const chip = createInlineMathElement(latex);
        const trailing = document.createTextNode("\u200B");
        const range = ctx.savedRange;
        range.deleteContents();
        range.insertNode(trailing);
        range.insertNode(chip);

        const nextRange = document.createRange();
        nextRange.setStart(trailing, 1);
        nextRange.collapse(true);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(nextRange);

        hydrateMathElements(ctx.editable);
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    }

    this._mathPopoverCtx = null;
    if (this.mathPopoverEl) this.mathPopoverEl.hidden = true;
    this.scheduleFormatBarSync();
  },

  deleteMathPopoverTarget() {
    const ctx = this._mathPopoverCtx;
    if (!ctx || ctx.mode !== "edit" || !ctx.mathSpan?.isConnected || !ctx.editable?.isConnected) {
      this.closeMathPopover();
      return;
    }
    const idx = this.findBlockIndexByEl(ctx.editable);
    if (idx !== -1) {
      this.withBlockUndo(this.blocks[idx].id, () => {
        const plain = document.createTextNode(ctx.mathSpan.dataset.latex || "");
        ctx.mathSpan.replaceWith(plain);
        this.syncEditableElToBlock(ctx.editable, idx);
      });
      this.onDirty();
    }
    this._mathPopoverCtx = null;
    if (this.mathPopoverEl) this.mathPopoverEl.hidden = true;
    this.scheduleFormatBarSync();
  },

  triggerInlineMathFromBar() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const existingChip = startEl?.closest?.(".sw-inline-math");
      if (existingChip && this.containerEl.contains(existingChip)) {
        this.openMathPopoverForElement(existingChip);
        return;
      }
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (editable && this.containerEl.contains(editable) && editable.contains(range.endContainer)) {
        const selected = range.toString().trim();
        if (!range.collapsed && selected) {
          const idx = this.findBlockIndexByEl(editable);
          if (idx === -1) return;
          this.withBlockUndo(this.blocks[idx].id, () => {
            const chip = createInlineMathElement(selected);
            const trailing = document.createTextNode("\u200B");
            range.deleteContents();
            range.insertNode(trailing);
            range.insertNode(chip);

            const nextRange = document.createRange();
            nextRange.setStart(trailing, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);

          hydrateMathElements(editable);
          this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.updateSelectionToolbar();
          this.scheduleFormatBarSync();
          return;
        }
        const rect = range.getBoundingClientRect();
        const anchorRect =
          rect.width || rect.height ? rect : this.fmtMathBtn?.getBoundingClientRect();
        this.openMathPopoverForInsertion(editable, range, anchorRect);
        return;
      }
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    this.focusBlock(target.block.id, "end");
    const selAfter = window.getSelection();
    if (selAfter && selAfter.rangeCount > 0) {
      const r = selAfter.getRangeAt(0);
      const ed = (
        r.startContainer.nodeType === Node.ELEMENT_NODE
          ? r.startContainer
          : r.startContainer.parentElement
      )?.closest?.(".block-editable, .table-cell-editable");
      if (ed) {
        this.openMathPopoverForInsertion(ed, r, this.fmtMathBtn?.getBoundingClientRect());
      }
    }
  },

  triggerLinkFromBar() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const existingLink = startEl?.closest?.(".page-link");
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (existingLink && editable && this.containerEl.contains(editable)) {
        const idx = this.findBlockIndexByEl(editable);
        if (idx !== -1) {
          this.withBlockUndo(this.blocks[idx].id, () => {
            const label = existingLink.dataset.label || existingLink.dataset.target || existingLink.textContent || "";
            const txt = document.createTextNode(label);
            existingLink.replaceWith(txt);
            const nextRange = document.createRange();
            nextRange.selectNodeContents(txt);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.scheduleFormatBarSync();
        }
        return;
      }
      if (editable && this.containerEl.contains(editable) && editable.contains(range.endContainer)) {
        const selected = range.toString().trim();
        if (!range.collapsed && selected) {
          const idx = this.findBlockIndexByEl(editable);
          if (idx === -1) return;
          this.withBlockUndo(this.blocks[idx].id, () => {
            const lookup = this.getPageLookup();
            const linkEl = createPageLinkElement(selected, "", lookup.has(selected));
            const trailing = document.createTextNode("\u200B");
            range.deleteContents();
            range.insertNode(trailing);
            range.insertNode(linkEl);
            const nextRange = document.createRange();
            nextRange.setStart(trailing, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
            this.syncEditableElToBlock(editable, idx);
          });
          this.onDirty();
          this.updateSelectionToolbar();
          this.scheduleFormatBarSync();
          return;
        }
        // Collapsed caret: insert `@@` and open link autocomplete immediately
        const idx = this.findBlockIndexByEl(editable);
        if (idx === -1) return;
        this.withBlockUndo(this.blocks[idx].id, () => {
          const tokenNode = document.createTextNode("@@");
          range.deleteContents();
          range.insertNode(tokenNode);
          const nextRange = document.createRange();
          nextRange.setStart(tokenNode, 2);
          nextRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(nextRange);
          this.syncEditableElToBlock(editable, idx);
        });
        this.onDirty();
        this.linkAutocomplete.inspectCaret(editable);
        this.scheduleFormatBarSync();
        return;
      }
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    this.focusBlock(target.block.id, "end");
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(target.block.id)}"]`);
    const ed = row?.querySelector(".block-editable");
    if (!ed) return;
    const selAfter = window.getSelection();
    if (selAfter && selAfter.rangeCount > 0) {
      const r = selAfter.getRangeAt(0);
      this.withBlockUndo(target.block.id, () => {
        const tokenNode = document.createTextNode("@@");
        r.insertNode(tokenNode);
        const nextRange = document.createRange();
        nextRange.setStart(tokenNode, 2);
        nextRange.collapse(true);
        selAfter.removeAllRanges();
        selAfter.addRange(nextRange);
        this.syncEditableElToBlock(ed, target.idx);
      });
      this.onDirty();
      this.linkAutocomplete.inspectCaret(ed);
      this.scheduleFormatBarSync();
    }
  },

  initFormatBar() {
    if (!this.formatBarEl) return;

    this.formatBarEl.addEventListener("mousedown", (e) => {
      const btn = e.target.closest("button");
      if (btn) {
        e.preventDefault();
      }
    });

    this.fmtUndoBtn?.addEventListener("click", () => this.undo());
    this.fmtRedoBtn?.addEventListener("click", () => this.redo());

    this.fmtHeadingBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.formatPopoverEl.hidden && this.formatPopoverEl.dataset.kind === "heading") {
        this.closeFormatPopover();
        return;
      }
      this.openHeadingDropdownPopover();
    });

    this.fmtBoldBtn?.addEventListener("click", () => this.toggleInlineTag("STRONG"));
    this.fmtItalicBtn?.addEventListener("click", () => this.toggleInlineTag("EM"));
    this.fmtStrikeBtn?.addEventListener("click", () => this.toggleInlineTag("DEL"));
    this.fmtHighlightBtn?.addEventListener("click", () => this.toggleInlineTag("MARK"));
    this.fmtCodeBtn?.addEventListener("click", () => this.toggleInlineTag("CODE"));
    this.fmtMathBtn?.addEventListener("click", () => this.triggerInlineMathFromBar());
    this.fmtLinkBtn?.addEventListener("click", () => this.triggerLinkFromBar());

    this.fmtColorBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.colorPopoverEl.hidden && this.colorPopoverEl.dataset.mode === "format-bar") {
        this.closeColorPopover();
        return;
      }
      const sel = window.getSelection();
      const hasInlineRange = Boolean(
        sel &&
          sel.rangeCount > 0 &&
          !sel.isCollapsed &&
          this.containerEl.contains(sel.getRangeAt(0).startContainer)
      );
      if (hasInlineRange) {
        const { color, bg } = this.getActiveInlineColorState();
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: color,
          activeBg: bg,
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyInlineColor(kind, value);
          },
        });
      } else if (this.selectedBlockIds.size > 0) {
        const firstId = Array.from(this.selectedBlockIds)[0];
        const firstBlock = this.blocks.find((b) => b.id === firstId);
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: this.selectedBlockIds.size === 1 ? firstBlock?.color || "" : "",
          activeBg: this.selectedBlockIds.size === 1 ? firstBlock?.bg || "" : "",
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyColorToBlocks(Array.from(this.selectedBlockIds), kind, value);
          },
        });
      } else {
        const target = this.getActiveOrFallbackBlock();
        if (!target) return;
        this.openColorPopover({
          mode: "format-bar",
          anchorRect: this.fmtColorBtn.getBoundingClientRect(),
          sideFlyout: false,
          activeColor: target.block.color || "",
          activeBg: target.block.bg || "",
          onPick: (kind, value) => {
            this.closeColorPopover();
            this.applyColorToBlocks([target.block.id], kind, value);
          },
        });
      }
    });

    this.fmtBulletBtn?.addEventListener("click", () => this.toggleBlockComponent("bullet_list"));
    this.fmtNumberedBtn?.addEventListener("click", () => this.toggleBlockComponent("numbered_list"));
    this.fmtTodoBtn?.addEventListener("click", () => this.toggleBlockComponent("todo"));
    this.fmtCodeBlockBtn?.addEventListener("click", () => this.toggleBlockComponent("code"));
    this.fmtMathBlockBtn?.addEventListener("click", () => this.toggleBlockComponent("math"));
    this.fmtTableBtn?.addEventListener("click", () => this.toggleBlockComponent("table"));

    this.fmtImageBtn?.addEventListener("click", () => {
      this.fmtImageInput?.click();
    });
    this.fmtImageInput?.addEventListener("change", () => {
      const file = this.fmtImageInput.files?.[0];
      this.fmtImageInput.value = "";
      if (!file) return;
      const target = this.getActiveOrFallbackBlock();
      this.insertImageFromFile(file, target?.block?.id || null);
    });

    this.fmtMoreBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.formatPopoverEl.hidden && this.formatPopoverEl.dataset.kind === "more") {
        this.closeFormatPopover();
        return;
      }
      this.openMoreBlocksPopover();
    });

    this.scheduleFormatBarSync();
  },

  closeFormatPopover() {
    if (!this.formatPopoverEl) return;
    this.formatPopoverEl.hidden = true;
    this.formatPopoverEl.innerHTML = "";
    delete this.formatPopoverEl.dataset.kind;
    this.fmtHeadingBtn?.setAttribute("aria-expanded", "false");
    this.fmtMoreBtn?.setAttribute("aria-expanded", "false");
  },

  openHeadingDropdownPopover() {
    if (!this.formatPopoverEl || !this.fmtHeadingBtn) return;
    const active = this.getActiveOrFallbackBlock();
    const curType = active?.block?.type || "paragraph";
    const curLevel = curType === "heading" ? Math.min(5, Math.max(1, Number(active.block.level) || 1)) : 0;

    const options = [
      { id: "paragraph", label: "Text", prefix: "P", level: 0, cls: "fmt-hopt-text" },
      { id: "heading", label: "Heading 1", prefix: "#", level: 1, cls: "fmt-hopt-1" },
      { id: "heading", label: "Heading 2", prefix: "##", level: 2, cls: "fmt-hopt-2" },
      { id: "heading", label: "Heading 3", prefix: "###", level: 3, cls: "fmt-hopt-3" },
      { id: "heading", label: "Heading 4", prefix: "####", level: 4, cls: "fmt-hopt-4" },
      { id: "heading", label: "Heading 5", prefix: "#####", level: 5, cls: "fmt-hopt-5" },
    ];

    this.formatPopoverEl.dataset.kind = "heading";
    this.formatPopoverEl.innerHTML = options
      .map((opt, i) => {
        const isSel =
          (opt.level === 0 && curType === "paragraph") ||
          (opt.level > 0 && curType === "heading" && curLevel === opt.level);
        return `
          <button type="button" class="popover-item fmt-heading-option${isSel ? " selected" : ""}" data-h-idx="${i}" role="menuitem">
            <span class="popover-item-main">
              <span class="${opt.cls}">${escapeHtml(opt.label)}</span>
            </span>
            <span class="popover-shortcut">${escapeHtml(opt.prefix)}</span>
          </button>
        `;
      })
      .join("");

    this.formatPopoverEl.hidden = false;
    this.fmtHeadingBtn.setAttribute("aria-expanded", "true");
    const btnRect = this.fmtHeadingBtn.getBoundingClientRect();
    const popRect = this.formatPopoverEl.getBoundingClientRect();
    this.formatPopoverEl.style.left = `${Math.min(window.innerWidth - popRect.width - 8, Math.max(8, btnRect.left))}px`;
    this.formatPopoverEl.style.top = `${Math.min(window.innerHeight - popRect.height - 8, btnRect.bottom + 4)}px`;

    this.formatPopoverEl.querySelectorAll("[data-h-idx]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        const opt = options[Number(btn.dataset.hIdx)];
        this.closeFormatPopover();
        if (!opt) return;
        this.applyHeadingSelection(opt.id, opt.level);
      });
    });
  },

  openMoreBlocksPopover() {
    if (!this.formatPopoverEl || !this.fmtMoreBtn) return;
    const active = this.getActiveOrFallbackBlock();
    const b = active?.block;
    const isCallout = isCalloutBlock(b);
    const isQuote = b?.type === "quote" && !isCallout;

    const options = [
      { type: "inline_code", label: "Inline Code", hint: "Ctrl+E", inlineTag: "CODE", active: false },
      { type: "inline_math", label: "Inline Math", hint: "$...$", inlineAction: "math", active: false },
      { type: "code", label: "Code Block", hint: "```", active: b?.type === "code" },
      { type: "math", label: "Math Block", hint: "$$", active: b?.type === "math" },
      { type: "quote", label: "Quote", hint: ">", active: isQuote },
      { type: "callout", label: "Callout", hint: "> [!NOTE]", active: isCallout },
      { type: "divider", label: "Divider", hint: "---", active: b?.type === "divider" },
      { type: "frontmatter", label: "Properties (YAML)", hint: "/properties", active: b?.type === "frontmatter" },
      { type: "raw_markdown", label: "Raw Markdown", hint: "verbatim", active: b?.type === "raw_markdown" },
    ];

    this.formatPopoverEl.dataset.kind = "more";
    this.formatPopoverEl.innerHTML = options
      .map(
        (opt, i) => `
        <button type="button" class="popover-item${opt.active ? " selected" : ""}" data-more-idx="${i}" role="menuitem">
          <span class="popover-item-main">
            <span class="popover-item-title">${escapeHtml(opt.label)}</span>
          </span>
          <span class="popover-shortcut">${escapeHtml(opt.hint)}</span>
        </button>
      `
      )
      .join("");

    this.formatPopoverEl.hidden = false;
    this.fmtMoreBtn.setAttribute("aria-expanded", "true");
    const btnRect = this.fmtMoreBtn.getBoundingClientRect();
    const popRect = this.formatPopoverEl.getBoundingClientRect();
    this.formatPopoverEl.style.left = `${Math.min(window.innerWidth - popRect.width - 8, Math.max(8, btnRect.right - popRect.width))}px`;
    this.formatPopoverEl.style.top = `${Math.min(window.innerHeight - popRect.height - 8, btnRect.bottom + 4)}px`;

    this.formatPopoverEl.querySelectorAll("[data-more-idx]").forEach((btn) => {
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => {
        const opt = options[Number(btn.dataset.moreIdx)];
        this.closeFormatPopover();
        if (!opt) return;
        if (opt.inlineTag) {
          this.toggleInlineTag(opt.inlineTag);
        } else if (opt.inlineAction === "math") {
          this.insertInlineMathAtSelection?.();
        } else {
          this.toggleBlockComponent(opt.type);
        }
      });
    });
  },

  getActiveOrFallbackBlock() {
    const active = document.activeElement;
    const row = active?.closest?.(".block-row");
    if (row && this.containerEl.contains(row)) {
      const idx = this.indexOfBlockId(row.dataset.id);
      if (idx !== -1) return { idx, block: this.blocks[idx] };
    }
    if (this._lastFocusedBlockId) {
      const idx = this.indexOfBlockId(this._lastFocusedBlockId);
      if (idx !== -1) return { idx, block: this.blocks[idx] };
    }
    if (this.blocks.length > 0) {
      return { idx: 0, block: this.blocks[0] };
    }
    return null;
  },

  applyHeadingSelection(type, level) {
    if (this.selectedBlockIds.size > 0) {
      const indices = [];
      for (let i = 0; i < this.blocks.length; i++) {
        if (this.selectedBlockIds.has(this.blocks[i].id)) indices.push(i);
      }
      if (!indices.length) return;
      this.syncAllEditableFromDom();
      const targetIds = indices.map((i) => this.blocks[i].id);
      this.withMultiBlockUndo(
        targetIds,
        () => {
          for (const idx of indices) {
            const old = this.blocks[idx];
            if (!old || old.type === "image") continue;
            this.collapsedIds.delete(old.id);
            const styleBase = {};
            if (isValidColorName(old.color)) styleBase.color = old.color;
            if (isValidColorName(old.bg)) styleBase.bg = old.bg;
            if (old.block_id) styleBase.block_id = old.block_id;
            const text =
              old.type === "table"
                ? serializeTableFallbackText(old)
                : old.type === "quote"
                  ? stripCalloutPrefix(old.content || "")
                  : old.content || "";
            this.blocks[idx] =
              type === "heading"
                ? { id: old.id, ...styleBase, type: "heading", level, content: text }
                : { id: old.id, ...styleBase, type: "paragraph", content: text };
          }
        },
        { trackCollapse: true }
      );
      this.render();
      this.syncSelectedClasses();
      this.onDirty();
      this.scheduleFormatBarSync();
      return;
    }

    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    if (type === "heading") {
      this.turnBlockInto(target.idx, "heading", level);
    } else {
      this.turnBlockInto(target.idx, "paragraph");
    }
  },

  ensureOrFocusFrontmatter(slashSourceIdx = -1) {
    this.syncAllEditableFromDom();
    const existing = this.blocks.find((b) => b.type === "frontmatter");
    if (existing) {
      this.collapsedFrontmatterIds.delete(existing.id);
      if (slashSourceIdx >= 0 && slashSourceIdx < this.blocks.length) {
        const src = this.blocks[slashSourceIdx];
        if (src && src.id !== existing.id && src.type === "paragraph") {
          const prevC = src.content ?? "";
          src.content = "";
          this.recordTextUndo(src.id, "content", prevC, "", { coalesce: false });
        }
      }
      this.render(existing.id, "start");
      return;
    }

    const sel0 = this.captureSelState();
    const fmBlock = {
      id: genBlockId(),
      type: "frontmatter",
      raw: "---\nproperty:\n---",
    };
    const ops = [{ kind: "splice", index: 0, removed: [], inserted: [{ ...fmBlock }] }];
    this.blocks.unshift(fmBlock);
    if (slashSourceIdx >= 0) {
      const shiftedIdx = slashSourceIdx + 1;
      const src = this.blocks[shiftedIdx];
      if (src && src.type === "paragraph" && this.blocks.length > 2) {
        const [rem] = this.blocks.splice(shiftedIdx, 1);
        ops.push({ kind: "splice", index: shiftedIdx, removed: [{ ...rem }], inserted: [] });
      } else if (src && src.type === "paragraph") {
        const prevC = src.content ?? "";
        src.content = "";
        const diff = this.diffTextRange(prevC, "");
        if (diff) ops.push({ kind: "text", id: src.id, field: "content", ...diff });
      }
    }
    this.rebuildIndexMap();
    this.recordUndoTransaction(ops, sel0, { blockId: fmBlock.id, offset: null });
    this.collapsedFrontmatterIds.delete(fmBlock.id);
    this.rawFrontmatterIds.delete(fmBlock.id);
    this.render();
    const row = this.containerEl.querySelector(`.block-row[data-id="${CSS.escape(fmBlock.id)}"]`);
    const keyInput = row?.querySelector(".fm-key-input");
    if (keyInput) {
      keyInput.focus();
      keyInput.select();
    }
    this.onDirty();
    this.scheduleFormatBarSync();
  },

  toggleBlockComponent(type) {
    if (type === "frontmatter") {
      this.ensureOrFocusFrontmatter(-1);
      return;
    }
    const target = this.getActiveOrFallbackBlock();
    if (!target) return;
    const { idx, block } = target;
    if (block.type === "image" && type !== "math" && type !== "code") return;

    if (type === "callout") {
      this.turnBlockInto(idx, isCalloutBlock(block) ? "paragraph" : "callout");
      return;
    }
    if (block.type === type) {
      this.turnBlockInto(idx, "paragraph");
    } else {
      this.turnBlockInto(idx, type);
    }
  },

  detectInlineMarksInSelection(editable, range) {
    const result = {
      bold: false,
      italic: false,
      strike: false,
      code: false,
      highlight: false,
      link: false,
      math: false,
      color: "",
      bg: "",
    };
    if (!editable || !range || !this.containerEl.contains(editable)) return result;

    const inspectElementChain = (node) => {
      let el = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      while (el && el !== editable) {
        const tag = el.tagName?.toUpperCase();
        if (tag === "STRONG" || tag === "B") result.bold = true;
        else if (tag === "EM" || tag === "I") result.italic = true;
        else if (tag === "DEL" || tag === "S" || tag === "STRIKE") result.strike = true;
        else if (tag === "CODE") result.code = true;
        else if (tag === "MARK") result.highlight = true;
        if (el.classList?.contains("page-link")) result.link = true;
        if (el.classList?.contains("sw-inline-math")) result.math = true;
        if (el.classList?.contains("sw-inline-color")) {
          if (!result.color && isValidColorName(el.dataset.color)) result.color = el.dataset.color;
          if (!result.bg && isValidColorName(el.dataset.bg)) result.bg = el.dataset.bg;
        }
        el = el.parentElement;
      }
    };

    inspectElementChain(range.startContainer);
    if (!range.collapsed && range.endContainer !== range.startContainer) {
      inspectElementChain(range.endContainer);
    }
    return result;
  },

  scheduleFormatBarSync() {
    if (!this.formatBarEl || this._formatBarSyncRaf !== null) return;
    this._formatBarSyncRaf = requestAnimationFrame(() => {
      this._formatBarSyncRaf = null;
      this.syncFormatBarState();
    });
  },

  syncFormatBarState() {
    if (!this.formatBarEl || this.formatBarEl.hidden) return;

    const wantUndoDisabled = this.undoStack.length === 0;
    const wantRedoDisabled = this.redoStack.length === 0;
    if (this.fmtUndoBtn && this.fmtUndoBtn.disabled !== wantUndoDisabled) {
      this.fmtUndoBtn.disabled = wantUndoDisabled;
    }
    if (this.fmtRedoBtn && this.fmtRedoBtn.disabled !== wantRedoDisabled) {
      this.fmtRedoBtn.disabled = wantRedoDisabled;
    }

    const setActive = (btn, active) => {
      if (!btn) return;
      const next = active ? "true" : "false";
      if (btn.getAttribute("aria-pressed") === next) return;
      btn.classList.toggle("active", Boolean(active));
      btn.setAttribute("aria-pressed", next);
    };

    // 1. Inline mark active states
    let inlineMarks = {
      bold: false,
      italic: false,
      strike: false,
      code: false,
      highlight: false,
      link: false,
      math: false,
      color: "",
      bg: "",
    };
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? range.startContainer
          : range.startContainer.parentElement;
      const editable = startEl?.closest?.(".block-editable, .table-cell-editable");
      if (editable && this.containerEl.contains(editable)) {
        inlineMarks = this.detectInlineMarksInSelection(editable, range);
      }
    }

    setActive(this.fmtBoldBtn, inlineMarks.bold);
    setActive(this.fmtItalicBtn, inlineMarks.italic);
    setActive(this.fmtStrikeBtn, inlineMarks.strike);
    setActive(this.fmtCodeBtn, inlineMarks.code);
    setActive(this.fmtHighlightBtn, inlineMarks.highlight);
    setActive(this.fmtLinkBtn, inlineMarks.link);
    setActive(this.fmtMathBtn, inlineMarks.math);

    if (this.fmtColorBtn) {
      if (isValidColorName(inlineMarks.color)) this.fmtColorBtn.dataset.color = inlineMarks.color;
      else delete this.fmtColorBtn.dataset.color;
      if (isValidColorName(inlineMarks.bg)) this.fmtColorBtn.dataset.bg = inlineMarks.bg;
      else delete this.fmtColorBtn.dataset.bg;
      setActive(this.fmtColorBtn, Boolean(inlineMarks.color || inlineMarks.bg));
    }

    // 2. Block & nested list active states
    let headingLabel = "Text";
    let headingActive = false;
    const activeTypes = new Set();
    let moreActive = false;

    if (this.selectedBlockIds.size > 0) {
      const selected = this.blocks.filter((b) => this.selectedBlockIds.has(b.id));
      if (selected.length > 0) {
        const firstType = selected[0].type;
        const uniformType = selected.every((b) => b.type === firstType);
        if (uniformType) {
          if (firstType === "heading") {
            const lvl = Math.min(5, Math.max(1, Number(selected[0].level) || 1));
            if (selected.every((b) => Math.min(5, Math.max(1, Number(b.level) || 1)) === lvl)) {
              headingLabel = `H${lvl}`;
              headingActive = true;
            }
          } else {
            activeTypes.add(firstType);
            if (
              firstType === "quote" ||
              firstType === "divider" ||
              firstType === "frontmatter" ||
              firstType === "raw_markdown"
            ) {
              moreActive = true;
            }
          }
        }
      }
    } else {
      const target = this.getActiveOrFallbackBlock();
      if (target) {
        const { idx, block } = target;
        if (block.type === "heading") {
          const lvl = Math.min(5, Math.max(1, Number(block.level) || 1));
          headingLabel = `H${lvl}`;
          headingActive = true;
        } else if (
          block.type === "bullet_list" ||
          block.type === "numbered_list" ||
          block.type === "todo"
        ) {
          activeTypes.add(block.type);
          let minIndent = Number(block.indent) || 0;
          if (minIndent > 0) {
            for (let k = idx - 1; k >= 0; k -= 1) {
              const prev = this.blocks[k];
              if (!prev) break;
              const pIndent = Number(prev.indent) || 0;
              if (
                prev.type === "bullet_list" ||
                prev.type === "numbered_list" ||
                prev.type === "todo"
              ) {
                if (pIndent < minIndent) {
                  activeTypes.add(prev.type);
                  minIndent = pIndent;
                  if (minIndent === 0) break;
                }
              } else if (
                (prev.type === "paragraph" ||
                  prev.type === "code" ||
                  prev.type === "math" ||
                  prev.type === "quote") &&
                pIndent >= minIndent
              ) {
                continue;
              } else {
                break;
              }
            }
          }
        } else {
          activeTypes.add(block.type);
          if (
            block.type === "quote" ||
            block.type === "divider" ||
            block.type === "frontmatter" ||
            block.type === "raw_markdown"
          ) {
            moreActive = true;
          }
        }
      }
    }

    if (this.fmtHeadingLabel) {
      this.fmtHeadingLabel.textContent = headingLabel;
    }
    setActive(this.fmtHeadingBtn, headingActive);
    setActive(this.fmtBulletBtn, activeTypes.has("bullet_list"));
    setActive(this.fmtNumberedBtn, activeTypes.has("numbered_list"));
    setActive(this.fmtTodoBtn, activeTypes.has("todo"));
    setActive(this.fmtCodeBlockBtn, activeTypes.has("code"));
    setActive(this.fmtMathBlockBtn, activeTypes.has("math"));
    setActive(this.fmtTableBtn, activeTypes.has("table"));
    setActive(this.fmtMoreBtn, moreActive);
  },
};
